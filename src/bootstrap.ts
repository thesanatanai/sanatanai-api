import type { Express } from "express";
import type { Logger } from "pino";
import { createApp } from "./app.js";
import { createGeminiClient } from "./ai/gemini.js";
import { createTavilyTools } from "./ai/tools.js";
import { createGoogleVerifier } from "./auth/google.js";
import { createConsoleMailer, createResendMailer } from "./auth/mailer.js";
import { loadConfig } from "./config.js";
import type { Config } from "./config.js";
import { createLogger } from "./lib/logger.js";
import { createStores } from "./stores/index.js";
import type { Stores } from "./stores/types.js";

export interface Runtime {
  app: Express;
  config: Config;
  logger: Logger;
  stores: Stores;
}

/** Loads config, connects the stores, and wires the app. Throws ConfigError on bad env. */
export async function bootstrap(): Promise<Runtime> {
  const config = loadConfig();
  const logger = createLogger(config);
  const stores = await createStores(config);

  const app = createApp({
    config,
    logger,
    stores,
    mailer:
      config.MAILER === "console"
        ? createConsoleMailer(logger)
        : createResendMailer(config.RESEND_API!, config.MAIL_FROM),
    google: createGoogleVerifier(config.GOOGLE_CLIENT_ID),
    gemini: createGeminiClient(config.GENAI),
    web: createTavilyTools(config.TAVILY_API, logger),
  });

  return { app, config, logger, stores };
}
