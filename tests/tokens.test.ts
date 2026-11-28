import { SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTokenKit } from "../src/auth/tokens.js";
import { SECRET } from "./helpers/harness.js";

const kit = createTokenKit(SECRET, 900);

afterEach(() => vi.useRealTimers());

describe("access tokens", () => {
  it("round-trips the user and session", async () => {
    const token = await kit.signAccess({ userId: "u1", sessionId: "s1" });
    expect(await kit.verifyAccess(token)).toEqual({ userId: "u1", sessionId: "s1" });
  });

  it("expires after the lifetime, with a few seconds of grace", async () => {
    const now = Date.now();
    const token = await kit.signAccess({ userId: "u1", sessionId: "s1" }, now);
    expect(await kit.verifyAccess(token, now + 899_000)).not.toBeNull();
    expect(await kit.verifyAccess(token, now + 906_000)).toBeNull();
  });

  it("rejects a token signed with another secret", async () => {
    const other = createTokenKit("another-secret-another-secret-12345", 900);
    const token = await other.signAccess({ userId: "u1", sessionId: "s1" });
    expect(await kit.verifyAccess(token)).toBeNull();
  });

  it("rejects a tampered token", async () => {
    const token = await kit.signAccess({ userId: "u1", sessionId: "s1" });
    const [header, payload, signature] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ sub: "someone-else", sid: "s1" })).toString("base64url");
    expect(await kit.verifyAccess(`${header}.${forged}.${signature}`)).toBeNull();
    expect(await kit.verifyAccess(`${header}.${payload}`)).toBeNull();
  });

  it("rejects an unsigned token (alg none)", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ sub: "u1", sid: "s1", iss: "sanatanai-api", aud: "sanatanai", exp: 9_999_999_999 }),
    ).toString("base64url");
    expect(await kit.verifyAccess(`${header}.${payload}.`)).toBeNull();
  });

  it("rejects a token meant for another audience or issuer", async () => {
    const key = new TextEncoder().encode(SECRET);
    const make = (iss: string, aud: string) =>
      new SignJWT({ sid: "s1" })
        .setProtectedHeader({ alg: "HS256" })
        .setSubject("u1")
        .setIssuer(iss)
        .setAudience(aud)
        .setExpirationTime("5m")
        .sign(key);
    expect(await kit.verifyAccess(await make("sanatanai-api", "sanatanai"))).not.toBeNull();
    expect(await kit.verifyAccess(await make("sanatanai-api", "other-app"))).toBeNull();
    expect(await kit.verifyAccess(await make("someone-else", "sanatanai"))).toBeNull();
  });

  it("rejects a token without a session id", async () => {
    const key = new TextEncoder().encode(SECRET);
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("u1")
      .setIssuer("sanatanai-api")
      .setAudience("sanatanai")
      .setExpirationTime("5m")
      .sign(key);
    expect(await kit.verifyAccess(token)).toBeNull();
  });

  it("rejects garbage", async () => {
    expect(await kit.verifyAccess("")).toBeNull();
    expect(await kit.verifyAccess("not.a.jwt")).toBeNull();
  });

  it("reports its lifetime", () => {
    expect(kit.accessTtlSeconds).toBe(900);
  });
});

describe("refresh tokens", () => {
  it("are long, random and different every time", () => {
    const a = kit.newRefreshToken();
    const b = kit.newRefreshToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("hash to something that is not the token", () => {
    const token = kit.newRefreshToken();
    const hash = kit.hashRefreshToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
    expect(kit.hashRefreshToken(token)).toBe(hash);
  });
});

describe("one-time codes", () => {
  it("are six digits", () => {
    for (let i = 0; i < 200; i++) expect(kit.newOtp()).toMatch(/^\d{6}$/);
  });

  it("never start with zero, so they never lose a digit", () => {
    for (let i = 0; i < 200; i++) expect(kit.newOtp()[0]).not.toBe("0");
  });

  it("match only the right code for the right email", () => {
    const hash = kit.hashOtp("ada@example.com", "123456");
    expect(kit.otpMatches("ada@example.com", "123456", hash)).toBe(true);
    expect(kit.otpMatches("ada@example.com", "123457", hash)).toBe(false);
    expect(kit.otpMatches("grace@example.com", "123456", hash)).toBe(false);
  });

  it("do not match a stored value of another length", () => {
    expect(kit.otpMatches("ada@example.com", "123456", "short")).toBe(false);
  });

  it("depend on the server secret", () => {
    const other = createTokenKit("another-secret-another-secret-12345", 900);
    expect(other.hashOtp("a@b.co", "123456")).not.toBe(kit.hashOtp("a@b.co", "123456"));
  });
});
