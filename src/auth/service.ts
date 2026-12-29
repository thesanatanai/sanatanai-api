import { randomBytes, randomUUID } from "node:crypto";
import { HttpError, tooManyRequests, unauthorized } from "../lib/errors.js";
import { confirmActionSchema } from "../lib/schemas.js";
import type { ConfirmAction, ConfirmProof } from "../lib/schemas.js";
import type { Locale, User } from "../types.js";
import { publicUser } from "../types.js";
import type { OtpStore, SessionStore, UserStore } from "../stores/types.js";
import type { GoogleIdentity, GoogleVerifier } from "./google.js";
import type { CodePurpose, Mailer } from "./mailer.js";
import type { TokenKit } from "./tokens.js";

/** Wrong guesses allowed per code before it is burned and the email is locked. */
export const MAX_OTP_TRIES = 5;
export const OTP_LOCK_MS = 15 * 60 * 1000;
/** A code is valid for this long. */
export const OTP_LIFETIME_MS = 10 * 60 * 1000;
/** Asking for a new code is blocked for this long after the last one. */
export const OTP_RESEND_MS = 2 * 60 * 1000;
/** Two refreshes with the same token this close together are a race, not a theft. */
export const REFRESH_RACE_GRACE_MS = 10_000;

const LOCKED = "Too many attempts. Please try again later.";

/**
 * Every purpose has its own code, so one that was asked for to sign in cannot
 * delete the account, and the other way round.
 */
const codeKey = (email: string, purpose: CodePurpose) => (purpose === "signin" ? email : `${purpose}:${email}`);
const challengeKey = (email: string, action: ConfirmAction) => `google:${action}:${email}`;

export interface AuthResult {
  tokenType: "Bearer";
  accessToken: string;
  /** Seconds until the access token stops working. */
  expiresIn: number;
  refreshToken: string;
  user: ReturnType<typeof publicUser>;
}

export interface AuthServiceDeps {
  users: UserStore;
  sessions: SessionStore;
  otps: OtpStore;
  mailer: Mailer;
  google: GoogleVerifier;
  tokens: TokenKit;
  refreshTtlMs: number;
  now?: () => number;
}

export interface ClientInfo {
  userAgent?: string | undefined;
}

export class AuthService {
  private readonly now: () => number;

  constructor(private readonly deps: AuthServiceDeps) {
    // Looked up on every call, not once here, so a replaced clock is noticed.
    this.now = deps.now ?? (() => Date.now());
  }

  async loginWithGoogle(credential: string, locale: Locale | undefined, client: ClientInfo) {
    const identity = await this.deps.google(credential);
    const existing = await this.deps.users.findByEmail(identity.email);
    const user =
      existing ??
      (await this.deps.users.create({
        name: identity.name,
        email: identity.email,
        picture: identity.picture,
        preferredLocale: locale ?? "hi",
      }));
    return this.startSession(user, client);
  }

  /**
   * Emails a six-digit code that works only for `purpose`. Returns how many seconds
   * until another can be requested.
   */
  async requestOtp(email: string, purpose: CodePurpose = "signin"): Promise<{ newIn: number }> {
    const { otps, tokens, mailer } = this.deps;

    // A locked email cannot ask for a fresh code, or the lock would be pointless.
    if (await this.isLocked(email)) throw tooManyRequests(LOCKED);

    const key = codeKey(email, purpose);
    const existing = await otps.get(key);
    if (existing) {
      const left = existing.createdAt + OTP_RESEND_MS - this.now();
      if (left > 0) {
        throw tooManyRequests("OTP already sent. Please wait for 2 minutes before requesting a new one.", {
          newIn: Math.ceil(left / 1000),
        });
      }
    }

    const otp = tokens.newOtp();
    try {
      await mailer.sendOtp(email, otp, purpose);
    } catch (err) {
      throw new HttpError(502, "We could not send the email. Please try again.", "mail_failed", {}, err);
    }

    await otps.put({ email: key, otpHash: tokens.hashOtp(key, otp), createdAt: this.now() });
    // A new code gets a fresh set of guesses.
    await otps.resetAttempts(key);
    return { newIn: OTP_RESEND_MS / 1000 };
  }

  async verifyOtp(email: string, otp: string, locale: Locale | undefined, client: ClientInfo) {
    const { users } = this.deps;
    try {
      await this.confirmCode(email, "signin", otp);
    } catch (error) {
      // Signing in has always answered 401 for an expired code.
      if (error instanceof HttpError && error.code === "otp_expired") throw unauthorized("OTP expired", "otp_expired");
      throw error;
    }

    const existing = await users.findByEmail(email);
    const user =
      existing ??
      (await users.create({
        name: "Guest",
        email,
        picture: "",
        preferredLocale: locale ?? "hi",
      }));
    return this.startSession(user, client);
  }

  /**
   * Checks the code emailed for `purpose` and spends it. Failures are 400, never
   * 401, so a client with a good session does not mistake a bad code for an
   * expired token.
   */
  async confirmCode(email: string, purpose: CodePurpose, otp: string): Promise<void> {
    const { otps, tokens } = this.deps;
    const key = codeKey(email, purpose);

    if (await this.isLocked(email)) throw tooManyRequests(LOCKED);

    const record = await otps.get(key);
    if (!record) throw new HttpError(400, "OTP expired", "otp_expired");
    if (record.createdAt + OTP_LIFETIME_MS < this.now()) {
      await otps.delete(key);
      throw new HttpError(400, "OTP expired", "otp_expired");
    }

    // The guess is counted BEFORE it is compared, in one atomic step, so
    // parallel requests cannot all slip in under the limit.
    const tries = await otps.registerAttempt(key);
    if (tries > MAX_OTP_TRIES) {
      await this.lockOut(email, key);
      throw tooManyRequests(LOCKED);
    }

    if (!tokens.otpMatches(key, otp, record.otpHash)) {
      if (tries >= MAX_OTP_TRIES) {
        await this.lockOut(email, key);
        throw tooManyRequests(LOCKED);
      }
      throw new HttpError(400, "OTP Invalid", "otp_invalid");
    }

    await otps.resetAttempts(key);
    await otps.delete(key);
  }

  /**
   * A one-time value the client puts into its Google sign-in request. The ID token
   * then carries it, which proves the token was made just now, for this action: a
   * token from signing in, or from the other action, is refused.
   */
  async googleChallenge(email: string, action: ConfirmAction): Promise<{ nonce: string }> {
    const { otps, tokens } = this.deps;
    const key = challengeKey(email, action);
    const nonce = randomBytes(24).toString("base64url");
    await otps.put({ email: key, otpHash: tokens.hashOtp(key, nonce), createdAt: this.now() });
    return { nonce };
  }

  /**
   * The proof asked for before an account is deleted or signed out everywhere: a
   * stolen access token alone is not enough.
   */
  async confirm(email: string, action: ConfirmAction, proof: ConfirmProof): Promise<void> {
    if ("otp" in proof) return this.confirmCode(email, action, proof.otp);

    const { otps, tokens, google } = this.deps;
    const key = challengeKey(email, action);
    const record = await otps.get(key);
    if (!record || record.createdAt + OTP_LIFETIME_MS < this.now()) {
      throw new HttpError(400, "Please verify with Google again", "google_expired");
    }
    let identity: GoogleIdentity;
    try {
      identity = await google(proof.credential);
    } catch {
      throw new HttpError(400, "Google sign-in could not be verified", "google_invalid");
    }
    if (identity.email !== email.toLowerCase()) {
      throw new HttpError(400, "That is a different Google account", "google_mismatch");
    }
    if (!identity.nonce || !tokens.otpMatches(key, identity.nonce, record.otpHash)) {
      throw new HttpError(400, "Please verify with Google again", "google_invalid");
    }
    await otps.delete(key);
  }

  /** Drops every code and challenge of an account that is being deleted. */
  async forgetCodes(email: string): Promise<void> {
    const actions = confirmActionSchema.options;
    const keys = [email, ...actions.flatMap((action) => [codeKey(email, action), challengeKey(email, action)])];
    for (const key of keys) {
      await this.deps.otps.delete(key);
      await this.deps.otps.resetAttempts(key);
    }
  }

  /**
   * Swaps a refresh token for a new access token and a NEW refresh token.
   * The old refresh token stops working. If it is ever presented again, that
   * means two parties hold it, so the whole session is ended.
   */
  async refresh(refreshToken: string): Promise<AuthResult> {
    const { sessions, users, tokens } = this.deps;
    const now = this.now();
    const oldHash = tokens.hashRefreshToken(refreshToken);

    const nextToken = tokens.newRefreshToken();
    const session = await sessions.rotate(oldHash, tokens.hashRefreshToken(nextToken), now, now + this.deps.refreshTtlMs);

    if (!session) {
      const replayed = await sessions.findByHash(oldHash);
      if (replayed?.previousHash === oldHash) {
        if (replayed.rotatedAt !== null && now - replayed.rotatedAt < REFRESH_RACE_GRACE_MS) {
          // Probably two tabs refreshing at once. The other one won; do not punish.
          throw unauthorized("This token was just replaced. Use the newest one.", "refresh_race");
        }
        await sessions.revoke(replayed.id);
        throw unauthorized("This session has ended. Please sign in again.", "refresh_reused");
      }
      throw unauthorized("Please sign in again.", "invalid_refresh_token");
    }

    const user = await users.findById(session.userId);
    if (!user) {
      await sessions.revoke(session.id);
      throw unauthorized("Please sign in again.", "invalid_refresh_token");
    }

    return this.result(user, session.id, nextToken);
  }

  /** Ends one session. Unknown tokens are ignored, so signing out never fails. */
  async logout(refreshToken: string): Promise<void> {
    const session = await this.deps.sessions.findByHash(this.deps.tokens.hashRefreshToken(refreshToken));
    if (session) await this.deps.sessions.revoke(session.id);
  }

  /** Ends every session of a user, on every device. */
  async logoutEverywhere(userId: string): Promise<void> {
    await this.deps.sessions.revokeAllForUser(userId);
  }

  private async startSession(user: User, client: ClientInfo): Promise<AuthResult> {
    const { sessions, tokens } = this.deps;
    const now = this.now();
    const refreshToken = tokens.newRefreshToken();
    const sessionId = randomUUID();
    await sessions.create({
      id: sessionId,
      userId: user.id,
      tokenHash: tokens.hashRefreshToken(refreshToken),
      previousHash: null,
      rotatedAt: null,
      expiresAt: now + this.deps.refreshTtlMs,
      createdAt: now,
      userAgent: client.userAgent?.slice(0, 300) ?? null,
    });
    return this.result(user, sessionId, refreshToken);
  }

  private async result(user: User, sessionId: string, refreshToken: string): Promise<AuthResult> {
    const { tokens } = this.deps;
    return {
      tokenType: "Bearer",
      accessToken: await tokens.signAccess({ userId: user.id, sessionId }, this.now()),
      expiresIn: tokens.accessTtlSeconds,
      refreshToken,
      user: publicUser(user),
    };
  }

  private async isLocked(email: string) {
    return (await this.deps.otps.lockedUntil(email)) > this.now();
  }

  /** The lock is on the address, whichever purpose the wrong guesses were for. */
  private async lockOut(email: string, key: string) {
    await this.deps.otps.delete(key);
    await this.deps.otps.lockUntil(email, this.now() + OTP_LOCK_MS);
  }
}
