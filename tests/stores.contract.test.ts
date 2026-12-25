import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createMemoryStores } from "../src/stores/memory.js";
import { createMongoStores } from "../src/stores/mongo.js";
import type { SessionRecord, Stores } from "../src/stores/types.js";

/**
 * The same expectations for every store. The in-memory store always runs. The
 * Mongo store runs when MONGO_TEST_URI points at a THROWAWAY database, for
 * example: MONGO_TEST_URI=mongodb://127.0.0.1:27017/sanatanai_test pnpm test
 * Every test uses fresh random ids and emails, so it does not need an empty
 * database, but it does leave its documents behind.
 */
function contract(name: string, open: () => Promise<Stores>, skip = false) {
  describe.skipIf(skip)(`${name} store`, () => {
    let stores: Stores;
    // A skipped suite must not connect to anything, so open() is only called
    // when the suite will really run.
    const ready: Promise<unknown> = skip ? Promise.resolve() : open().then((s) => (stores = s));
    afterAll(async () => {
      await ready;
      await stores?.close();
    });

    const email = () => `${randomUUID()}@example.com`;
    const newUser = async (overrides: Partial<Parameters<Stores["users"]["create"]>[0]> = {}) => {
      await ready;
      return stores.users.create({ name: "Ada", email: email(), picture: "", preferredLocale: "en", ...overrides });
    };
    const session = (userId: string, tokenHash: string): SessionRecord => ({
      id: randomUUID(),
      userId,
      tokenHash,
      previousHash: null,
      rotatedAt: null,
      expiresAt: Date.now() + 3_600_000,
      createdAt: Date.now(),
      userAgent: null,
    });

    it("is reachable", async () => {
      await ready;
      await expect(stores.ping()).resolves.toBeUndefined();
    });

    describe("users", () => {
      it("creates a user with an id and no memories, and finds them by id and by email", async () => {
        const user = await newUser({ name: "Grace", picture: "https://p/g.png", preferredLocale: "hi" });
        expect(user).toMatchObject({ name: "Grace", picture: "https://p/g.png", preferredLocale: "hi", memories: [] });
        expect(user.id).toEqual(expect.any(String));
        expect(await stores.users.findById(user.id)).toEqual(user);
        expect(await stores.users.findByEmail(user.email)).toEqual(user);
      });

      it("finds nobody for an unknown id or email", async () => {
        await ready;
        expect(await stores.users.findById(randomUUID())).toBeNull();
        expect(await stores.users.findByEmail(email())).toBeNull();
      });

      it("refuses two users with the same email", async () => {
        const user = await newUser();
        await expect(stores.users.create({ name: "Copy", email: user.email, picture: "", preferredLocale: "en" })).rejects.toThrow();
      });

      it("updates only the fields given", async () => {
        const user = await newUser({ name: "Ada", preferredLocale: "en" });
        const updated = await stores.users.update(user.id, { name: "Ada L." });
        expect(updated).toMatchObject({ name: "Ada L.", preferredLocale: "en", email: user.email });
        expect((await stores.users.update(user.id, { preferredLocale: "hi", memories: ["a", "b"] }))).toMatchObject({
          name: "Ada L.",
          preferredLocale: "hi",
          memories: ["a", "b"],
        });
      });

      it("returns null when updating a user who does not exist", async () => {
        await ready;
        expect(await stores.users.update(randomUUID(), { name: "x" })).toBeNull();
      });

      describe("memories", () => {
        it("adds one, once", async () => {
          const user = await newUser();
          expect(await stores.users.addMemory(user.id, "likes tea", 5)).toBe("added");
          expect(await stores.users.addMemory(user.id, "likes tea", 5)).toBe("exists");
          expect((await stores.users.findById(user.id))!.memories).toEqual(["likes tea"]);
        });

        it("stops at the limit", async () => {
          const user = await newUser();
          for (const m of ["a", "b", "c"]) expect(await stores.users.addMemory(user.id, m, 3)).toBe("added");
          expect(await stores.users.addMemory(user.id, "d", 3)).toBe("full");
          expect((await stores.users.findById(user.id))!.memories).toEqual(["a", "b", "c"]);
        });

        it("cannot be pushed over the limit by parallel requests", async () => {
          const user = await newUser();
          const results = await Promise.all(Array.from({ length: 12 }, (_, i) => stores.users.addMemory(user.id, `m${i}`, 5)));
          expect(results.filter((r) => r === "added")).toHaveLength(5);
          expect((await stores.users.findById(user.id))!.memories).toHaveLength(5);
        });

        it("says when the user does not exist", async () => {
          await ready;
          expect(await stores.users.addMemory(randomUUID(), "x", 5)).toBe("missing");
        });

        it("removes one, and says whether anything was removed", async () => {
          const user = await newUser();
          await stores.users.update(user.id, { memories: ["keep", "drop"] });
          expect(await stores.users.removeMemory(user.id, "drop")).toBe(true);
          expect(await stores.users.removeMemory(user.id, "drop")).toBe(false);
          expect((await stores.users.findById(user.id))!.memories).toEqual(["keep"]);
        });

        it("can add again after the last memory was removed", async () => {
          const user = await newUser();
          await stores.users.addMemory(user.id, "only", 5);
          await stores.users.removeMemory(user.id, "only");
          expect(await stores.users.addMemory(user.id, "again", 5)).toBe("added");
        });
      });
    });

    describe("chats", () => {
      it("creates a chat with a default title, owned by the user", async () => {
        const user = await newUser();
        const created = await stores.chats.create(user.id);
        expect(created).toMatchObject({ title: "New Chat", id: expect.any(String), timestamp: expect.any(Number) });
        expect(await stores.chats.get(user.id, created.id)).toEqual({
          id: created.id,
          title: "New Chat",
          timestamp: created.timestamp,
          messages: [],
        });
      });

      it("creates a chat that already has messages", async () => {
        const user = await newUser();
        const messages = [
          { role: "user" as const, parts: [{ inlineData: { data: "QUJD", mimeType: "image/png" } }] },
          { role: "model" as const, parts: [{ text: "a cat" }] },
        ];
        const created = await stores.chats.create(user.id, "Imported", messages);
        expect(await stores.chats.get(user.id, created.id)).toMatchObject({ title: "Imported", messages });
        expect(await stores.chats.findEmpty(user.id)).toBeNull();
      });

      it("lists newest first, without messages", async () => {
        const user = await newUser();
        const a = await stores.chats.create(user.id, "A");
        const b = await stores.chats.create(user.id, "B");
        await stores.chats.update(user.id, a.id, { timestamp: 1, messages: [{ role: "user", parts: [{ text: "x" }] }] });
        await stores.chats.update(user.id, b.id, { timestamp: 2 });
        const list = await stores.chats.list(user.id);
        expect(list.map((c) => c.id)).toEqual([b.id, a.id]);
        for (const chat of list) expect(chat).not.toHaveProperty("messages");
      });

      it("finds an empty chat only while it has no messages", async () => {
        const user = await newUser();
        expect(await stores.chats.findEmpty(user.id)).toBeNull();
        const chat = await stores.chats.create(user.id);
        expect((await stores.chats.findEmpty(user.id))?.id).toBe(chat.id);
        await stores.chats.update(user.id, chat.id, { messages: [{ role: "user", parts: [{ text: "hi" }] }] });
        expect(await stores.chats.findEmpty(user.id)).toBeNull();
      });

      it("round-trips messages with attachments", async () => {
        const user = await newUser();
        const chat = await stores.chats.create(user.id);
        const messages = [
          { role: "user" as const, parts: [{ text: "see" }, { inlineData: { data: "QUJD", mimeType: "image/png" } }] },
          { role: "model" as const, parts: [{ text: "a cat" }] },
        ];
        expect(await stores.chats.update(user.id, chat.id, { messages, title: "Cats" })).toBe(true);
        expect(await stores.chats.get(user.id, chat.id)).toMatchObject({ title: "Cats", messages });
      });

      it("replaces the messages when asked, including with none", async () => {
        const user = await newUser();
        const chat = await stores.chats.create(user.id);
        await stores.chats.update(user.id, chat.id, { messages: [{ role: "user", parts: [{ text: "x" }] }] });
        await stores.chats.update(user.id, chat.id, { messages: [] });
        expect((await stores.chats.get(user.id, chat.id))!.messages).toEqual([]);
      });

      it("never shows, changes or deletes a chat to someone who does not own it", async () => {
        const ada = await newUser();
        const grace = await newUser();
        const chat = await stores.chats.create(ada.id, "Private");
        expect(await stores.chats.get(grace.id, chat.id)).toBeNull();
        expect(await stores.chats.update(grace.id, chat.id, { title: "Hacked" })).toBe(false);
        expect(await stores.chats.delete(grace.id, chat.id)).toBe(false);
        expect(await stores.chats.list(grace.id)).toEqual([]);
        expect((await stores.chats.get(ada.id, chat.id))!.title).toBe("Private");
      });

      it("deletes once", async () => {
        const user = await newUser();
        const chat = await stores.chats.create(user.id);
        expect(await stores.chats.delete(user.id, chat.id)).toBe(true);
        expect(await stores.chats.delete(user.id, chat.id)).toBe(false);
        expect(await stores.chats.get(user.id, chat.id)).toBeNull();
      });

      it("does not mix up what it returns with what it stored", async () => {
        const user = await newUser();
        const chat = await stores.chats.create(user.id);
        const messages = [{ role: "user" as const, parts: [{ text: "x" }] }];
        await stores.chats.update(user.id, chat.id, { messages });
        messages[0]!.parts[0]!.text = "changed afterwards";
        expect((await stores.chats.get(user.id, chat.id))!.messages[0]!.parts[0]!.text).toBe("x");
      });
    });

    describe("sessions", () => {
      const hash = () => randomUUID().replaceAll("-", "").padEnd(64, "0");

      it("rotates the token and remembers the old one", async () => {
        await ready;
        const [old, next] = [hash(), hash()];
        const record = session(randomUUID(), old);
        await stores.sessions.create(record);
        const now = Date.now();
        const rotated = await stores.sessions.rotate(old, next, now, now + 5000);
        expect(rotated).toMatchObject({ id: record.id, tokenHash: next, previousHash: old, rotatedAt: now, expiresAt: now + 5000 });
        expect((await stores.sessions.findByHash(old))?.id).toBe(record.id);
        expect((await stores.sessions.findByHash(next))?.id).toBe(record.id);
      });

      it("will not rotate with a token that is not current", async () => {
        await ready;
        const [old, next] = [hash(), hash()];
        await stores.sessions.create(session(randomUUID(), old));
        await stores.sessions.rotate(old, next, Date.now(), Date.now() + 5000);
        expect(await stores.sessions.rotate(old, hash(), Date.now(), Date.now() + 5000)).toBeNull();
        expect(await stores.sessions.rotate(hash(), hash(), Date.now(), Date.now() + 5000)).toBeNull();
      });

      it("will not rotate an expired session", async () => {
        await ready;
        const old = hash();
        await stores.sessions.create({ ...session(randomUUID(), old), expiresAt: Date.now() - 1000 });
        expect(await stores.sessions.rotate(old, hash(), Date.now(), Date.now() + 5000)).toBeNull();
      });

      it("lets exactly one of many simultaneous rotations win", async () => {
        await ready;
        const old = hash();
        await stores.sessions.create(session(randomUUID(), old));
        const results = await Promise.all(
          Array.from({ length: 25 }, () => stores.sessions.rotate(old, hash(), Date.now(), Date.now() + 5000)),
        );
        expect(results.filter((r) => r !== null)).toHaveLength(1);
      });

      it("revokes one session, or every session of a user", async () => {
        await ready;
        const userId = randomUUID();
        const [a, b, other] = [session(userId, hash()), session(userId, hash()), session(randomUUID(), hash())];
        for (const s of [a, b, other]) await stores.sessions.create(s);

        await stores.sessions.revoke(a.id);
        expect(await stores.sessions.findByHash(a.tokenHash)).toBeNull();
        expect(await stores.sessions.findByHash(b.tokenHash)).not.toBeNull();

        await stores.sessions.revokeAllForUser(userId);
        expect(await stores.sessions.findByHash(b.tokenHash)).toBeNull();
        expect(await stores.sessions.findByHash(other.tokenHash)).not.toBeNull();
      });

      it("finds nothing for an unknown hash", async () => {
        await ready;
        expect(await stores.sessions.findByHash(hash())).toBeNull();
      });
    });

    describe("one-time codes", () => {
      it("stores a code, replaces it, and deletes it", async () => {
        await ready;
        const to = email();
        expect(await stores.otps.get(to)).toBeNull();
        await stores.otps.put({ email: to, otpHash: "first", createdAt: 1 });
        await stores.otps.put({ email: to, otpHash: "second", createdAt: 2 });
        expect(await stores.otps.get(to)).toEqual({ email: to, otpHash: "second", createdAt: 2 });
        await stores.otps.delete(to);
        expect(await stores.otps.get(to)).toBeNull();
      });

      it("counts guesses one at a time, and gives parallel guesses different numbers", async () => {
        await ready;
        const to = email();
        expect(await stores.otps.registerAttempt(to)).toBe(1);
        expect(await stores.otps.registerAttempt(to)).toBe(2);
        const counts = await Promise.all(Array.from({ length: 20 }, () => stores.otps.registerAttempt(to)));
        expect([...counts].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 3));
      });

      it("locks an email until a time, and unlocks it on reset", async () => {
        await ready;
        const to = email();
        expect(await stores.otps.lockedUntil(to)).toBe(0);
        await stores.otps.lockUntil(to, 12345);
        expect(await stores.otps.lockedUntil(to)).toBe(12345);
        await stores.otps.registerAttempt(to);
        expect(await stores.otps.lockedUntil(to)).toBe(12345); // counting does not unlock
        await stores.otps.resetAttempts(to);
        expect(await stores.otps.lockedUntil(to)).toBe(0);
        expect(await stores.otps.registerAttempt(to)).toBe(1);
      });

      it("keeps emails apart", async () => {
        await ready;
        const [a, b] = [email(), email()];
        await stores.otps.registerAttempt(a);
        await stores.otps.lockUntil(a, 99);
        expect(await stores.otps.registerAttempt(b)).toBe(1);
        expect(await stores.otps.lockedUntil(b)).toBe(0);
      });
    });
  });
}

contract("memory", async () => createMemoryStores());

const mongoUri = process.env["MONGO_TEST_URI"];
contract("mongo", () => createMongoStores(mongoUri!), !mongoUri);
