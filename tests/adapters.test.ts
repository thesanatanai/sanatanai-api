import { pino } from "pino";
import type { Logger } from "pino";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The real libraries are replaced, so no test here touches the network.
const resendSend = vi.fn();
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: resendSend };
  },
}));

const verifyIdToken = vi.fn();
vi.mock("google-auth-library", () => ({
  OAuth2Client: class {
    verifyIdToken = verifyIdToken;
  },
}));

const tavilySearch = vi.fn();
const tavilyExtract = vi.fn();
vi.mock("@tavily/core", () => ({
  tavily: () => ({ search: tavilySearch, extract: tavilyExtract }),
}));

import { createGeminiClient } from "../src/ai/gemini.js";
import { createTavilyTools } from "../src/ai/tools.js";
import { createGoogleVerifier } from "../src/auth/google.js";
import { createConsoleMailer, createResendMailer } from "../src/auth/mailer.js";

beforeEach(() => vi.clearAllMocks());

const silent = pino({ level: "silent" });

describe("Resend mailer", () => {
  it("sends the code in both the HTML and the plain-text version", async () => {
    resendSend.mockResolvedValue({ error: null });
    await createResendMailer("re_key", "Sanatan AI <hi@example.com>").sendOtp("ada@example.com", "482913", "signin");
    expect(resendSend).toHaveBeenCalledTimes(1);
    const mail = resendSend.mock.calls[0]![0];
    expect(mail).toMatchObject({ to: "ada@example.com", from: "Sanatan AI <hi@example.com>", subject: "Your sign-in code" });
    expect(mail.html).toContain("482913");
    expect(mail.html).not.toContain("{{{OTP}}}");
    expect(mail.text).toContain("482913");
  });

  it("says what the code will do, so it is not mistaken for a sign-in code", async () => {
    resendSend.mockResolvedValue({ error: null });
    await createResendMailer("re_key", "x@example.com").sendOtp("ada@example.com", "482913", "delete_account");
    const mail = resendSend.mock.calls[0]![0];
    expect(mail.subject).toBe("Code to delete your account");
    expect(mail.html).toContain("permanently delete");
    expect(mail.html).not.toContain("{{{");
    expect(mail.text).toContain("permanently delete");
  });

  it("throws when Resend reports an error, so the caller can say the email was not sent", async () => {
    resendSend.mockResolvedValue({ error: { message: "domain not verified" } });
    await expect(createResendMailer("re_key", "x@example.com").sendOtp("ada@example.com", "123456", "signin")).rejects.toThrow(
      /domain not verified/,
    );
  });

  it("passes a network failure on", async () => {
    resendSend.mockRejectedValue(new Error("socket hang up"));
    await expect(createResendMailer("re_key", "x@example.com").sendOtp("a@b.co", "123456", "signin")).rejects.toThrow(/socket hang up/);
  });
});

describe("console mailer", () => {
  it("logs the code, and says that nothing was emailed", async () => {
    const warn = vi.fn();
    const logger = { warn } as unknown as Logger;
    await createConsoleMailer(logger).sendOtp("ada@example.com", "123456", "delete_account");
    expect(warn).toHaveBeenCalledWith({ to: "ada@example.com", otp: "123456", purpose: "delete_account" }, expect.stringContaining("not emailed"));
  });
});

describe("Google verifier", () => {
  const verify = createGoogleVerifier("client-id");

  it("returns the verified identity, with the address lower-cased", async () => {
    verifyIdToken.mockResolvedValue({
      getPayload: () => ({ email: "Ada@Example.com", email_verified: true, name: "Ada", picture: "https://p/ada.png" }),
    });
    expect(await verify("token")).toEqual({ email: "ada@example.com", name: "Ada", picture: "https://p/ada.png" });
    expect(verifyIdToken).toHaveBeenCalledWith({ idToken: "token", audience: "client-id" });
  });

  it("falls back to the part of the address before the @ when Google gives no name", async () => {
    verifyIdToken.mockResolvedValue({ getPayload: () => ({ email: "ada@example.com", email_verified: true }) });
    expect(await verify("token")).toEqual({ email: "ada@example.com", name: "ada", picture: "" });
  });

  it("refuses an address Google has not verified", async () => {
    verifyIdToken.mockResolvedValue({ getPayload: () => ({ email: "ada@example.com", email_verified: false }) });
    await expect(verify("token")).rejects.toMatchObject({ status: 401, code: "invalid_google_token" });
  });

  it("refuses a token with no address", async () => {
    verifyIdToken.mockResolvedValue({ getPayload: () => ({ email_verified: true }) });
    await expect(verify("token")).rejects.toMatchObject({ status: 401 });
    verifyIdToken.mockResolvedValue({ getPayload: () => undefined });
    await expect(verify("token")).rejects.toMatchObject({ status: 401 });
  });

  it("refuses a token Google cannot verify, without repeating Google's error", async () => {
    verifyIdToken.mockRejectedValue(new Error("Wrong recipient, payload audience != requiredAudience"));
    const error = await verify("token").catch((e: Error) => e);
    expect(error).toMatchObject({ status: 401, code: "invalid_google_token" });
    expect((error as Error).message).not.toContain("audience");
  });
});

describe("Tavily tools", () => {
  const tools = createTavilyTools("key", silent);

  it("returns only what the model needs from a search", async () => {
    tavilySearch.mockResolvedValue({
      answer: "A summary",
      requestId: "r1",
      images: ["x"],
      results: [{ title: "T", url: "https://e.com", content: "C", publishedDate: "2026-01-01", score: 0.9, rawContent: "..." }],
    });
    expect(await tools.search("gita")).toEqual({
      answer: "A summary",
      results: [{ title: "T", url: "https://e.com", content: "C", publishedDate: "2026-01-01" }],
    });
    expect(tavilySearch).toHaveBeenCalledWith("gita", { includeAnswer: "basic", searchDepth: "basic", maxResults: 5 });
  });

  it("turns a search failure into an error the model can read", async () => {
    tavilySearch.mockRejectedValue(new Error("401 bad key"));
    const result = (await tools.search("x")) as { error: string };
    expect(result.error).toMatch(/Unable to search/);
    expect(result.error).not.toContain("bad key");
  });

  it("cuts a long page down and says it did", async () => {
    tavilyExtract.mockResolvedValue({
      results: [
        { url: "https://e.com/long", title: "Long", rawContent: "x".repeat(25_000) },
        { url: "https://e.com/short", title: "Short", rawContent: "tiny" },
        { url: "https://e.com/none", title: "None", rawContent: null },
      ],
      failedResults: [{ url: "https://e.com/bad", error: "timeout" }],
    });
    const result = (await tools.fetchPage("https://e.com/long")) as {
      results: { content: string; truncated: boolean }[];
      failed: unknown[];
    };
    expect(result.results[0]).toMatchObject({ truncated: true });
    expect(result.results[0]!.content).toHaveLength(12_000);
    expect(result.results[1]).toMatchObject({ content: "tiny", truncated: false });
    expect(result.results[2]).toMatchObject({ content: "", truncated: false });
    expect(result.failed).toHaveLength(1);
  });

  it("turns a fetch failure into an error the model can read", async () => {
    tavilyExtract.mockRejectedValue(new Error("boom"));
    expect(await tools.fetchPage("https://e.com")).toEqual({
      error: "Unable to open that page right now. Answer from your own knowledge.",
    });
  });
});

describe("Gemini client", () => {
  it("exposes the two calls the server uses, without contacting Google", () => {
    const client = createGeminiClient("key");
    expect(typeof client.models.generateContent).toBe("function");
    expect(typeof client.models.generateContentStream).toBe("function");
  });
});
