import { z } from "zod";

const csv = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );

const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(0).max(65535).default(8080),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    /** Number of reverse proxies in front of the server (for client IPs). */
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    /** Comma-separated browser origins allowed to call the API. "*" allows all. */
    CORS_ORIGINS: csv,
    /**
     * Cookies carry the session in browsers. Set this to the shared parent
     * domain (`example.com`) when the site and the API are on sibling hosts.
     */
    COOKIE_DOMAIN: z.string().min(1).optional(),
    /** Defaults to true in production, false elsewhere (localhost is plain http). */
    COOKIE_SECURE: z.enum(["true", "false"]).optional(),
    COOKIE_SAMESITE: z.enum(["lax", "strict", "none"]).default("lax"),
    /** Largest JSON body for chat messages (attachments are inline base64). */
    BODY_LIMIT: z.string().default("20mb"),

    STORE: z.enum(["mongo", "memory"]).default("mongo"),
    MONGO_URI: z.string().min(1).optional(),
    MAILER: z.enum(["resend", "console"]).default("resend"),
    RESEND_API: z.string().min(1).optional(),
    MAIL_FROM: z.string().min(1).default("Sanatan AI <sanatan@shivam.click>"),

    JWT_SECRET: z.string().min(32, "must be at least 32 characters"),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(30).default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).default(30),
    GOOGLE_CLIENT_ID: z.string().min(1),

    GENAI: z.string().min(1),
    TAVILY_API: z.string().min(1),
    CHAT_MODEL: z.string().min(1).default("gemini-3.6-flash"),
    TITLE_MODEL: z.string().min(1).default("gemini-3.5-flash-lite"),
    ENHANCE_MODEL: z.string().min(1).default("gemini-3.1-flash-lite"),
    /**
     * How hard the chat model thinks when the client does not ask for a level.
     * Thoughts are not streamed, so every bit of thinking is silent waiting
     * before the first letter. Leaving this to the model's default (high on
     * Gemini 3) is what made chat replies take minutes to start.
     */
    CHAT_THINKING: z.enum(["minimal", "low", "medium", "high"]).default("low"),
    MAX_TOOL_CALLS: z.coerce.number().int().min(1).max(50).default(8),

    /** Requests per IP per 15 minutes on /v1/auth. 0 turns the limit off. */
    RATE_LIMIT_AUTH: z.coerce.number().int().min(0).default(40),
    /** Chat messages per user per minute. 0 turns the limit off. */
    RATE_LIMIT_CHAT: z.coerce.number().int().min(0).default(20),
  });

/**
 * Rules that connect two settings. They read the raw values instead of living
 * in a Zod refinement, because Zod skips refinements once any field has
 * failed, and the person fixing a deployment should see every problem at once.
 */
function crossChecks(env: Record<string, string | undefined>): string[] {
  const problems: string[] = [];
  const store = env["STORE"] ?? "mongo";
  const mailer = env["MAILER"] ?? "resend";

  if (store === "mongo" && !env["MONGO_URI"]) problems.push("MONGO_URI: is required when STORE=mongo");
  if (mailer === "resend" && !env["RESEND_API"]) problems.push("RESEND_API: is required when MAILER=resend");
  const domain = env["COOKIE_DOMAIN"];
  if (domain && !/^\.?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(domain)) {
    problems.push("COOKIE_DOMAIN: must be a bare domain such as example.com (no scheme, port or path)");
  }
  const secure = env["COOKIE_SECURE"] ?? (env["NODE_ENV"] === "production" ? "true" : "false");
  if (env["COOKIE_SAMESITE"] === "none" && secure !== "true") {
    problems.push("COOKIE_SAMESITE: none needs COOKIE_SECURE=true");
  }
  if (env["NODE_ENV"] === "production") {
    if (secure !== "true") problems.push("COOKIE_SECURE: cookies must be secure in production");
    if (store === "memory") problems.push("STORE: memory store is not allowed in production");
    if (mailer === "console") problems.push("MAILER: console mailer is not allowed in production");
  }
  return problems;
}

export type Config = z.infer<typeof envSchema>;

/** The cookie rules that follow from the configuration. */
export function cookieSettings(config: Config) {
  return {
    domain: config.COOKIE_DOMAIN,
    secure: (config.COOKIE_SECURE ?? (config.NODE_ENV === "production" ? "true" : "false")) === "true",
    sameSite: config.COOKIE_SAMESITE,
  } as const;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Reads and checks the environment. Empty values count as not set. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value !== ""),
  );
  const result = envSchema.safeParse(present);
  const problems = [
    ...(result.success
      ? []
      : result.error.issues.map((issue) => `${issue.path.join(".") || "environment"}: ${issue.message}`)),
    ...crossChecks(present),
  ];
  if (!result.success || problems.length > 0) {
    throw new ConfigError(`Invalid environment:\n${problems.map((line) => `  - ${line}`).join("\n")}`);
  }
  return result.data;
}
