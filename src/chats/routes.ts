import express, { Router } from "express";
import { z } from "zod";
import { currentUser, requireAuth } from "../auth/middleware.js";
import type { TokenKit } from "../auth/tokens.js";
import { badRequest, notFound } from "../lib/errors.js";
import { messageSchema } from "../lib/messageSchemas.js";
import { chatIdSchema } from "../lib/schemas.js";
import type { ChatStore, UserStore } from "../stores/types.js";
import type { ChatPatch } from "../types.js";
import { assertStorable, chatFileSchema, packChatFile, toChatFile, unpackChatFile } from "./transfer.js";

const patchBody = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    timestamp: z.number().int().nonnegative().optional(),
    messages: z.array(messageSchema).optional(),
  })
  .strict();

/** Mounted at /v1/chats. The streaming and title routes are added by the AI module. */
export function chatRoutes(deps: { tokens: TokenKit; users: UserStore; chats: ChatStore; bodyLimit: string }) {
  const { tokens, users, chats } = deps;
  const router = Router();
  router.use(requireAuth(tokens, users));

  // Every chat of the user. A user with none gets an empty one, so the app
  // always has somewhere to type.
  router.get("/", async (req, res) => {
    const userId = currentUser(req).id;
    let list = await chats.list(userId);
    if (list.length === 0) list = [await chats.create(userId)];
    res.json(list);
  });

  // A new chat, unless an empty one already exists. Then that one is reused.
  router.post("/", async (req, res) => {
    const userId = currentUser(req).id;
    const chat = (await chats.findEmpty(userId)) ?? (await chats.create(userId));
    res.status(200).json({ id: chat.id });
  });

  // Always a new chat: an import never changes one that exists.
  // The body is the file itself. The app's JSON parser leaves it alone unless it says it is JSON.
  const fileBody = express.raw({ type: () => true, limit: deps.bodyLimit });
  router.post("/import", fileBody, async (req, res) => {
    const file = chatFileSchema.parse(await unpackChatFile(req.body));
    assertStorable(file.messages);
    const chat = await chats.create(currentUser(req).id, file.title || undefined, file.messages);
    res.status(201).json(chat);
  });

  // The chat as a file to keep. Unlike opening it, this leaves its place in the list alone.
  router.get("/:chatId/export", async (req, res) => {
    const chatId = chatIdSchema.parse(req.params["chatId"]);
    const chat = await chats.get(currentUser(req).id, chatId);
    if (!chat) throw notFound("Chat not found");
    // Built first: a type set before a failure would stick to the error's JSON.
    const file = await packChatFile(toChatFile(chat));
    res.type("application/zip").send(file);
  });

  router.get("/:chatId", async (req, res) => {
    const userId = currentUser(req).id;
    const chatId = chatIdSchema.parse(req.params["chatId"]);
    const chat = await chats.get(userId, chatId);
    if (!chat) throw notFound("Chat not found");
    // Opening a chat moves it to the top of the list.
    const timestamp = Date.now();
    await chats.update(userId, chatId, { timestamp });
    res.json({ ...chat, timestamp });
  });

  router.patch("/:chatId", async (req, res) => {
    const userId = currentUser(req).id;
    const chatId = chatIdSchema.parse(req.params["chatId"]);
    const body = patchBody.parse(req.body);
    const patch: ChatPatch = {};
    if (body.title !== undefined) patch.title = body.title;
    if (body.timestamp !== undefined) patch.timestamp = body.timestamp;
    if (body.messages !== undefined) patch.messages = body.messages;
    if (Object.keys(patch).length === 0) throw badRequest("Nothing to change");
    if (!(await chats.update(userId, chatId, patch))) throw notFound("Chat not found");
    res.status(204).end();
  });

  router.delete("/:chatId", async (req, res) => {
    const chatId = chatIdSchema.parse(req.params["chatId"]);
    if (!(await chats.delete(currentUser(req).id, chatId))) throw notFound("Chat not found");
    res.status(204).end();
  });

  return router;
}
