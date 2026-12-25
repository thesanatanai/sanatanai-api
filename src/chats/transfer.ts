import { z } from "zod";
import { HttpError } from "../lib/errors.js";
import type { Chat, Message } from "../types.js";

/**
 * The chat file: what "Export chat" saves and "Import chat" reads. The web site and the apps only
 * move this file around, so a chat exported from one of them can be imported in any other.
 * Change the version when an older server could no longer read a new file correctly.
 */
export const CHAT_FILE_FORMAT = "sanatan-ai-chat";
export const CHAT_FILE_VERSION = 1;

export interface ChatFile {
  format: typeof CHAT_FILE_FORMAT;
  version: typeof CHAT_FILE_VERSION;
  /** ISO 8601. */
  exportedAt: string;
  title: string;
  messages: Message[];
}

/** MongoDB refuses a document over 16 MB, and a chat is one document. */
export const MAX_CHAT_BYTES = 15 * 1024 * 1024;

// Looser than what a single send allows: a saved chat joins turns and holds long replies,
// and whatever was exported must be importable again.
const partSchema = z
  .object({
    text: z.string().max(1_000_000).optional(),
    inlineData: z.object({ data: z.string().min(1), mimeType: z.string().min(1).max(127) }).optional(),
  })
  .refine((part) => Boolean(part.text) || part.inlineData !== undefined, "A part needs text or inlineData");

/** Fields this server does not know are dropped, not refused. */
export const chatFileSchema = z.object({
  format: z.literal(CHAT_FILE_FORMAT),
  version: z.literal(CHAT_FILE_VERSION),
  title: z.string().trim().max(200).optional(),
  messages: z
    .array(z.object({ role: z.enum(["user", "model"]), parts: z.array(partSchema).min(1).max(256) }))
    .min(1)
    .max(10_000),
});

export function toChatFile(chat: Chat, now = new Date()): ChatFile {
  // Old chats can hold messages with nothing in them, which an import would refuse.
  const messages = chat.messages.filter((message) => message.parts.length > 0);
  if (!messages.length) throw new HttpError(400, "This chat has no messages to export", "empty_chat");
  return {
    format: CHAT_FILE_FORMAT,
    version: CHAT_FILE_VERSION,
    exportedAt: now.toISOString(),
    title: chat.title,
    messages,
  };
}

/** @throws {HttpError} 413 when the chat would not fit in the database */
export function assertStorable(messages: Message[]) {
  if (Buffer.byteLength(JSON.stringify(messages)) > MAX_CHAT_BYTES) {
    throw new HttpError(413, "This chat is too large to import", "chat_too_large");
  }
}
