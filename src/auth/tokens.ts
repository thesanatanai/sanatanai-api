import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { SignJWT, errors, jwtVerify } from "jose";

const ISSUER = "sanatanai-api";
const AUDIENCE = "sanatanai";

export interface AccessClaims {
  userId: string;
  sessionId: string;
}

export interface TokenKit {
  /** A short-lived signed token that proves who the caller is. */
  signAccess(claims: AccessClaims, nowMs?: number): Promise<string>;
  /** Returns null for anything that is not a valid, unexpired access token. */
  verifyAccess(token: string, nowMs?: number): Promise<AccessClaims | null>;
  /** A fresh random refresh token, which the client keeps and the server only hashes. */
  newRefreshToken(): string;
  hashRefreshToken(token: string): string;
  newOtp(): string;
  hashOtp(email: string, otp: string): string;
  otpMatches(email: string, otp: string, storedHash: string): boolean;
  readonly accessTtlSeconds: number;
}

export function createTokenKit(secret: string, accessTtlSeconds: number): TokenKit {
  const key = new TextEncoder().encode(secret);

  const hmac = (label: string, value: string) =>
    createHmac("sha256", secret).update(`${label}\n${value}`).digest("hex");

  return {
    accessTtlSeconds,

    async signAccess({ userId, sessionId }, nowMs = Date.now()) {
      const issuedAt = Math.floor(nowMs / 1000);
      return new SignJWT({ sid: sessionId })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setSubject(userId)
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + accessTtlSeconds)
        .sign(key);
    },

    async verifyAccess(token, nowMs = Date.now()) {
      try {
        const { payload } = await jwtVerify(token, key, {
          algorithms: ["HS256"],
          issuer: ISSUER,
          audience: AUDIENCE,
          clockTolerance: 5,
          currentDate: new Date(nowMs),
        });
        const sessionId = payload["sid"];
        if (!payload.sub || typeof sessionId !== "string") return null;
        return { userId: payload.sub, sessionId };
      } catch (err) {
        // Expired, tampered, wrong audience and so on all mean "not signed in".
        if (err instanceof errors.JOSEError) return null;
        throw err;
      }
    },

    newRefreshToken: () => randomBytes(32).toString("base64url"),

    // The token is 256 random bits, so a plain SHA-256 is enough: there is
    // nothing to brute-force, and a stolen database cannot be used to sign in.
    hashRefreshToken: (token) => createHash("sha256").update(token).digest("hex"),

    newOtp: () => String(randomInt(100_000, 1_000_000)),

    hashOtp: (email, otp) => hmac("otp", `${email}\n${otp}`),

    otpMatches(email, otp, storedHash) {
      const candidate = Buffer.from(hmac("otp", `${email}\n${otp}`));
      const stored = Buffer.from(storedHash);
      return candidate.length === stored.length && timingSafeEqual(candidate, stored);
    },
  };
}
