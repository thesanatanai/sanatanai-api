import type { GenerateContentParameters, GenerateContentResponse, Part } from "@google/genai";
import type { Express } from "express";
import { pino } from "pino";
import request from "supertest";
import type { GeminiClient } from "../../src/ai/gemini.js";
import type { WebTools } from "../../src/ai/tools.js";
import { createApp } from "../../src/app.js";
import type { GoogleVerifier } from "../../src/auth/google.js";
import type { CodePurpose, Mailer } from "../../src/auth/mailer.js";
import { loadConfig } from "../../src/config.js";
import type { Config } from "../../src/config.js";
import { unauthorized } from "../../src/lib/errors.js";
import { createMemoryStores } from "../../src/stores/memory.js";
import type { Stores } from "../../src/stores/types.js";

export const SECRET = "test-secret-test-secret-test-secret-1234";

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: "test",
    STORE: "memory",
    MAILER: "console",
    JWT_SECRET: SECRET,
    GOOGLE_CLIENT_ID: "google-client",
    GENAI: "genai-key",
    TAVILY_API: "tavily-key",
    LOG_LEVEL: "silent",
    // Off unless a test is about limits.
    RATE_LIMIT_AUTH: "0",
    RATE_LIMIT_CHAT: "0",
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

export function fakeMailer() {
  const sent: { to: string; otp: string; purpose: CodePurpose }[] = [];
  let failNext = false;
  const mailer: Mailer = {
    async sendOtp(to, otp, purpose) {
      if (failNext) {
        failNext = false;
        throw new Error("mail provider is down");
      }
      sent.push({ to, otp, purpose });
    },
  };
  return {
    mailer,
    sent,
    /** The most recent code sent to this address. */
    lastOtp: (to: string) => sent.filter((mail) => mail.to === to).at(-1)?.otp,
    failNextSend: () => {
      failNext = true;
    },
  };
}

export function fakeGoogle(identities: Record<string, { email: string; name: string; picture?: string }>) {
  const verifier: GoogleVerifier = async (credential) => {
    // "google-ada:<nonce>" is Ada's token made with that nonce.
    const [account = "", nonce] = credential.split(":");
    const identity = identities[account];
    if (!identity) throw unauthorized("Google sign-in could not be verified", "invalid_google_token");
    return { picture: "", nonce, ...identity };
  };
  return verifier;
}

export function fakeWeb() {
  const calls: { tool: "search" | "fetch"; arg: string }[] = [];
  const web: WebTools = {
    async search(query) {
      calls.push({ tool: "search", arg: query });
      return { answer: `answer for ${query}`, results: [{ title: "T", url: "https://example.com", content: "C" }] };
    },
    async fetchPage(url) {
      calls.push({ tool: "fetch", arg: url });
      return { results: [{ url, title: "Page", content: "page text", truncated: false }], failed: [] };
    },
  };
  return { web, calls };
}

/** One step is one call to Gemini; its chunks are streamed one after another. */
export type Chunk = Part[] | "hang" | Error;
export type Step = Chunk[];

export interface RecordedCall {
  model: string;
  contents: NonNullable<GenerateContentParameters["contents"]>;
  config: GenerateContentParameters["config"];
}

/**
 * A scripted Gemini. Each call to generateContentStream plays the next step
 * (the last step repeats). "hang" waits until the request is aborted.
 */
export function fakeGemini(steps: Step[], text = "A fine answer") {
  const calls: RecordedCall[] = [];
  const textCalls: RecordedCall[] = [];
  let next = 0;
  let textFailure: Error | undefined;
  let textOverride: string | undefined;

  const gemini: GeminiClient = {
    models: {
      async generateContentStream(params) {
        // A server that never stops calling Gemini would hang the test run; fail clearly instead.
        if (calls.length >= 50) throw new Error("runaway: Gemini was called 50 times for one message");
        calls.push({
          model: params.model,
          contents: structuredClone(params.contents),
          config: params.config,
        });
        const step = steps[Math.min(next++, steps.length - 1)] ?? [];
        const signal = params.config?.abortSignal;
        return (async function* () {
          for (const chunk of step) {
            if (chunk === "hang") {
              await new Promise<never>((_, reject) => {
                if (signal?.aborted) reject(new Error("aborted"));
                signal?.addEventListener("abort", () => reject(new Error("aborted")));
              });
            } else if (chunk instanceof Error) {
              throw chunk;
            } else {
              yield { candidates: [{ content: { role: "model", parts: chunk } }] } as GenerateContentResponse;
            }
          }
        })();
      },
      async generateContent(params) {
        textCalls.push({ model: params.model, contents: structuredClone(params.contents), config: params.config });
        if (textFailure) throw textFailure;
        return { text: textOverride ?? text } as GenerateContentResponse;
      },
    },
  };
  return {
    gemini,
    calls,
    textCalls,
    failText: (error = new Error("Gemini is down")) => {
      textFailure = error;
    },
    returnText: (value: string) => {
      textOverride = value;
    },
  };
}

// ---------------------------------------------------------------------------
// The whole app
// ---------------------------------------------------------------------------

export interface HarnessOptions {
  config?: Record<string, string>;
  steps?: Step[];
  geminiText?: string;
  stores?: Stores;
}

export function createHarness(options: HarnessOptions = {}) {
  const config = testConfig(options.config);
  const stores = options.stores ?? createMemoryStores();
  const mail = fakeMailer();
  const google = fakeGoogle({
    "google-ada": { email: "ada@example.com", name: "Ada Lovelace", picture: "https://example.com/ada.png" },
    "google-grace": { email: "grace@example.com", name: "Grace Hopper" },
  });
  const ai = fakeGemini(options.steps ?? [[[{ text: "Namaste" }]]], options.geminiText);
  const web = fakeWeb();
  const app: Express = createApp({
    config,
    logger: pino({ level: "silent" }),
    stores,
    mailer: mail.mailer,
    google,
    gemini: ai.gemini,
    web: web.web,
  });
  return { app, config, stores, mail, ai, web };
}

export type Harness = ReturnType<typeof createHarness>;

export interface Session {
  accessToken: string;
  refreshToken: string;
  userId: string;
  auth: { Authorization: string };
}

/** Signs a user in through the real email-code flow. */
export async function signIn(h: Harness, email = "ada@example.com"): Promise<Session> {
  await request(h.app).post("/v1/auth/otp/request").send({ email }).expect(200);
  const otp = h.mail.lastOtp(email)!;
  const res = await request(h.app)
    .post("/v1/auth/otp/verify")
    .set("X-Auth-Mode", "bearer")
    .send({ email, otp })
    .expect(200);
  return {
    accessToken: res.body.accessToken,
    refreshToken: res.body.refreshToken,
    userId: res.body.user.id,
    auth: { Authorization: `Bearer ${res.body.accessToken}` },
  };
}

/** Asks for the emailed code of an action, as a signed-in client does before a destructive request. */
export async function confirmationCode(
  h: Harness,
  auth: { Authorization: string } | { Cookie: string },
  action: "logout_all" | "delete_account",
  email = "ada@example.com",
): Promise<string> {
  await request(h.app).post("/v1/auth/confirm/code").set(auth).send({ action }).expect(200);
  return h.mail.lastOtp(email)!;
}

/** Reads a Server-Sent Events body into its JSON events. */
export function parseEvents(body: string): Record<string, unknown>[] {
  return body
    .split("\n\n")
    .map((block) => block.split("\n").find((line) => line.startsWith("data: ")))
    .filter((line): line is string => Boolean(line))
    .map((line) => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
}

/** supertest only buffers text types by default; this collects an event stream as a string. */
type TextStream = {
  setEncoding(encoding: "utf8"): unknown;
  on(event: "data" | "end", listener: (chunk: string) => void): unknown;
};
export const collectText = (res: TextStream, callback: (err: Error | null, body: string) => void) => {
  let data = "";
  res.setEncoding("utf8");
  res.on("data", (chunk: string) => (data += chunk));
  res.on("end", () => callback(null, data));
};

export async function sendMessage(h: Harness, session: Session, chatId: string, body: unknown) {
  const res = await request(h.app)
    .post(`/v1/chats/${chatId}/messages`)
    .set(session.auth)
    .send(body as object)
    .buffer(true)
    .parse(collectText);
  return { res, events: typeof res.body === "string" ? parseEvents(res.body) : [] };
}
