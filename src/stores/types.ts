import type { Chat, ChatPatch, ChatSummary, Message, NewUser, User, UserPatch } from "../types.js";

export interface UserStore {
  findById(id: string): Promise<User | null>;
  findByEmail(email: string): Promise<User | null>;
  create(input: NewUser): Promise<User>;
  update(id: string, patch: UserPatch): Promise<User | null>;
  /** Adds one memory unless it is already saved or the user has `max` memories. */
  addMemory(id: string, memory: string, max: number): Promise<"added" | "exists" | "full" | "missing">;
  /** Removes every memory equal to `memory`. Returns whether anything was removed. */
  removeMemory(id: string, memory: string): Promise<boolean>;
  delete(id: string): Promise<void>;
}

export interface ChatStore {
  /** Newest first. Never includes messages. */
  list(userId: string): Promise<ChatSummary[]>;
  get(userId: string, chatId: string): Promise<Chat | null>;
  /** Empty unless `messages` is given, as an import does. */
  create(userId: string, title?: string, messages?: Message[]): Promise<ChatSummary>;
  /** A chat with no messages yet, so "new chat" can reuse it. */
  findEmpty(userId: string): Promise<ChatSummary | null>;
  update(userId: string, chatId: string, patch: ChatPatch): Promise<boolean>;
  delete(userId: string, chatId: string): Promise<boolean>;
  deleteAll(userId: string): Promise<void>;
}

/** One signed-in device. The refresh token itself is never stored, only its hash. */
export interface SessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  /** The hash this session had before its last rotation, to spot a replayed token. */
  previousHash: string | null;
  rotatedAt: number | null;
  expiresAt: number;
  createdAt: number;
  userAgent: string | null;
}

export interface SessionStore {
  create(record: SessionRecord): Promise<void>;
  /**
   * Atomically swaps the token hash of the live session that has `oldHash`.
   * Of two concurrent calls with the same hash, only one gets the session back.
   */
  rotate(oldHash: string, newHash: string, now: number, newExpiresAt: number): Promise<SessionRecord | null>;
  /** The session whose current OR previous token hash is `hash`. */
  findByHash(hash: string): Promise<SessionRecord | null>;
  revoke(sessionId: string): Promise<void>;
  revokeAllForUser(userId: string): Promise<void>;
}

export interface OtpRecord {
  /**
   * What the code is filed under: the address for a sign-in code, and the purpose
   * with the address for any other (see `AuthService`).
   */
  email: string;
  otpHash: string;
  createdAt: number;
}

export interface OtpStore {
  get(email: string): Promise<OtpRecord | null>;
  /** Replaces any code the email already has. */
  put(record: OtpRecord): Promise<void>;
  delete(email: string): Promise<void>;
  /** Counts one guess in a single atomic step and returns the new total. */
  registerAttempt(email: string): Promise<number>;
  /** Forgets all guesses and any lock for the email. */
  resetAttempts(email: string): Promise<void>;
  lockUntil(email: string, until: number): Promise<void>;
  /** Epoch ms the lock ends; 0 when the email is not locked. */
  lockedUntil(email: string): Promise<number>;
}

export interface Stores {
  users: UserStore;
  chats: ChatStore;
  sessions: SessionStore;
  otps: OtpStore;
  /** Cheap check used by /readyz. */
  ping(): Promise<void>;
  close(): Promise<void>;
}
