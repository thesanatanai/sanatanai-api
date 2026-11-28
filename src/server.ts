import { createApp } from "./app.js";
import { createGeminiClient } from "./ai/gemini.js";
import { createTavilyTools } from "./ai/tools.js";
import { createGoogleVerifier } from "./auth/google.js";
import { createConsoleMailer, createResendMailer } from "./auth/mailer.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./lib/logger.js";
import { createStores } from "./stores/index.js";

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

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

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT, store: config.STORE, env: config.NODE_ENV }, "sanatanai-api is listening");
  });
  // Load balancers commonly close idle connections after 60 seconds. Closing
  // ours later than that avoids a rare "connection reset" on reused connections.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "shutting down");
    // Streams in progress get a few seconds to finish before the process ends.
    const force = setTimeout(() => {
      logger.error("shutdown took too long, exiting");
      process.exit(1);
    }, 10_000);
    force.unref();
    server.close(() => {
      stores
        .close()
        .catch((err: unknown) => logger.error({ err }, "error while closing the database"))
        .finally(() => process.exit(0));
    });
    server.closeIdleConnections();
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));

  process.on("unhandledRejection", (err) => logger.error({ err }, "unhandled promise rejection"));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
