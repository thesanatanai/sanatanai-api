import type { Content, Part } from "@google/genai";
import type { Message } from "../types.js";

/**
 * Prepares messages for Gemini. Old chats can hold empty parts and empty
 * messages left over from tool calls, which Gemini rejects. Keep only text and
 * attachments, drop empty messages and join neighbours with the same role.
 */
export function toGeminiHistory(messages: Message[]): Content[] {
  const out: Content[] = [];
  for (const message of messages) {
    const parts: Part[] = [];
    for (const part of message.parts) {
      if (part.text) parts.push({ text: part.text });
      if (part.inlineData) parts.push({ inlineData: part.inlineData });
    }
    if (!parts.length) continue;
    const previous = out.at(-1);
    if (previous?.role === message.role) previous.parts?.push(...parts);
    else out.push({ role: message.role, parts });
  }
  return out;
}

/** The inverse, for saving: only text and attachments are ever stored. */
export function toStoredMessages(contents: Content[]): Message[] {
  const out: Message[] = [];
  for (const content of contents) {
    const parts: Message["parts"] = [];
    for (const part of content.parts ?? []) {
      if (part.text) parts.push({ text: part.text });
      if (part.inlineData?.data && part.inlineData.mimeType) {
        parts.push({ inlineData: { data: part.inlineData.data, mimeType: part.inlineData.mimeType } });
      }
    }
    if (parts.length && (content.role === "user" || content.role === "model")) {
      out.push({ role: content.role, parts });
    }
  }
  return out;
}

/**
 * Joins what the model returned in one step into the parts to replay to
 * Gemini. Function calls, thoughts and anything carrying a thoughtSignature
 * are kept exactly as received (Gemini 3 requires that); only neighbouring
 * plain-text parts are joined and empty ones dropped.
 */
export function mergeParts(parts: Part[]): Part[] {
  const isPlain = (part?: Part) =>
    !!part &&
    typeof part.text === "string" &&
    !part.thought &&
    !part.thoughtSignature &&
    !part.functionCall &&
    !part.inlineData;

  const out: Part[] = [];
  for (const part of parts) {
    if (isPlain(part)) {
      if (!part.text) continue;
      const previous = out.at(-1);
      if (previous && isPlain(previous)) {
        previous.text += part.text;
        continue;
      }
    }
    out.push({ ...part });
  }
  return out;
}
