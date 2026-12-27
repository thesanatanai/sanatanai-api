import { randomUUID } from "node:crypto";
import mongoose, { Schema } from "mongoose";
import type { Chat, ChatPatch, ChatSummary, Message, NewUser, User, UserPatch } from "../types.js";
import { LOCALES } from "../types.js";
import type {
  ChatStore,
  OtpRecord,
  OtpStore,
  SessionRecord,
  SessionStore,
  Stores,
  UserStore,
} from "./types.js";

// "users" and "chats" use the same collection names and fields as the Next.js
// app, so this server can run against the database that app already uses.
// The session and OTP collections are new.

const userSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    name: String,
    email: { type: String, required: true, unique: true },
    picture: { type: String, default: "" },
    preferredLocale: { type: String, enum: LOCALES, default: "en" },
    memories: { type: [String], required: false },
  },
  { versionKey: false },
);

const chatSchema = new Schema({
  id: { type: String, required: true }, // the owner's user id
  title: { type: String, required: true, default: "New Chat" },
  timestamp: { type: Number, required: true, default: Date.now },
  chatId: { type: String, required: true },
  messages: [
    {
      index: Number,
      role: { type: String, enum: ["model", "user"], required: true },
      parts: [
        {
          text: String,
          inlineData: { data: String, mimeType: String },
          // Older chats may carry tool calls here; they are kept but never read.
          functionCall: { id: String, args: Map, name: String },
        },
      ],
    },
  ],
});
chatSchema.index({ id: 1, chatId: 1 }, { unique: true });
chatSchema.index({ chatId: 1 }, { unique: true });

const sessionSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    previousHash: { type: String, default: null, index: true },
    rotatedAt: { type: Number, default: null },
    expiresAt: { type: Number, required: true },
    createdAt: { type: Number, required: true },
    userAgent: { type: String, default: null },
    // Mongo removes a session once this date has passed.
    expiresAtDate: { type: Date, index: { expireAfterSeconds: 0 } },
  },
  { versionKey: false },
);

const otpSchema = new Schema(
  {
    email: { type: String, required: true, unique: true },
    otpHash: { type: String, required: true },
    createdAt: { type: Number, required: true },
    // Mongo removes a code 10 minutes after it was made.
    expiresAtDate: { type: Date, index: { expireAfterSeconds: 0 } },
  },
  { versionKey: false },
);

const attemptSchema = new Schema(
  {
    email: { type: String, required: true, unique: true },
    tries: { type: Number, default: 0 },
    lockedUntil: { type: Number, default: 0 },
    // Mongo removes the record a day after its last change.
    touchedAt: { type: Date, default: Date.now, index: { expireAfterSeconds: 86_400 } },
  },
  { versionKey: false },
);

const OTP_LIFETIME_MS = 10 * 60 * 1000;

type RawMessage = {
  role: "user" | "model";
  parts?: { text?: string | null; inlineData?: { data?: string | null; mimeType?: string | null } | null }[];
};

/** Old documents can hold empty objects, nulls and extra fields; keep only what the API uses. */
function toMessage(raw: RawMessage): Message {
  const parts: Message["parts"] = [];
  for (const part of raw.parts ?? []) {
    const out: Message["parts"][number] = {};
    if (typeof part.text === "string" && part.text) out.text = part.text;
    const inline = part.inlineData;
    if (inline?.data && inline.mimeType) out.inlineData = { data: inline.data, mimeType: inline.mimeType };
    if (out.text !== undefined || out.inlineData) parts.push(out);
  }
  return { role: raw.role, parts };
}

type RawUser = {
  id: string;
  name?: string | null;
  email: string;
  picture?: string | null;
  preferredLocale?: string | null;
  memories?: string[] | null;
};

function toUser(raw: RawUser): User {
  return {
    id: raw.id,
    name: raw.name ?? "Guest",
    email: raw.email,
    picture: raw.picture ?? "",
    preferredLocale: raw.preferredLocale === "hi" ? "hi" : "en",
    memories: raw.memories ?? [],
  };
}

export async function createMongoStores(uri: string): Promise<Stores> {
  const conn = await mongoose
    .createConnection(uri, { serverSelectionTimeoutMS: 10_000 })
    .asPromise();

  const Users = conn.model("users", userSchema);
  const Chats = conn.model("chats", chatSchema);
  const Sessions = conn.model("sessions", sessionSchema);
  const Otps = conn.model("otp_codes", otpSchema);
  const Attempts = conn.model("otp_attempts", attemptSchema);
  await Promise.all([Users, Chats, Sessions, Otps, Attempts].map((model) => model.init()));

  const users: UserStore = {
    async findById(id) {
      const raw = await Users.findOne({ id }).lean();
      return raw ? toUser(raw as RawUser) : null;
    },
    async findByEmail(email) {
      const raw = await Users.findOne({ email }).lean();
      return raw ? toUser(raw as RawUser) : null;
    },
    async create(input: NewUser) {
      const created = await Users.create({ id: randomUUID(), ...input, memories: [] });
      return toUser(created.toObject() as RawUser);
    },
    async update(id, patch: UserPatch) {
      const raw = await Users.findOneAndUpdate({ id }, { $set: patch }, { new: true }).lean();
      return raw ? toUser(raw as RawUser) : null;
    },
    async addMemory(id, memory, max) {
      // Users who deleted their last memory in the old app have `memories: null`,
      // which $addToSet cannot extend.
      await Users.updateOne({ id, memories: null }, { $set: { memories: [] } });
      const result = await Users.updateOne(
        { id, [`memories.${max - 1}`]: { $exists: false } },
        { $addToSet: { memories: memory } },
      );
      if (result.matchedCount === 0) {
        const user = await Users.exists({ id });
        return user ? "full" : "missing";
      }
      return result.modifiedCount === 0 ? "exists" : "added";
    },
    async removeMemory(id, memory) {
      const result = await Users.updateOne({ id }, { $pull: { memories: memory } });
      return result.modifiedCount > 0;
    },
    async delete(id) {
      await Users.deleteOne({ id });
    },
  };

  const summary = (raw: { chatId: string; title: string; timestamp: number }): ChatSummary => ({
    id: raw.chatId,
    title: raw.title,
    timestamp: raw.timestamp,
  });

  const chats: ChatStore = {
    async list(userId) {
      const rows = await Chats.find({ id: userId })
        .select("title chatId timestamp")
        .sort({ timestamp: -1 })
        .lean();
      return rows.map(summary);
    },
    async get(userId, chatId) {
      const raw = await Chats.findOne({ id: userId, chatId }).lean();
      if (!raw) return null;
      const chat: Chat = {
        id: raw.chatId,
        title: raw.title,
        timestamp: raw.timestamp,
        messages: (raw.messages as unknown as RawMessage[]).map(toMessage),
      };
      return chat;
    },
    async create(userId, title = "New Chat", messages = []) {
      const created = await Chats.create({ id: userId, chatId: randomUUID(), title, messages });
      return summary(created);
    },
    async findEmpty(userId) {
      const raw = await Chats.findOne({ id: userId, messages: { $size: 0 } })
        .select("title chatId timestamp")
        .lean();
      return raw ? summary(raw) : null;
    },
    async update(userId, chatId, patch: ChatPatch) {
      const result = await Chats.updateOne({ id: userId, chatId }, { $set: patch });
      return result.matchedCount > 0;
    },
    async delete(userId, chatId) {
      const result = await Chats.deleteOne({ id: userId, chatId });
      return result.deletedCount > 0;
    },
    async deleteAll(userId) {
      await Chats.deleteMany({ id: userId });
    },
  };

  type RawSession = Omit<SessionRecord, never>;
  const toSession = (raw: RawSession): SessionRecord => ({
    id: raw.id,
    userId: raw.userId,
    tokenHash: raw.tokenHash,
    previousHash: raw.previousHash ?? null,
    rotatedAt: raw.rotatedAt ?? null,
    expiresAt: raw.expiresAt,
    createdAt: raw.createdAt,
    userAgent: raw.userAgent ?? null,
  });

  const sessions: SessionStore = {
    async create(record) {
      await Sessions.create({ ...record, expiresAtDate: new Date(record.expiresAt) });
    },
    async rotate(oldHash, newHash, now, newExpiresAt) {
      // One atomic update: if two requests present the same token, Mongo lets
      // only the first one match, because the second no longer finds oldHash.
      const raw = await Sessions.findOneAndUpdate(
        { tokenHash: oldHash, expiresAt: { $gt: now } },
        {
          $set: {
            tokenHash: newHash,
            previousHash: oldHash,
            rotatedAt: now,
            expiresAt: newExpiresAt,
            expiresAtDate: new Date(newExpiresAt),
          },
        },
        { new: true },
      ).lean();
      return raw ? toSession(raw as RawSession) : null;
    },
    async findByHash(hash) {
      const raw = await Sessions.findOne({ $or: [{ tokenHash: hash }, { previousHash: hash }] }).lean();
      return raw ? toSession(raw as RawSession) : null;
    },
    async revoke(sessionId) {
      await Sessions.deleteOne({ id: sessionId });
    },
    async revokeAllForUser(userId) {
      await Sessions.deleteMany({ userId });
    },
  };

  const otps: OtpStore = {
    async get(email) {
      const raw = await Otps.findOne({ email }).lean();
      return raw ? ({ email: raw.email, otpHash: raw.otpHash, createdAt: raw.createdAt } satisfies OtpRecord) : null;
    },
    async put(record) {
      await Otps.updateOne(
        { email: record.email },
        { $set: { ...record, expiresAtDate: new Date(record.createdAt + OTP_LIFETIME_MS) } },
        { upsert: true },
      );
    },
    async delete(email) {
      await Otps.deleteOne({ email });
    },
    async registerAttempt(email) {
      // $inc is one database operation, so parallel guesses each get their own count.
      const raw = await Attempts.findOneAndUpdate(
        { email },
        { $inc: { tries: 1 }, $set: { touchedAt: new Date() } },
        { upsert: true, new: true },
      ).lean();
      return raw?.tries ?? Number.MAX_SAFE_INTEGER; // fail closed
    },
    async resetAttempts(email) {
      await Attempts.deleteOne({ email });
    },
    async lockUntil(email, until) {
      await Attempts.updateOne(
        { email },
        { $set: { lockedUntil: until, touchedAt: new Date() } },
        { upsert: true },
      );
    },
    async lockedUntil(email) {
      const raw = await Attempts.findOne({ email }).lean();
      return raw?.lockedUntil ?? 0;
    },
  };

  return {
    users,
    chats,
    sessions,
    otps,
    async ping() {
      await conn.db?.admin().ping();
    },
    async close() {
      await conn.close();
    },
  };
}
