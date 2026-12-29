import cors from "cors";
import express from "express";
import type { Express } from "express";
import { pinoHttp } from "pino-http";
import type { Logger } from "pino";
import { aiRoutes } from "./ai/routes.js";
import type { GeminiClient } from "./ai/gemini.js";
import { createServerTools } from "./ai/tools.js";
import type { WebTools } from "./ai/tools.js";
import type { GoogleVerifier } from "./auth/google.js";
import type { Mailer } from "./auth/mailer.js";
import { authRoutes } from "./auth/routes.js";
import { AuthService } from "./auth/service.js";
import { createTokenKit } from "./auth/tokens.js";
import { chatRoutes } from "./chats/routes.js";
import { cookieSettings } from "./config.js";
import type { Config } from "./config.js";
import { originGuard } from "./auth/csrf.js";
import { errorHandler, notFoundHandler } from "./lib/errors.js";
import { helmet } from "./lib/helmet.js";
import type { Stores } from "./stores/types.js";
import { userRoutes } from "./users/routes.js";

/** Everything the app talks to. Tests pass fakes; server.ts passes the real ones. */
export interface AppDeps {
  config: Config;
  logger: Logger;
  stores: Stores;
  mailer: Mailer;
  google: GoogleVerifier;
  gemini: GeminiClient;
  web: WebTools;
  /** Replaces the clock, for tests of expiry. */
  now?: () => number;
}

export function createApp(deps: AppDeps): Express {
  const { config, logger, stores, mailer, google, gemini, web } = deps;
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", config.TRUST_PROXY);

  app.use(
    pinoHttp({
      logger,
      // Probes hit these every few seconds; they would drown the real traffic.
      autoLogging: { ignore: (req) => req.url === "/healthz" || req.url === "/readyz" },
    }),
  );
  app.use(helmet());

  // Browsers on other origins need CORS, and the session is in cookies, so the
  // listed origins may send credentials. "*" cannot be combined with credentials:
  // it serves apps that use bearer tokens, and no browser sends cookies for it.
  const origins = config.CORS_ORIGINS;
  const wildcard = origins.includes("*");
  app.use(
    cors({
      origin: wildcard ? "*" : origins.length ? origins : false,
      credentials: !wildcard,
      methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Authorization", "Content-Type", "X-Auth-Mode"],
      maxAge: 86_400,
    }),
  );
  app.use(originGuard(origins));
  app.use(express.json({ limit: config.BODY_LIMIT }));

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });
  app.get("/readyz", async (_req, res) => {
    try {
      await stores.ping();
      res.json({ status: "ready" });
    } catch (err) {
      logger.error({ err }, "readiness check failed");
      res.status(503).json({ status: "unavailable" });
    }
  });

  const tokens = createTokenKit(config.JWT_SECRET, config.ACCESS_TOKEN_TTL_SECONDS);
  const auth = new AuthService({
    users: stores.users,
    sessions: stores.sessions,
    otps: stores.otps,
    mailer,
    google,
    tokens,
    refreshTtlMs: config.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
    ...(deps.now ? { now: deps.now } : {}),
  });
  const tools = createServerTools({ web, users: stores.users, logger });
  const ai = aiRoutes({
    config,
    logger,
    tokens,
    users: stores.users,
    chats: stores.chats,
    gemini,
    tools,
  });

  const v1 = express.Router();
  v1.use(
    "/auth",
    authRoutes({
      auth,
      tokens,
      users: stores.users,
      cookies: cookieSettings(config),
      refreshTtlSeconds: config.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60,
      rateLimit: config.RATE_LIMIT_AUTH,
    }),
  );
  v1.use("/me", userRoutes({ auth, tokens, stores, cookies: cookieSettings(config) }));
  // The AI router goes first: it handles /:chatId/messages and /:chatId/title.
  v1.use("/chats", ai.chats);
  v1.use("/chats", chatRoutes({ tokens, users: stores.users, chats: stores.chats, bodyLimit: config.BODY_LIMIT }));
  v1.use("/enhance", ai.enhance);
  app.use("/v1", v1);

  app.use(notFoundHandler);
  app.use(errorHandler(logger));
  return app;
}
