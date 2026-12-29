import request from "supertest";
import { describe, expect, it } from "vitest";
import { MEMORY_MAX_CHARS, MEMORY_MAX_COUNT } from "../src/lib/schemas.js";
import { confirmationCode, createHarness, signIn } from "./helpers/harness.js";

describe("GET /v1/me", () => {
  it("needs a token", async () => {
    await request(createHarness().app).get("/v1/me").expect(401);
  });

  it("shows the profile and nothing internal", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const res = await request(h.app).get("/v1/me").set(s.auth).expect(200);
    expect(Object.keys(res.body).sort()).toEqual(["email", "id", "memories", "name", "picture", "preferredLocale"]);
  });
});

describe("PATCH /v1/me", () => {
  it("changes the name and language", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const res = await request(h.app)
      .patch("/v1/me")
      .set(s.auth)
      .send({ name: "  Ada  ", preferredLocale: "en" })
      .expect(200);
    expect(res.body).toMatchObject({ name: "Ada", preferredLocale: "en" });
    const again = await request(h.app).get("/v1/me").set(s.auth);
    expect(again.body).toMatchObject({ name: "Ada", preferredLocale: "en" });
  });

  it("replaces the memories", async () => {
    const h = createHarness();
    const s = await signIn(h);
    await request(h.app).patch("/v1/me").set(s.auth).send({ memories: ["likes tea", "lives in Pune"] }).expect(200);
    const res = await request(h.app).get("/v1/me/memories").set(s.auth);
    expect(res.body).toHaveLength(2);
  });

  it.each([
    ["an empty body", {}],
    ["an empty name", { name: "  " }],
    ["a name that is too long", { name: "x".repeat(101) }],
    ["an unknown language", { preferredLocale: "fr" }],
    ["a field that cannot be changed", { email: "other@example.com" }],
    ["an id", { id: "someone-else" }],
    [`more than ${MEMORY_MAX_COUNT} memories`, { memories: Array.from({ length: MEMORY_MAX_COUNT + 1 }, (_, i) => `m${i}`) }],
    ["a memory that is too long", { memories: ["x".repeat(MEMORY_MAX_CHARS + 1)] }],
    ["a blank memory", { memories: ["   "] }],
  ])("rejects %s", async (_name, body) => {
    const h = createHarness();
    const s = await signIn(h);
    const res = await request(h.app).patch("/v1/me").set(s.auth).send(body).expect(400);
    expect(res.body.code).toBe("invalid_request");
  });

  it("cannot be used to take over another account", async () => {
    const h = createHarness();
    const ada = await signIn(h, "ada@example.com");
    const grace = await signIn(h, "grace@example.com");
    await request(h.app).patch("/v1/me").set(ada.auth).send({ name: "Ada" }).expect(200);
    const res = await request(h.app).get("/v1/me").set(grace.auth);
    expect(res.body.name).toBe("Guest");
  });
});

describe("memories", () => {
  it("lists the longest first", async () => {
    const h = createHarness();
    const s = await signIn(h);
    await request(h.app).patch("/v1/me").set(s.auth).send({ memories: ["a", "a longer one", "medium"] });
    const res = await request(h.app).get("/v1/me/memories").set(s.auth).expect(200);
    expect(res.body).toEqual(["a longer one", "medium", "a"]);
  });

  it("is empty for a new user", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const res = await request(h.app).get("/v1/me/memories").set(s.auth).expect(200);
    expect(res.body).toEqual([]);
  });

  it("deletes one by its text", async () => {
    const h = createHarness();
    const s = await signIn(h);
    await request(h.app).patch("/v1/me").set(s.auth).send({ memories: ["keep", "drop"] });
    await request(h.app).delete("/v1/me/memories").set(s.auth).send({ memory: "drop" }).expect(204);
    const res = await request(h.app).get("/v1/me/memories").set(s.auth);
    expect(res.body).toEqual(["keep"]);
  });

  it("says so when the memory is not there", async () => {
    const h = createHarness();
    const s = await signIn(h);
    await request(h.app).delete("/v1/me/memories").set(s.auth).send({ memory: "never saved" }).expect(400);
    await request(h.app).delete("/v1/me/memories").set(s.auth).send({}).expect(400);
  });

  it("never touches another user's memories", async () => {
    const h = createHarness();
    const ada = await signIn(h, "ada@example.com");
    const grace = await signIn(h, "grace@example.com");
    await request(h.app).patch("/v1/me").set(ada.auth).send({ memories: ["secret"] });
    await request(h.app).delete("/v1/me/memories").set(grace.auth).send({ memory: "secret" }).expect(400);
    const res = await request(h.app).get("/v1/me/memories").set(ada.auth);
    expect(res.body).toEqual(["secret"]);
  });
});

describe("DELETE /v1/me", () => {
  it("needs a token", async () => {
    await request(createHarness().app).delete("/v1/me").expect(401);
  });

  it("keeps the account without the emailed code", async () => {
    const h = createHarness();
    const s = await signIn(h);
    await request(h.app).delete("/v1/me").set(s.auth).expect(400);
    const otp = await confirmationCode(h, s.auth, "delete_account");
    const wrong = otp === "000000" ? "111111" : "000000";
    const res = await request(h.app).delete("/v1/me").set(s.auth).send({ otp: wrong }).expect(400);
    expect(res.body.code).toBe("otp_invalid");
    await request(h.app).get("/v1/me").set(s.auth).expect(200);
  });

  it("removes the account and its data, and nobody else's", async () => {
    const h = createHarness();
    const gone = await signIn(h);
    const kept = await signIn(h, "grace@example.com");
    const chats = await request(h.app).get("/v1/chats").set(gone.auth).expect(200);
    const others = await request(h.app).get("/v1/chats").set(kept.auth).expect(200);
    const userId = (await request(h.app).get("/v1/me").set(gone.auth)).body.id as string;

    await request(h.app).delete("/v1/me").set(gone.auth).send({ otp: await confirmationCode(h, gone.auth, "delete_account") }).expect(204);

    await request(h.app).get("/v1/me").set(gone.auth).expect(401);
    expect(await h.stores.users.findById(userId)).toBeNull();
    expect(await h.stores.chats.get(userId, chats.body[0].id)).toBeNull();
    const left = await request(h.app).get("/v1/chats").set(kept.auth).expect(200);
    expect(left.body).toEqual(others.body);
  });
});
