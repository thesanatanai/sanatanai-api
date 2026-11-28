import request from "supertest";
import { describe, expect, it } from "vitest";
import { createHarness, signIn } from "./helpers/harness.js";
import type { Harness, Session } from "./helpers/harness.js";

const message = (role: "user" | "model", text: string) => ({ role, parts: [{ text }] });

async function newChat(h: Harness, s: Session) {
  const res = await request(h.app).post("/v1/chats").set(s.auth).expect(200);
  return res.body.id as string;
}

describe("listing chats", () => {
  it("needs a token", async () => {
    await request(createHarness().app).get("/v1/chats").expect(401);
  });

  it("gives a new user one empty chat to start in", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const res = await request(h.app).get("/v1/chats").set(s.auth).expect(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({ title: "New Chat", id: expect.any(String) });
  });

  it("does not create another one on the next call", async () => {
    const h = createHarness();
    const s = await signIn(h);
    await request(h.app).get("/v1/chats").set(s.auth);
    const res = await request(h.app).get("/v1/chats").set(s.auth);
    expect(res.body).toHaveLength(1);
  });

  it("lists the newest first and never includes messages", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const first = await newChat(h, s);
    await request(h.app).patch(`/v1/chats/${first}`).set(s.auth).send({ messages: [message("user", "hi")], timestamp: 1000 });
    const second = await newChat(h, s);
    await request(h.app).patch(`/v1/chats/${second}`).set(s.auth).send({ messages: [message("user", "yo")], timestamp: 2000 });

    const res = await request(h.app).get("/v1/chats").set(s.auth).expect(200);
    expect(res.body.map((c: { id: string }) => c.id)).toEqual([second, first]);
    for (const chat of res.body) expect(chat).not.toHaveProperty("messages");
  });

  it("shows only the caller's chats", async () => {
    const h = createHarness();
    const ada = await signIn(h, "ada@example.com");
    const grace = await signIn(h, "grace@example.com");
    const adasChat = await newChat(h, ada);
    const res = await request(h.app).get("/v1/chats").set(grace.auth);
    expect(res.body.map((c: { id: string }) => c.id)).not.toContain(adasChat);
  });
});

describe("creating chats", () => {
  it("reuses an empty chat instead of piling up blank ones", async () => {
    const h = createHarness();
    const s = await signIn(h);
    expect(await newChat(h, s)).toBe(await newChat(h, s));
  });

  it("makes a new one once the last one has messages", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const first = await newChat(h, s);
    await request(h.app).patch(`/v1/chats/${first}`).set(s.auth).send({ messages: [message("user", "hi")] });
    expect(await newChat(h, s)).not.toBe(first);
  });
});

describe("reading a chat", () => {
  it("returns the messages and moves the chat to the top", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const id = await newChat(h, s);
    await request(h.app)
      .patch(`/v1/chats/${id}`)
      .set(s.auth)
      .send({ messages: [message("user", "hi"), message("model", "namaste")], timestamp: 5 });

    const res = await request(h.app).get(`/v1/chats/${id}`).set(s.auth).expect(200);
    expect(res.body.messages).toEqual([message("user", "hi"), message("model", "namaste")]);
    expect(res.body.timestamp).toBeGreaterThan(5);

    const list = await request(h.app).get("/v1/chats").set(s.auth);
    expect(list.body[0].timestamp).toBe(res.body.timestamp);
  });

  it("is 404 for a chat that does not exist", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const res = await request(h.app).get("/v1/chats/nope").set(s.auth).expect(404);
    expect(res.body.code).toBe("not_found");
  });

  it("is 404, not 403, for someone else's chat, so ids cannot be probed", async () => {
    const h = createHarness();
    const ada = await signIn(h, "ada@example.com");
    const grace = await signIn(h, "grace@example.com");
    const id = await newChat(h, ada);
    await request(h.app).get(`/v1/chats/${id}`).set(grace.auth).expect(404);
  });
});

describe("updating a chat", () => {
  it("renames it", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const id = await newChat(h, s);
    await request(h.app).patch(`/v1/chats/${id}`).set(s.auth).send({ title: "  Gita study " }).expect(204);
    const res = await request(h.app).get(`/v1/chats/${id}`).set(s.auth);
    expect(res.body.title).toBe("Gita study");
  });

  it("keeps attachments", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const id = await newChat(h, s);
    const withFile = { role: "user", parts: [{ text: "see this" }, { inlineData: { data: "QUJD", mimeType: "image/png" } }] };
    await request(h.app).patch(`/v1/chats/${id}`).set(s.auth).send({ messages: [withFile] }).expect(204);
    const res = await request(h.app).get(`/v1/chats/${id}`).set(s.auth);
    expect(res.body.messages).toEqual([withFile]);
  });

  it.each([
    ["an empty body", {}],
    ["an empty title", { title: "  " }],
    ["a bad role", { messages: [{ role: "system", parts: [{ text: "x" }] }] }],
    ["an empty part", { messages: [{ role: "user", parts: [{}] }] }],
    ["a negative timestamp", { timestamp: -1 }],
    ["an unknown field", { id: "x" }],
  ])("rejects %s", async (_name, body) => {
    const h = createHarness();
    const s = await signIn(h);
    const id = await newChat(h, s);
    await request(h.app).patch(`/v1/chats/${id}`).set(s.auth).send(body).expect(400);
  });

  it("is 404 for a chat that is not the caller's, and changes nothing", async () => {
    const h = createHarness();
    const ada = await signIn(h, "ada@example.com");
    const grace = await signIn(h, "grace@example.com");
    const id = await newChat(h, ada);
    await request(h.app).patch(`/v1/chats/${id}`).set(grace.auth).send({ title: "Hacked" }).expect(404);
    const res = await request(h.app).get(`/v1/chats/${id}`).set(ada.auth);
    expect(res.body.title).toBe("New Chat");
  });
});

describe("deleting a chat", () => {
  it("removes it", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const id = await newChat(h, s);
    await request(h.app).delete(`/v1/chats/${id}`).set(s.auth).expect(204);
    await request(h.app).get(`/v1/chats/${id}`).set(s.auth).expect(404);
  });

  it("is 404 the second time", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const id = await newChat(h, s);
    await request(h.app).delete(`/v1/chats/${id}`).set(s.auth).expect(204);
    await request(h.app).delete(`/v1/chats/${id}`).set(s.auth).expect(404);
  });

  it("cannot delete someone else's chat", async () => {
    const h = createHarness();
    const ada = await signIn(h, "ada@example.com");
    const grace = await signIn(h, "grace@example.com");
    const id = await newChat(h, ada);
    await request(h.app).delete(`/v1/chats/${id}`).set(grace.auth).expect(404);
    await request(h.app).get(`/v1/chats/${id}`).set(ada.auth).expect(200);
  });
});
