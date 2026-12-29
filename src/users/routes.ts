import { Router } from "express";
import { z } from "zod";
import { currentUser, requireAuth } from "../auth/middleware.js";
import type { AuthService } from "../auth/service.js";
import type { TokenKit } from "../auth/tokens.js";
import { badRequest, notFound } from "../lib/errors.js";
import { MEMORY_MAX_COUNT, confirmBody, localeSchema, memorySchema } from "../lib/schemas.js";
import { clearSessionCookies } from "../auth/cookies.js";
import type { CookieSettings } from "../auth/cookies.js";
import type { Stores } from "../stores/types.js";
import { publicUser } from "../types.js";

const patchBody = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    preferredLocale: localeSchema.optional(),
    memories: z.array(memorySchema).max(MEMORY_MAX_COUNT).optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, "Nothing to change");

const deleteMemoryBody = z.object({ memory: z.string().min(1).max(1000) });

/** Mounted at /v1/me. */
export function userRoutes(deps: { auth: AuthService; tokens: TokenKit; stores: Stores; cookies: CookieSettings }) {
  const { auth, tokens, cookies, stores } = deps;
  const { users, chats, sessions, otps } = stores;
  const router = Router();
  router.use(requireAuth(tokens, users));

  router.get("/", (req, res) => {
    res.json(publicUser(currentUser(req)));
  });

  router.patch("/", async (req, res) => {
    const patch = patchBody.parse(req.body);
    const updated = await users.update(currentUser(req).id, patch);
    if (!updated) throw notFound("User not found");
    res.json(publicUser(updated));
  });

  // Removes the account and its data. The user goes last: if a step fails, the
  // account is still there to sign in to and try again.
  router.delete("/", async (req, res) => {
    const { id, email } = currentUser(req);
    await auth.confirmCode(email, confirmBody.parse(req.body ?? {}).otp);
    await chats.deleteAll(id);
    await otps.delete(email);
    await otps.resetAttempts(email);
    await sessions.revokeAllForUser(id);
    await users.delete(id);
    clearSessionCookies(res, cookies);
    res.status(204).end();
  });

  router.get("/memories", (req, res) => {
    // Longest first, which is the order the app has always shown them in.
    const memories = [...currentUser(req).memories].sort((a, b) => b.length - a.length);
    res.json(memories);
  });

  router.delete("/memories", async (req, res) => {
    const { memory } = deleteMemoryBody.parse(req.body);
    const removed = await users.removeMemory(currentUser(req).id, memory);
    if (!removed) throw badRequest("That memory does not exist");
    res.status(204).end();
  });

  return router;
}
