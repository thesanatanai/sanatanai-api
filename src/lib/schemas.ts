import { z } from "zod";
import { LOCALES } from "../types.js";

export const MEMORY_MAX_COUNT = 50;
export const MEMORY_MAX_CHARS = 300;

/** Lower-cased and trimmed, so one person cannot end up with two accounts. */
export const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));
export const otpSchema = z.string().trim().regex(/^\d{6}$/, "must be 6 digits");
/** Body of a request that needs the emailed code again: deleting, or signing out everywhere. */
export const confirmBody = z.object({ otp: otpSchema });
export const localeSchema = z.enum(LOCALES);
export const chatIdSchema = z.string().min(1).max(128);
export const memorySchema = z.string().trim().min(1).max(MEMORY_MAX_CHARS);
