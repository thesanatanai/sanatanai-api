import { z } from "zod";
import { LOCALES } from "../types.js";

export const MEMORY_MAX_COUNT = 50;
export const MEMORY_MAX_CHARS = 300;

/** Lower-cased and trimmed, so one person cannot end up with two accounts. */
export const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));
export const otpSchema = z.string().trim().regex(/^\d{6}$/, "must be 6 digits");
/** What a signed-in person can be asked to prove themselves again for. */
export const confirmActionSchema = z.enum(["logout_all", "delete_account"]);
export type ConfirmAction = z.infer<typeof confirmActionSchema>;
/** The proof itself: the code emailed for that action, or a fresh Google ID token. Exactly one. */
export const confirmBody = z.union([
  z.strictObject({ otp: otpSchema }),
  z.strictObject({ credential: z.string().min(1).max(4096) }),
]);
export type ConfirmProof = z.infer<typeof confirmBody>;
export const localeSchema = z.enum(LOCALES);
export const chatIdSchema = z.string().min(1).max(128);
export const memorySchema = z.string().trim().min(1).max(MEMORY_MAX_CHARS);
