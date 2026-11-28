import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { loadConfig, cookieSettings, ConfigError } from "../src/config.js";
import { createHarness, sendMessage, signIn, testConfig, SECRET } from "./helpers/harness.js";
import type { Harness } from "./helpers/harness.js";

const ORIGIN = "https://app.example.com";
const cookieConfig = { CORS_ORIGINS: ORIGIN, COOKIE_DOMAIN: "example.com" };

/** Name=value pairs from Set-Cookie headers. */
const setCookies = (res: request.Response) => (res.headers["set-cookie"] as unknown as string[] | undefined) ?? [];
const find = (res: request.Response, name: string) => setCookies(res).find((line) => line.startsWith(`${name}=`));
const valueOf = (line: string | undefined) => line?.split(";")[0]?.split("=").slice(1).join("=") ?? "";
const attr = (line: string | undefined, name: string) =>
  line?.split(";").map((part) => part.trim()).find((part) => part.toLowerCase().startsWith(`${name.toLowerCase()}`));

/** Signs in the way a browser does: no X-Auth-Mode header, so the answer is cookies. */
async function browserSignIn(h: Harness, email = "ada@example.com") {
  await request(h.app).post("/v1/auth/otp/request").send({ email }).expect(200);
  const res = await request(h.app)
    .post("/v1/auth/otp/verify")
    .set("Origin", ORIGIN)
    .send({ email, otp: h.mail.lastOtp(email)! })
    .expect(200);
  const access = valueOf(find(res, "access_token"));
  const refresh = valueOf(find(res, "refresh_token"));
  return { res, access, refresh, cookie: `access_token=${access}; refresh_token=${refresh}` };
}

describe("signing in from a browser", () => {
  it("puts both tokens in HttpOnly cookies, and gives the page only the access token in the body", async () => {
    const h = createHarness({ config: cookieConfig });
    const { res, access, refresh } = await browserSignIn(h);

    expect(access.split(".")).toHaveLength(3); // a JWT
    expect(refresh.length).toBeGreaterThan(30);
    expect(res.body).toEqual({ accessToken: access, expiresIn: 900, user: expect.objectContaining({ email: "ada@example.com" }) });
    expect(res.body.refreshToken).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(refresh);
  });

  it("sets the cookie attributes the site and the proxy rely on", async () => {
    const h = createHarness({ config: cookieConfig });
    const { res } = await browserSignIn(h);
    for (const name of ["access_token", "refresh_token"]) {
      const line = find(res, name);
      expect(line, name).toMatch(/HttpOnly/i);
      expect(attr(line, "Path")).toBe("Path=/");
      expect(attr(line, "Domain")).toBe("Domain=example.com");
      expect(attr(line, "SameSite")).toBe("SameSite=Lax");
    }
    expect(attr(find(res, "access_token"), "Max-Age")).toBe("Max-Age=900");
    expect(attr(find(res, "refresh_token"), "Max-Age")).toBe(`Max-Age=${30 * 24 * 60 * 60}`);
  });

  it("marks the cookies Secure in production and not on a plain-http development server", async () => {
    const dev = await browserSignIn(createHarness({ config: cookieConfig }));
    expect(find(dev.res, "access_token")).not.toMatch(/Secure/i);

    const secure = createHarness({ config: { ...cookieConfig, COOKIE_SECURE: "true" } });
    const prod = await browserSignIn(secure);
    expect(find(prod.res, "access_token")).toMatch(/; Secure/i);
    expect(find(prod.res, "refresh_token")).toMatch(/; Secure/i);
  });

  it("leaves out Domain when none is configured, so they belong to the API's own host", async () => {
    const { res } = await browserSignIn(createHarness({ config: { CORS_ORIGINS: ORIGIN } }));
    expect(find(res, "access_token")).not.toMatch(/Domain=/i);
  });

  it("also works for Google sign-in", async () => {
    const h = createHarness({ config: cookieConfig });
    const res = await request(h.app).post("/v1/auth/google").send({ credential: "google-ada" }).expect(200);
    expect(find(res, "access_token")).toBeDefined();
    expect(res.body.accessToken).toBe(valueOf(find(res, "access_token")));
    expect(res.body.refreshToken).toBeUndefined();
  });

  it("does not set cookies for a failed sign-in", async () => {
    const h = createHarness({ config: cookieConfig });
    const res = await request(h.app).post("/v1/auth/google").send({ credential: "forged" }).expect(401);
    expect(setCookies(res)).toEqual([]);
  });
});

describe("using the access cookie", () => {
  it("authenticates a request that has no Authorization header", async () => {
    const h = createHarness({ config: cookieConfig });
    const { cookie } = await browserSignIn(h);
    const me = await request(h.app).get("/v1/me").set("Cookie", cookie).expect(200);
    expect(me.body.email).toBe("ada@example.com");
  });

  it("works for a whole chat, including the streamed answer", async () => {
    const h = createHarness({ config: cookieConfig });
    const { cookie } = await browserSignIn(h);
    const [chat] = (await request(h.app).get("/v1/chats").set("Cookie", cookie).expect(200)).body;
    const { events } = await sendMessage(
      h,
      { auth: { Cookie: cookie } } as never,
      chat.id,
      { message: { parts: [{ text: "hi" }] } },
    );
    expect(events.at(-1)).toEqual({ type: "done" });
  });

  it("answers 401 for a forged or expired access cookie", async () => {
    const h = createHarness({ config: cookieConfig });
    await request(h.app).get("/v1/me").set("Cookie", "access_token=forged.token.value").expect(401);
    await request(h.app).get("/v1/me").set("Cookie", "access_token=").expect(401);
    await request(h.app).get("/v1/me").expect(401);
  });

  it("does not let a cookie rescue a bad bearer header", async () => {
    const h = createHarness({ config: cookieConfig });
    const { cookie } = await browserSignIn(h);
    await request(h.app).get("/v1/me").set("Authorization", "Bearer forged").set("Cookie", cookie).expect(401);
    await request(h.app).get("/v1/me").set("Authorization", "Basic abc").set("Cookie", cookie).expect(401);
  });

  it("does not take a refresh token as an access token", async () => {
    const h = createHarness({ config: cookieConfig });
    const { refresh } = await browserSignIn(h);
    await request(h.app).get("/v1/me").set("Cookie", `access_token=${refresh}`).expect(401);
  });
});

describe("refreshing with the cookie, no body", () => {
  it("renews both cookies from the refresh cookie alone", async () => {
    const h = createHarness({ config: cookieConfig });
    const first = await browserSignIn(h);

    const res = await request(h.app).post("/v1/auth/refresh").set("Origin", ORIGIN).set("Cookie", first.cookie).expect(200);

    const access = valueOf(find(res, "access_token"));
    const refresh = valueOf(find(res, "refresh_token"));
    expect(access.split(".")).toHaveLength(3); // (it may equal the old one: same claims in the same second)
    expect(refresh).not.toBe(first.refresh);
    expect(res.body).toEqual({ accessToken: access, expiresIn: 900, user: expect.objectContaining({ email: "ada@example.com" }) });
    expect(res.body.refreshToken).toBeUndefined();
    await request(h.app).get("/v1/me").set("Cookie", `access_token=${access}`).expect(200);
    // The same token works as a bearer token, which is how the page uses it.
    await request(h.app).get("/v1/me").set("Authorization", `Bearer ${res.body.accessToken}`).expect(200);
  });

  it("needs only the refresh cookie, not the access cookie (it has expired by then)", async () => {
    const h = createHarness({ config: cookieConfig });
    const first = await browserSignIn(h);
    await request(h.app).post("/v1/auth/refresh").set("Cookie", `refresh_token=${first.refresh}`).expect(200);
  });

  it("slides the refresh cookie's life forward", async () => {
    const h = createHarness({ config: cookieConfig });
    const first = await browserSignIn(h);
    const res = await request(h.app).post("/v1/auth/refresh").set("Cookie", first.cookie).expect(200);
    expect(attr(find(res, "refresh_token"), "Max-Age")).toBe(`Max-Age=${30 * 24 * 60 * 60}`);
  });

  it("treats the old cookie, sent again at once, as a lost race: nothing is revoked or cleared", async () => {
    const h = createHarness({ config: cookieConfig });
    const first = await browserSignIn(h);
    const second = await request(h.app).post("/v1/auth/refresh").set("Cookie", first.cookie).expect(200);

    const replay = await request(h.app).post("/v1/auth/refresh").set("Cookie", first.cookie);

    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe("refresh_race");
    expect(setCookies(replay)).toEqual([]); // the winner's newer cookies must stay in the browser
    await request(h.app).post("/v1/auth/refresh").set("Cookie", `refresh_token=${valueOf(find(second, "refresh_token"))}`).expect(200);
  });

  it("ends the whole session, and clears the cookies, when a spent token comes back later (theft)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const h = createHarness({ config: cookieConfig });
      const first = await browserSignIn(h);
      const second = await request(h.app).post("/v1/auth/refresh").set("Cookie", first.cookie).expect(200);
      const newest = valueOf(find(second, "refresh_token"));

      vi.advanceTimersByTime(60_000);
      const replay = await request(h.app).post("/v1/auth/refresh").set("Cookie", first.cookie).expect(401);

      expect(replay.body.code).toBe("refresh_reused");
      expect(find(replay, "refresh_token")).toMatch(/Max-Age=0/);
      // The thief's replay revoked the session: the legitimate newest token is dead too.
      await request(h.app).post("/v1/auth/refresh").set("Cookie", `refresh_token=${newest}`).expect(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the cookies when the refresh token is unknown, so the proxy stops seeing a session", async () => {
    const h = createHarness({ config: cookieConfig });
    const res = await request(h.app)
      .post("/v1/auth/refresh")
      .set("Cookie", `refresh_token=${"a".repeat(43)}; access_token=stale`)
      .expect(401);
    expect(res.body.code).toBe("invalid_refresh_token");
    for (const name of ["access_token", "refresh_token"]) {
      const line = find(res, name);
      expect(line, name).toBeDefined();
      expect(valueOf(line)).toBe("");
      expect(attr(line, "Max-Age")).toBe("Max-Age=0");
      expect(attr(line, "Domain")).toBe("Domain=example.com"); // must match, or the browser keeps the old one
    }
  });

  it("answers 401 and clears the cookies when there is no refresh cookie at all", async () => {
    const h = createHarness({ config: cookieConfig });
    const res = await request(h.app).post("/v1/auth/refresh").expect(401);
    expect(res.body.code).toBe("invalid_refresh_token");
    expect(find(res, "refresh_token")).toMatch(/Max-Age=0/);
  });

  it("still takes the token from the body, for apps", async () => {
    const h = createHarness({ config: cookieConfig });
    const first = await browserSignIn(h);
    const res = await request(h.app)
      .post("/v1/auth/refresh")
      .set("X-Auth-Mode", "bearer")
      .send({ refreshToken: first.refresh })
      .expect(200);
    expect(res.body.accessToken).toBeDefined();
    expect(res.body.refreshToken).toBeDefined();
    expect(setCookies(res)).toEqual([]);
  });

  it("prefers the body over the cookie when both are sent", async () => {
    const h = createHarness({ config: cookieConfig });
    const a = await browserSignIn(h);
    const b = await browserSignIn(h, "grace@example.com");
    const res = await request(h.app)
      .post("/v1/auth/refresh")
      .set("X-Auth-Mode", "bearer")
      .set("Cookie", `refresh_token=${b.refresh}`)
      .send({ refreshToken: a.refresh })
      .expect(200);
    expect(res.body.user.email).toBe("ada@example.com");
  });
});

describe("signing out", () => {
  it("ends the session from the cookie alone and clears both cookies", async () => {
    const h = createHarness({ config: cookieConfig });
    const s = await browserSignIn(h);
    const res = await request(h.app).post("/v1/auth/logout").set("Origin", ORIGIN).set("Cookie", s.cookie).expect(204);
    expect(find(res, "access_token")).toMatch(/Max-Age=0/);
    expect(find(res, "refresh_token")).toMatch(/Max-Age=0/);
    // The session is really gone on the server, not just forgotten by the browser.
    await request(h.app).post("/v1/auth/refresh").set("Cookie", `refresh_token=${s.refresh}`).expect(401);
  });

  it("works, and clears cookies, when the visitor sends none", async () => {
    const h = createHarness({ config: cookieConfig });
    const res = await request(h.app).post("/v1/auth/logout").expect(204);
    expect(find(res, "refresh_token")).toMatch(/Max-Age=0/);
  });

  it("logout-all ends every session and clears the cookies", async () => {
    const h = createHarness({ config: cookieConfig });
    const laptop = await browserSignIn(h);
    const phone = await browserSignIn(h);
    const res = await request(h.app).post("/v1/auth/logout-all").set("Origin", ORIGIN).set("Cookie", laptop.cookie).expect(204);
    expect(find(res, "access_token")).toMatch(/Max-Age=0/);
    await request(h.app).post("/v1/auth/refresh").set("Cookie", `refresh_token=${phone.refresh}`).expect(401);
  });
});

describe("requests from other websites", () => {
  it("refuses a state-changing request with our cookies from an origin that is not allowed", async () => {
    const h = createHarness({ config: cookieConfig });
    const s = await browserSignIn(h);
    for (const [method, path] of [
      ["post", "/v1/auth/refresh"],
      ["post", "/v1/auth/logout"],
      ["patch", "/v1/me"],
      ["delete", "/v1/me/memories"],
      ["post", "/v1/chats"],
    ] as const) {
      const res = await request(h.app)[method](path).set("Origin", "https://evil.example.net").set("Cookie", s.cookie);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body.code).toBe("bad_origin");
    }
    // Nothing happened: the session still works.
    await request(h.app).get("/v1/me").set("Cookie", s.cookie).expect(200);
    await request(h.app).post("/v1/auth/refresh").set("Cookie", s.cookie).expect(200);
  });

  it("lets reads through (they change nothing, and CORS hides the answer)", async () => {
    const h = createHarness({ config: cookieConfig });
    const s = await browserSignIn(h);
    await request(h.app).get("/v1/me").set("Origin", "https://evil.example.net").set("Cookie", s.cookie).expect(200);
  });

  it("lets a request without an Origin through: it is not from a web page", async () => {
    const h = createHarness({ config: cookieConfig });
    const s = await browserSignIn(h);
    await request(h.app).post("/v1/auth/logout").set("Cookie", s.cookie).expect(204);
  });

  it("does not stop a bearer-token app, whatever its Origin: it sends no cookies", async () => {
    const h = createHarness({ config: cookieConfig });
    const s = await signIn(h);
    await request(h.app).patch("/v1/me").set("Origin", "https://evil.example.net").set(s.auth).send({ name: "Ada" }).expect(200);
  });

  it("accepts the allowed origin", async () => {
    const h = createHarness({ config: cookieConfig });
    const s = await browserSignIn(h);
    await request(h.app).patch("/v1/me").set("Origin", ORIGIN).set("Cookie", s.cookie).send({ name: "Ada L." }).expect(200);
  });
});

describe("configuration", () => {
  const base = {
    NODE_ENV: "production",
    MONGO_URI: "mongodb://x/y",
    RESEND_API: "re_x",
    JWT_SECRET: SECRET,
    GOOGLE_CLIENT_ID: "g",
    GENAI: "k",
    TAVILY_API: "t",
  };

  it("makes cookies secure by default in production and not elsewhere", () => {
    expect(cookieSettings(loadConfig(base))).toMatchObject({ secure: true, sameSite: "lax", domain: undefined });
    expect(cookieSettings(testConfig())).toMatchObject({ secure: false });
  });

  it("reads the domain and SameSite", () => {
    const config = loadConfig({ ...base, COOKIE_DOMAIN: "example.com", COOKIE_SAMESITE: "strict" });
    expect(cookieSettings(config)).toMatchObject({ domain: "example.com", sameSite: "strict" });
  });

  it.each(["https://example.com", "example.com:3000", "example.com/path", "localhost", "exa mple.com"])(
    "rejects COOKIE_DOMAIN=%s",
    (domain) => {
      expect(() => loadConfig({ ...base, COOKIE_DOMAIN: domain })).toThrow(/COOKIE_DOMAIN/);
    },
  );

  it("accepts a leading dot", () => {
    expect(() => loadConfig({ ...base, COOKIE_DOMAIN: ".example.com" })).not.toThrow();
  });

  it("refuses insecure cookies in production", () => {
    expect(() => loadConfig({ ...base, COOKIE_SECURE: "false" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, COOKIE_SECURE: "false" })).toThrow(/secure in production/);
  });

  it("refuses SameSite=none without Secure", () => {
    expect(() => loadConfig({ NODE_ENV: "test", STORE: "memory", MAILER: "console", JWT_SECRET: SECRET, GOOGLE_CLIENT_ID: "g", GENAI: "k", TAVILY_API: "t", COOKIE_SAMESITE: "none" })).toThrow(
      /SAMESITE/,
    );
  });
});
