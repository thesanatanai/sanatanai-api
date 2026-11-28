import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const valid = {
  MONGO_URI: "mongodb://127.0.0.1:27017/test",
  RESEND_API: "re_key",
  JWT_SECRET: "x".repeat(32),
  GOOGLE_CLIENT_ID: "client",
  GENAI: "genai",
  TAVILY_API: "tavily",
};

describe("loadConfig", () => {
  it("fills in defaults", () => {
    const config = loadConfig(valid);
    expect(config).toMatchObject({
      NODE_ENV: "development",
      PORT: 8080,
      STORE: "mongo",
      MAILER: "resend",
      ACCESS_TOKEN_TTL_SECONDS: 900,
      REFRESH_TOKEN_TTL_DAYS: 30,
      MAX_TOOL_CALLS: 8,
      CORS_ORIGINS: [],
    });
  });

  it("splits CORS_ORIGINS on commas and trims them", () => {
    const config = loadConfig({ ...valid, CORS_ORIGINS: " https://a.com , https://b.com ,," });
    expect(config.CORS_ORIGINS).toEqual(["https://a.com", "https://b.com"]);
  });

  it("treats empty values as not set", () => {
    expect(loadConfig({ ...valid, PORT: "" }).PORT).toBe(8080);
    expect(() => loadConfig({ ...valid, GENAI: "" })).toThrow(/GENAI/);
  });

  it("lists every problem at once", () => {
    let message = "";
    try {
      loadConfig({});
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      message = (err as Error).message;
    }
    for (const name of ["JWT_SECRET", "GOOGLE_CLIENT_ID", "GENAI", "TAVILY_API", "MONGO_URI", "RESEND_API"]) {
      expect(message).toContain(name);
    }
  });

  it("rejects a short JWT secret", () => {
    expect(() => loadConfig({ ...valid, JWT_SECRET: "short" })).toThrow(/at least 32/);
  });

  it("does not need Mongo or Resend when running in memory with the console mailer", () => {
    const { MONGO_URI: _m, RESEND_API: _r, ...rest } = valid;
    expect(() => loadConfig({ ...rest, STORE: "memory", MAILER: "console" })).not.toThrow();
  });

  it("refuses the memory store and the console mailer in production", () => {
    const rest = { ...valid, NODE_ENV: "production" };
    expect(() => loadConfig({ ...rest, STORE: "memory" })).toThrow(/not allowed in production/);
    expect(() => loadConfig({ ...rest, MAILER: "console" })).toThrow(/not allowed in production/);
    expect(() => loadConfig(rest)).not.toThrow();
  });

  it("rejects out-of-range numbers", () => {
    expect(() => loadConfig({ ...valid, PORT: "70000" })).toThrow(/PORT/);
    expect(() => loadConfig({ ...valid, ACCESS_TOKEN_TTL_SECONDS: "5" })).toThrow(/ACCESS_TOKEN_TTL_SECONDS/);
    expect(() => loadConfig({ ...valid, MAX_TOOL_CALLS: "0" })).toThrow(/MAX_TOOL_CALLS/);
  });
});
