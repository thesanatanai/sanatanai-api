import { Writable } from "node:stream";
import { pino } from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createLogger } from "../src/lib/logger.js";
import { createMemoryStores } from "../src/stores/memory.js";
import { createHarness, fakeGemini, fakeGoogle, fakeMailer, fakeWeb, signIn, testConfig } from "./helpers/harness.js";

describe("health", () => {
  it("answers /healthz without touching anything", async () => {
    const res = await request(createHarness().app).get("/healthz").expect(200);
    expect(res.body).toEqual({ status: "ok" });
  });

  it("answers /readyz when the database responds", async () => {
    const res = await request(createHarness().app).get("/readyz").expect(200);
    expect(res.body).toEqual({ status: "ready" });
  });

  it("answers 503 on /readyz when the database does not, without saying why", async () => {
    const stores = createMemoryStores();
    stores.ping = async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:27017");
    };
    const res = await request(createHarness({ stores }).app).get("/readyz").expect(503);
    expect(res.body).toEqual({ status: "unavailable" });
  });
});

describe("errors", () => {
  it("answers an unknown path with a JSON 404", async () => {
    const res = await request(createHarness().app).get("/v1/nothing").expect(404);
    expect(res.body).toEqual({ error: "Not found", code: "not_found" });
  });

  it("answers an unknown method on a known path with a JSON 404", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const res = await request(h.app).put("/v1/me").set(s.auth).expect(404);
    expect(res.body.code).toBe("not_found");
  });

  it("asks for a token before revealing which routes exist", async () => {
    await request(createHarness().app).put("/v1/me").expect(401);
  });

  it("rejects a body that is not JSON", async () => {
    const res = await request(createHarness().app)
      .post("/v1/auth/refresh").set("X-Auth-Mode", "bearer")
      .set("Content-Type", "application/json")
      .send("{not json")
      .expect(400);
    expect(res.body).toEqual({ error: "Request body is not valid JSON", code: "invalid_request" });
  });

  it("rejects a body over the limit", async () => {
    const h = createHarness({ config: { BODY_LIMIT: "1kb" } });
    const res = await request(h.app).post("/v1/auth/refresh").set("X-Auth-Mode", "bearer").send({ refreshToken: "x".repeat(5000) }).expect(413);
    expect(res.body).toEqual({ error: "Request body is too large", code: "invalid_request" });
  });

  it("lists what was wrong with a request", async () => {
    const res = await request(createHarness().app).post("/v1/auth/otp/verify").set("X-Auth-Mode", "bearer").send({ email: "nope", otp: "1" }).expect(400);
    expect(res.body.error).toBe("Invalid request");
    expect(res.body.issues.map((i: { path: string }) => i.path).sort()).toEqual(["email", "otp"]);
  });

  it("hides the cause of an unexpected failure", async () => {
    const stores = createMemoryStores();
    const h = createHarness({ stores });
    const s = await signIn(h);
    stores.users.findById = async () => {
      throw new Error("E11000 duplicate key at /srv/app/secret/path");
    };
    const res = await request(h.app).get("/v1/me").set(s.auth).expect(500);
    expect(res.body).toEqual({ error: "Something went wrong on our side", code: "internal" });
  });
});

describe("headers", () => {
  it("sets the usual security headers and does not announce Express", async () => {
    const res = await request(createHarness().app).get("/healthz");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["strict-transport-security"]).toBeDefined();
  });
});

describe("CORS", () => {
  const preflight = (h: ReturnType<typeof createHarness>, origin: string) =>
    request(h.app)
      .options("/v1/chats")
      .set("Origin", origin)
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "authorization,content-type");

  it("allows a listed origin to send its cookies, with the headers clients need", async () => {
    const h = createHarness({ config: { CORS_ORIGINS: "https://app.example.com,https://other.example.com" } });
    const res = await preflight(h, "https://app.example.com").expect(204);
    expect(res.headers["access-control-allow-origin"]).toBe("https://app.example.com");
    expect(res.headers["access-control-allow-headers"]).toMatch(/Authorization/i);
    expect(res.headers["access-control-allow-headers"]).toMatch(/X-Auth-Mode/i);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("does not allow an origin that is not listed", async () => {
    const h = createHarness({ config: { CORS_ORIGINS: "https://app.example.com" } });
    const res = await preflight(h, "https://evil.example.com");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("allows nobody when no origins are configured", async () => {
    const res = await preflight(createHarness(), "https://app.example.com");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("allows everybody when set to *, but never with credentials: no browser sends cookies then", async () => {
    const h = createHarness({ config: { CORS_ORIGINS: "*" } });
    const res = await preflight(h, "https://anything.example.com");
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("allows DELETE and PATCH, which the chat routes use", async () => {
    const h = createHarness({ config: { CORS_ORIGINS: "*" } });
    const res = await preflight(h, "https://a.example.com");
    expect(res.headers["access-control-allow-methods"]).toMatch(/PATCH/);
    expect(res.headers["access-control-allow-methods"]).toMatch(/DELETE/);
  });
});

describe("logging", () => {
  function capture() {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _enc, done) {
        lines.push(String(chunk));
        done();
      },
    });
    return { lines, logger: createLogger({ LOG_LEVEL: "info" }, destination) };
  }

  it("never writes the Authorization header, tokens or Google credentials", () => {
    const { lines, logger } = capture();
    logger.info({
      req: { headers: { authorization: "Bearer SECRET-ACCESS", cookie: "sid=SECRET-COOKIE" } },
      body: { refreshToken: "SECRET-REFRESH", accessToken: "SECRET-ACCESS-2", credential: "SECRET-GOOGLE" },
    });
    const written = lines.join("");
    for (const secret of ["SECRET-ACCESS", "SECRET-COOKIE", "SECRET-REFRESH", "SECRET-GOOGLE"]) {
      expect(written).not.toContain(secret);
    }
    expect(written).toContain("[redacted]");
  });

  it("does not log the Authorization header of a real request", async () => {
    const { lines, logger } = capture();
    const config = testConfig();
    const app = createApp({
      config,
      logger,
      stores: createMemoryStores(),
      mailer: fakeMailer().mailer,
      google: fakeGoogle({}),
      gemini: fakeGemini([]).gemini,
      web: fakeWeb().web,
    });
    await request(app).get("/v1/me").set("Authorization", "Bearer LEAKY-TOKEN-VALUE").expect(401);
    const written = lines.join("");
    expect(written).toContain('"url":"/v1/me"');
    expect(written).not.toContain("LEAKY-TOKEN-VALUE");
  });

  it("stays quiet about health probes", async () => {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _enc, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const app = createApp({
      config: testConfig(),
      logger: pino({ level: "info" }, destination),
      stores: createMemoryStores(),
      mailer: fakeMailer().mailer,
      google: fakeGoogle({}),
      gemini: fakeGemini([]).gemini,
      web: fakeWeb().web,
    });
    await request(app).get("/healthz");
    await request(app).get("/readyz");
    expect(lines).toHaveLength(0);
  });
});
