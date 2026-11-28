import { z } from "zod";

/** Largest text in one part. Long pastes are fine; this only stops abuse. */
export const MAX_TEXT_CHARS = 100_000;
/** One text part plus up to three attachments, as the app allows. */
export const MAX_PARTS = 4;

const inlineDataSchema = z.object({
  data: z.string().min(1),
  mimeType: z.string().min(1).max(127),
});

const partSchema = z
  .object({
    text: z.string().max(MAX_TEXT_CHARS).optional(),
    inlineData: inlineDataSchema.optional(),
  })
  .refine((part) => Boolean(part.text) || part.inlineData !== undefined, "A part needs text or inlineData");

/** A message as the model sees it, in either direction. */
export const messageSchema = z.object({
  role: z.enum(["user", "model"]),
  parts: z.array(partSchema).max(MAX_PARTS * 8),
});

/** What the user sends: always a user message with something in it. */
export const newMessageSchema = z.object({
  role: z.literal("user").default("user"),
  parts: z.array(partSchema).min(1).max(MAX_PARTS),
});
