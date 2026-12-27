import { randomUUID } from "node:crypto";
import type { Chat, ChatPatch, ChatSummary, NewUser, User, UserPatch } from "../types.js";
import type {
  ChatStore,
  OtpRecord,
  OtpStore,
  SessionRecord,
  SessionStore,
  Stores,
  UserStore,
} from "./types.js";

/**
 * Everything lives in this process and is lost on restart. Meant for tests and
 * for trying the API locally without a database (STORE=memory).
 */
export function createMemoryStores(): Stores {
  const users = new Map<string, User>();
  const chats = new Map<string, Chat & { userId: string }>();
  const sessions = new Map<string, SessionRecord>();
  const otps = new Map<string, OtpRecord>();
  const attempts = new Map<string, { tries: number; lockedUntil: number }>();

  const clone = <T>(value: T): T => structuredClone(value);

  const userStore: UserStore = {
    async findById(id) {
      const user = users.get(id);
      return user ? clone(user) : null;
    },
    async findByEmail(email) {
      for (const user of users.values()) if (user.email === email) return clone(user);
      return null;
    },
    async create(input: NewUser) {
      for (const user of users.values()) {
        if (user.email === input.email) throw new Error("A user with this email already exists");
      }
      const user: User = { id: randomUUID(), memories: [], ...input };
      users.set(user.id, user);
      return clone(user);
    },
    async update(id, patch: UserPatch) {
      const user = users.get(id);
      if (!user) return null;
      if (patch.name !== undefined) user.name = patch.name;
      if (patch.preferredLocale !== undefined) user.preferredLocale = patch.preferredLocale;
      if (patch.memories !== undefined) user.memories = [...patch.memories];
      return clone(user);
    },
    async addMemory(id, memory, max) {
      const user = users.get(id);
      if (!user) return "missing";
      if (user.memories.length >= max) return "full";
      if (user.memories.includes(memory)) return "exists";
      user.memories.push(memory);
      return "added";
    },
    async removeMemory(id, memory) {
      const user = users.get(id);
      if (!user) return false;
      const before = user.memories.length;
      user.memories = user.memories.filter((saved) => saved !== memory);
      return user.memories.length !== before;
    },
    async delete(id) {
      users.delete(id);
    },
  };

  const summary = (chat: Chat): ChatSummary => ({
    id: chat.id,
    title: chat.title,
    timestamp: chat.timestamp,
  });
  const owned = (userId: string, chatId: string) => {
    const chat = chats.get(chatId);
    return chat?.userId === userId ? chat : undefined;
  };

  const chatStore: ChatStore = {
    async list(userId) {
      return [...chats.values()]
        .filter((chat) => chat.userId === userId)
        .sort((a, b) => b.timestamp - a.timestamp)
        .map(summary);
    },
    async get(userId, chatId) {
      const chat = owned(userId, chatId);
      if (!chat) return null;
      const { userId: _owner, ...rest } = clone(chat);
      return rest;
    },
    async create(userId, title = "New Chat", messages = []) {
      const chat = { id: randomUUID(), userId, title, timestamp: Date.now(), messages: clone(messages) };
      chats.set(chat.id, chat);
      return summary(chat);
    },
    async findEmpty(userId) {
      for (const chat of chats.values()) {
        if (chat.userId === userId && chat.messages.length === 0) return summary(chat);
      }
      return null;
    },
    async update(userId, chatId, patch: ChatPatch) {
      const chat = owned(userId, chatId);
      if (!chat) return false;
      if (patch.title !== undefined) chat.title = patch.title;
      if (patch.timestamp !== undefined) chat.timestamp = patch.timestamp;
      if (patch.messages !== undefined) chat.messages = clone(patch.messages);
      return true;
    },
    async delete(userId, chatId) {
      return owned(userId, chatId) ? chats.delete(chatId) : false;
    },
    async deleteAll(userId) {
      for (const [id, chat] of chats) if (chat.userId === userId) chats.delete(id);
    },
  };

  const sessionStore: SessionStore = {
    async create(record) {
      sessions.set(record.id, clone(record));
    },
    async rotate(oldHash, newHash, now, newExpiresAt) {
      for (const session of sessions.values()) {
        if (session.tokenHash === oldHash && session.expiresAt > now) {
          session.previousHash = oldHash;
          session.tokenHash = newHash;
          session.rotatedAt = now;
          session.expiresAt = newExpiresAt;
          return clone(session);
        }
      }
      return null;
    },
    async findByHash(hash) {
      for (const session of sessions.values()) {
        if (session.tokenHash === hash || session.previousHash === hash) return clone(session);
      }
      return null;
    },
    async revoke(sessionId) {
      sessions.delete(sessionId);
    },
    async revokeAllForUser(userId) {
      for (const [id, session] of sessions) if (session.userId === userId) sessions.delete(id);
    },
  };

  const otpStore: OtpStore = {
    async get(email) {
      const record = otps.get(email);
      return record ? { ...record } : null;
    },
    async put(record) {
      otps.set(record.email, { ...record });
    },
    async delete(email) {
      otps.delete(email);
    },
    async registerAttempt(email) {
      const entry = attempts.get(email) ?? { tries: 0, lockedUntil: 0 };
      entry.tries += 1;
      attempts.set(email, entry);
      return entry.tries;
    },
    async resetAttempts(email) {
      attempts.delete(email);
    },
    async lockUntil(email, until) {
      const entry = attempts.get(email) ?? { tries: 0, lockedUntil: 0 };
      entry.lockedUntil = until;
      attempts.set(email, entry);
    },
    async lockedUntil(email) {
      return attempts.get(email)?.lockedUntil ?? 0;
    },
  };

  return {
    users: userStore,
    chats: chatStore,
    sessions: sessionStore,
    otps: otpStore,
    async ping() {},
    async close() {},
  };
}
