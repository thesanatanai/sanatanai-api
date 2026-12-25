import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { MAX_CHAT_BYTES, MAX_JSON_BYTES } from "../src/chats/transfer.js";
import { unzip, zip } from "../src/chats/zip.js";
import { createHarness, sendMessage, signIn } from "./helpers/harness.js";
import type { Harness, Session } from "./helpers/harness.js";

const messages = [
  { role: "user", parts: [{ text: "see this" }, { inlineData: { data: "QUJD", mimeType: "image/png" } }] },
  { role: "model", parts: [{ text: "एक बिल्ली" }] },
];
const file = (changes: Record<string, unknown> = {}) => ({
  format: "sanatan-ai-chat",
  version: 1,
  exportedAt: "2026-01-01T00:00:00.000Z",
  title: "Cats",
  messages,
  ...changes,
});

const pack = (content: object) => zip("chat.json", Buffer.from(JSON.stringify(content)));
const upload = (h: Harness, s: Session, bytes: Buffer, type = "application/zip") =>
  request(h.app).post("/v1/chats/import").set(s.auth).set("Content-Type", type).send(bytes);
const importFile = async (h: Harness, s: Session, content: object) => upload(h, s, await pack(content));

/** The exported archive and the JSON in it. */
async function exportFile(h: Harness, s: Session, id: string) {
  const res = await request(h.app)
    .get(`/v1/chats/${id}/export`)
    .set(s.auth)
    .buffer()
    .parse((stream, done) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => done(null, Buffer.concat(chunks)));
    })
    .expect(200)
    .expect("Content-Type", "application/zip");
  const bytes = res.body as Buffer;
  const json = JSON.parse((await unzip(bytes, "chat.json", MAX_JSON_BYTES)).toString()) as object;
  return { bytes, json };
}

async function setup() {
  const h = createHarness();
  const s = await signIn(h);
  return { h, s };
}

describe("exporting a chat", () => {
  it("gives the whole chat, attachments included, without moving it up the list", async () => {
    const { h, s } = await setup();
    const id = (await importFile(h, s, file())).body.id as string;
    await request(h.app).patch(`/v1/chats/${id}`).set(s.auth).send({ timestamp: 5 }).expect(204);

    const { json } = await exportFile(h, s, id);
    expect(json).toEqual({ ...file(), exportedAt: expect.any(String) });
    const list = await request(h.app).get("/v1/chats").set(s.auth);
    expect(list.body[0].timestamp).toBe(5);
  });

  it("refuses an empty chat", async () => {
    const { h, s } = await setup();
    const id = (await request(h.app).post("/v1/chats").set(s.auth)).body.id as string;
    const res = await request(h.app).get(`/v1/chats/${id}/export`).set(s.auth).expect(400);
    expect(res.body.code).toBe("empty_chat");
  });

  it("is only for the chat's owner", async () => {
    const { h, s } = await setup();
    const id = (await importFile(h, s, file())).body.id as string;
    const grace = await signIn(h, "grace@example.com");
    await request(h.app).get(`/v1/chats/${id}/export`).set(grace.auth).expect(404);
    await request(h.app).get(`/v1/chats/${id}/export`).expect(401);
  });
});

describe("importing a chat", () => {
  it("makes a new chat for the caller and leaves the others alone", async () => {
    const { h, s } = await setup();
    const first = (await importFile(h, s, file())).body;
    const second = (await importFile(h, s, file())).body;
    expect(second.id).not.toBe(first.id);
    expect(first).toEqual({ id: expect.any(String), title: "Cats", timestamp: expect.any(Number) });

    const chat = await request(h.app).get(`/v1/chats/${first.id}`).set(s.auth).expect(200);
    expect(chat.body.messages).toEqual(messages);
  });

  it("moves a chat from one account to another", async () => {
    const { h, s } = await setup();
    const id = (await importFile(h, s, file())).body.id as string;
    const exported = (await exportFile(h, s, id)).bytes;
    const grace = await signIn(h, "grace@example.com");
    const copy = (await upload(h, grace, exported).expect(201)).body.id as string;
    const chat = await request(h.app).get(`/v1/chats/${copy}`).set(grace.auth).expect(200);
    expect(chat.body).toMatchObject({ title: "Cats", messages });
  });

  it("can be continued, with the imported messages as history", async () => {
    const { h, s } = await setup();
    const id = (await importFile(h, s, file())).body.id as string;
    await sendMessage(h, s, id, { message: { parts: [{ text: "and now?" }] } });
    expect(h.ai.calls[0]!.contents).toHaveLength(3);
  });

  it("names a chat that has no title, and ignores fields it does not know", async () => {
    const { h, s } = await setup();
    const res = await importFile(h, s, file({ title: "  ", userId: "someone-else", id: "chosen" }));
    expect(res.status).toBe(201);
    expect(res.body.title).toBe("New Chat");
    expect(res.body.id).not.toBe("chosen");
  });

  it.each([
    ["another kind of file", { format: "other" }],
    ["a newer version", { version: 2 }],
    ["no messages", { messages: [] }],
    ["an unknown role", { messages: [{ role: "system", parts: [{ text: "x" }] }] }],
    ["an empty part", { messages: [{ role: "user", parts: [{}] }] }],
  ])("refuses %s", async (_name, changes) => {
    const { h, s } = await setup();
    expect((await importFile(h, s, file(changes))).status).toBe(400);
  });

  it.each([
    ["bytes that are not an archive", async () => Buffer.from("hello"), "application/zip"],
    ["the JSON on its own", async () => Buffer.from(JSON.stringify(file())), "application/json"],
    ["an archive of something else", () => zip("notes.txt", Buffer.from("hello")), "application/zip"],
    ["an archive whose chat is not JSON", () => zip("chat.json", Buffer.from("hello")), "application/zip"],
    ["a damaged archive", async () => (await pack(file())).fill(0, 45, 60), "application/zip"],
    ["a cut-off archive", async () => (await pack(file())).subarray(0, 60), "application/zip"],
  ])("refuses %s", async (_name, bytes, type) => {
    const { h, s } = await setup();
    const res = await upload(h, s, await bytes(), type).expect(400);
    expect(res.body.code).toBe("invalid_chat_file");
  });

  it("stops unpacking an archive that grows past the limit", async () => {
    const { h, s } = await setup();
    const bomb = await zip("chat.json", Buffer.alloc(MAX_JSON_BYTES * 4));
    expect(bomb.length).toBeLessThan(100_000);
    const res = await upload(h, s, bomb).expect(413);
    expect(res.body.code).toBe("chat_too_large");
  });

  it("accepts a chat file another tool zipped, with other files beside the chat", async () => {
    const { h, s } = await setup();
    const dir = mkdtempSync(join(tmpdir(), "chat-"));
    writeFileSync(join(dir, "notes.txt"), "hello");
    writeFileSync(join(dir, "chat.json"), JSON.stringify(file()));
    execFileSync("zip", ["-q", "chat.sanatan", "notes.txt", "chat.json"], { cwd: dir });
    await upload(h, s, readFileSync(join(dir, "chat.sanatan")), "application/octet-stream").expect(201);
    rmSync(dir, { recursive: true });
  });

  it("refuses a chat too large to store", async () => {
    const { h, s } = await setup();
    const data = "A".repeat(MAX_CHAT_BYTES);
    const res = await importFile(h, s, file({ messages: [{ role: "user", parts: [{ inlineData: { data, mimeType: "image/png" } }] }] }));
    expect(res.status).toBe(413);
    expect(res.body.code).toBe("chat_too_large");
  });

  it("needs a token", async () => {
    await request(createHarness().app).post("/v1/chats/import").send(await pack(file())).expect(401);
  });
});
