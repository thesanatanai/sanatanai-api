import { ThinkingLevel } from "@google/genai";
import type { RequestHandler, Response } from "express";
import { Router } from "express";
import type { Logger } from "pino";
import { z } from "zod";
import { currentUser, requireAuth } from "../auth/middleware.js";
import type { TokenKit } from "../auth/tokens.js";
import type { Config } from "../config.js";
import { notFound, upstream } from "../lib/errors.js";
import { newMessageSchema } from "../lib/messageSchemas.js";
import { limiter } from "../lib/rateLimit.js";
import { chatIdSchema } from "../lib/schemas.js";
import type { ChatStore, UserStore } from "../stores/types.js";
import { runChat } from "./engine.js";
import type { StreamEvent } from "./engine.js";
import type { GeminiClient } from "./gemini.js";
import { toGeminiHistory, toStoredMessages } from "./history.js";
import { enhancePrompt, namePrompt, systemPrompt } from "./prompts.js";
import type { ServerTools } from "./tools.js";

const THINKING = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
} as const;

const sendBody = z.object({
  message: newMessageSchema,
  thinking: z.enum(["low", "medium", "high"]).optional(),
  /** The user's custom instruction. Kept by the client, never stored here. */
  persona: z.string().trim().max(2000).optional(),
});
const titleBody = z.object({ message: z.string().trim().min(1).max(4000) });
const enhanceBody = z.object({ message: z.string().trim().min(1).max(4000) });

export interface AiRoutesDeps {
  config: Config;
  logger: Logger;
  tokens: TokenKit;
  users: UserStore;
  chats: ChatStore;
  gemini: GeminiClient;
  tools: ServerTools;
}

/** Sends one Server-Sent Event. */
const sse = (res: Response, event: StreamEvent) => {
  res.write(`data: ${JSON.stringify(event)}\n\n`);
};

const HEARTBEAT_MS = 15_000;

/**
 * Router for /v1/chats/:chatId/messages and /title, plus /v1/enhance.
 * Mount the returned `chats` router under /v1/chats and `enhance` at /v1/enhance.
 */
export function aiRoutes(deps: AiRoutesDeps) {
  const { config, logger, tokens, users, chats, gemini, tools } = deps;
  const auth = requireAuth(tokens, users);
  // One shared budget per user across the three AI endpoints.
  const perUser: RequestHandler = limiter({
    limit: config.RATE_LIMIT_CHAT,
    windowMs: 60_000,
    key: (req) => req.auth?.userId,
  });

  const chatsRouter = Router();
  const enhanceRouter = Router();

  chatsRouter.post("/:chatId/messages", auth, perUser, async (req, res) => {
    const user = currentUser(req);
    const chatId = chatIdSchema.parse(req.params["chatId"]);
    const { message, thinking, persona } = sendBody.parse(req.body);

    const chat = await chats.get(user.id, chatId);
    if (!chat) throw notFound("Chat not found");

    const history = toGeminiHistory([...chat.messages, message]);

    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // tells nginx-style proxies not to buffer
    });
    res.flushHeaders();

    // Abort Gemini when the client goes away. `close` fires on a normal finish
    // too, so only abort if the response had not ended.
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    // Thinking models can be quiet for a while; keep proxies from timing out.
    const heartbeat = setInterval(() => res.write(": ping\n\n"), HEARTBEAT_MS);

    try {
      await runChat({
        gemini,
        tools,
        userId: user.id,
        model: config.CHAT_MODEL,
        systemPrompt: systemPrompt(user.name, user.preferredLocale, user.memories, persona),
        history,
        // The client's choice wins; otherwise a fast default, never the model's own.
        thinkingLevel: THINKING[thinking ?? config.CHAT_THINKING],
        maxToolSteps: config.MAX_TOOL_CALLS,
        signal: abort.signal,
        emit: (event) => {
          if (!res.writableEnded) sse(res, event);
        },
        save: async (contents) => {
          await chats.update(user.id, chatId, {
            messages: toStoredMessages(contents),
            timestamp: Date.now(),
          });
        },
        logger,
      });
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  });

  // Gives a chat a short title based on its first message.
  chatsRouter.post("/:chatId/title", auth, perUser, async (req, res) => {
    const user = currentUser(req);
    const chatId = chatIdSchema.parse(req.params["chatId"]);
    const { message } = titleBody.parse(req.body);
    if (!(await chats.get(user.id, chatId))) throw notFound("Chat not found");

    const title = await generateText(gemini, config.TITLE_MODEL, namePrompt(), message, logger);
    // Models sometimes wrap a title in quotes or add a full stop.
    const clean = title.replace(/^["'`\s]+|["'`\s.]+$/g, "").slice(0, 200);
    if (!clean) throw upstream();

    await chats.update(user.id, chatId, { title: clean });
    res.json({ title: clean });
  });

  // Rewrites the user's draft into a better prompt. Nothing is saved.
  enhanceRouter.post("/", auth, perUser, async (req, res) => {
    const user = currentUser(req);
    const { message } = enhanceBody.parse(req.body);
    const enhanced = await generateText(
      gemini,
      config.ENHANCE_MODEL,
      enhancePrompt(user.name, user.preferredLocale),
      message,
      logger,
    );
    if (!enhanced) throw upstream();
    res.json({ message: enhanced });
  });

  return { chats: chatsRouter, enhance: enhanceRouter };
}

async function generateText(
  gemini: GeminiClient,
  model: string,
  instruction: string,
  text: string,
  logger: Logger,
): Promise<string> {
  try {
    const response = await gemini.models.generateContent({
      model,
      contents: [{ role: "user", parts: [{ text }] }],
      config: { systemInstruction: instruction },
    });
    return (response.text ?? "").trim();
  } catch (err) {
    logger.error({ err }, "Gemini request failed");
    throw upstream();
  }
}
