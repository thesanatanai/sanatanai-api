import { z } from "zod";
import { HttpError } from "../lib/errors.js";
import type { Chat, Message } from "../types.js";
import { unzip, zip } from "./zip.js";

/**
 * The chat file: what "Export chat" saves (as `<chat name>.sanatan`) and "Import chat" reads. It is
 * a ZIP archive with the chat as JSON in {@link CHAT_FILE_ENTRY}. The web site and the apps only
 * move the file around, so a chat exported from one of them can be imported in any other.
 * Change the version when an older server could no longer read a new file correctly.
 */
export const CHAT_FILE_FORMAT = "sanatan-ai-chat";
export const CHAT_FILE_VERSION = 1;
export const CHAT_FILE_ENTRY = "chat.json";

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
/** How far a chat file may unpack: the messages above, and room for the rest. */
export const MAX_JSON_BYTES = MAX_CHAT_BYTES + 1024 * 1024;

const tooLarge = () => new HttpError(413, "This chat is too large to import", "chat_too_large");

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

export function packChatFile(file: ChatFile): Promise<Buffer> {
  return zip(CHAT_FILE_ENTRY, Buffer.from(JSON.stringify(file)));
}

/**
 * The JSON inside an uploaded chat file, still to be checked against {@link chatFileSchema}.
 * @throws {HttpError} 400 when the bytes are not a chat file, 413 when it unpacks too far
 */
export async function unpackChatFile(body: unknown): Promise<unknown> {
  try {
    if (!Buffer.isBuffer(body)) throw new Error("No file in the body");
    return JSON.parse((await unzip(body, CHAT_FILE_ENTRY, MAX_JSON_BYTES)).toString()) as unknown;
  } catch (error) {
    if ((error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE") throw tooLarge();
    throw new HttpError(400, "This is not a Sanatan AI chat file", "invalid_chat_file");
  }
}

/** @throws {HttpError} 413 when the chat would not fit in the database */
export function assertStorable(messages: Message[]) {
  if (Buffer.byteLength(JSON.stringify(messages)) > MAX_CHAT_BYTES) {
    throw tooLarge();
  }
}
