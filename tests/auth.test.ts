import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_OTP_TRIES, OTP_LIFETIME_MS, OTP_LOCK_MS, OTP_RESEND_MS, REFRESH_RACE_GRACE_MS } from "../src/auth/service.js";
import { createTokenKit } from "../src/auth/tokens.js";
import { SECRET, confirmationCode, createHarness, signIn } from "./helpers/harness.js";
import type { Harness } from "./helpers/harness.js";

afterEach(() => vi.useRealTimers());

const EMAIL = "ada@example.com";
const verify = (h: Harness, otp: string, email = EMAIL, extra: object = {}) =>
  request(h.app).post("/v1/auth/otp/verify").set("X-Auth-Mode", "bearer").send({ email, otp, ...extra });
const wrongCode = (real: string) => (real === "111111" ? "222222" : "111111");

describe("email code sign-in", () => {
  it("sends a code, and the code signs the user in", async () => {
    const h = createHarness();
    const res = await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL }).expect(200);
    expect(res.body).toEqual({ message: "Done", newIn: 120 });
    expect(h.mail.sent).toHaveLength(1);
    expect(h.mail.sent[0]!.otp).toMatch(/^\d{6}$/);

    const signedIn = await verify(h, h.mail.lastOtp(EMAIL)!).expect(200);
    expect(signedIn.body).toMatchObject({
      tokenType: "Bearer",
      expiresIn: 900,
      user: { email: EMAIL, name: "Guest", preferredLocale: "hi", memories: [] },
    });
    expect(signedIn.body.accessToken).toEqual(expect.any(String));
    expect(signedIn.body.refreshToken).toEqual(expect.any(String));
  });

  it("uses the locale from the first sign-in for a new user", async () => {
    const h = createHarness();
    await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL });
    const res = await verify(h, h.mail.lastOtp(EMAIL)!, EMAIL, { locale: "en" }).expect(200);
    expect(res.body.user.preferredLocale).toBe("en");
  });

  it("signs the same person in again to the same account", async () => {
    const h = createHarness();
    const first = await signIn(h);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + OTP_RESEND_MS + 1000 });
    const second = await signIn(h);
    expect(second.userId).toBe(first.userId);
  });

  it("treats email addresses case-insensitively", async () => {
    const h = createHarness();
    await request(h.app).post("/v1/auth/otp/request").send({ email: "  Ada@Example.COM " }).expect(200);
    expect(h.mail.sent[0]!.to).toBe("ada@example.com");
  });

  it("never stores the code itself", async () => {
    const h = createHarness();
    await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL });
    const stored = await h.stores.otps.get(EMAIL);
    expect(stored?.otpHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored?.otpHash).not.toContain(h.mail.lastOtp(EMAIL)!);
  });

  it("rejects an invalid email", async () => {
    const h = createHarness();
    const res = await request(h.app).post("/v1/auth/otp/request").send({ email: "nope" }).expect(400);
    expect(res.body.code).toBe("invalid_request");
    expect(h.mail.sent).toHaveLength(0);
  });

  it("asks the caller to wait before sending a second code", async () => {
    const h = createHarness();
    await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL }).expect(200);
    const res = await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL }).expect(429);
    expect(res.body.newIn).toBeGreaterThan(0);
    expect(res.body.newIn).toBeLessThanOrEqual(120);
    expect(h.mail.sent).toHaveLength(1);
  });

  it("allows a new code after two minutes, and the old one stops working", async () => {
    const h = createHarness();
    await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL });
    const oldCode = h.mail.lastOtp(EMAIL)!;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + OTP_RESEND_MS + 1000 });
    await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL }).expect(200);
    const newCode = h.mail.lastOtp(EMAIL)!;
    if (newCode !== oldCode) await verify(h, oldCode).expect(400);
    await verify(h, newCode).expect(200);
  });

  it("returns an error, and stores nothing, when the email cannot be sent", async () => {
    const h = createHarness();
    h.mail.failNextSend();
    const res = await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL }).expect(502);
    expect(res.body.code).toBe("mail_failed");
    expect(JSON.stringify(res.body)).not.toContain("provider");
    expect(await h.stores.otps.get(EMAIL)).toBeNull();
    // The person can try again straight away.
    await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL }).expect(200);
  });

  it("rejects a wrong code without saying how close it was", async () => {
    const h = createHarness();
    await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL });
    const res = await verify(h, wrongCode(h.mail.lastOtp(EMAIL)!)).expect(400);
    expect(res.body).toMatchObject({ error: "OTP Invalid", code: "otp_invalid" });
  });

  it("answers 401 when no code was requested", async () => {
    const h = createHarness();
    const res = await verify(h, "123456").expect(401);
    expect(res.body.code).toBe("otp_expired");
  });

  it("answers 401 once the code is older than ten minutes", async () => {
    const h = createHarness();
    await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL });
    const otp = h.mail.lastOtp(EMAIL)!;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + OTP_LIFETIME_MS + 1000 });
    const res = await verify(h, otp).expect(401);
    expect(res.body.code).toBe("otp_expired");
    expect(await h.stores.otps.get(EMAIL)).toBeNull();
  });

  it("burns the code after a code is used once", async () => {
    const h = createHarness();
    await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL });
    const otp = h.mail.lastOtp(EMAIL)!;
    await verify(h, otp).expect(200);
    await verify(h, otp).expect(401);
  });

  it("rejects codes that are not six digits before looking anything up", async () => {
    const h = createHarness();
    for (const otp of ["12345", "1234567", "12345a", "", " "]) {
      await verify(h, otp).expect(400);
    }
  });

  describe("guessing", () => {
    it(`locks the email after ${MAX_OTP_TRIES} wrong guesses, even if the next guess is right`, async () => {
      const h = createHarness();
      await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL });
      const real = h.mail.lastOtp(EMAIL)!;
      const bad = wrongCode(real);

      for (let i = 1; i < MAX_OTP_TRIES; i++) await verify(h, bad).expect(400);
      const last = await verify(h, bad).expect(429);
      expect(last.body.code).toBe("rate_limited");

      await verify(h, real).expect(429);
      // A locked email cannot ask for a new code to start over.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + OTP_RESEND_MS + 1000 });
      await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL }).expect(429);
    });

    it("lets the person back in once the lock has passed", async () => {
      const h = createHarness();
      await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL });
      const bad = wrongCode(h.mail.lastOtp(EMAIL)!);
      for (let i = 0; i < MAX_OTP_TRIES; i++) await verify(h, bad);

      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + OTP_LOCK_MS + 1000 });
      await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL }).expect(200);
      await verify(h, h.mail.lastOtp(EMAIL)!).expect(200);
    });

    it("counts parallel guesses, so they cannot beat the limit", async () => {
      const h = createHarness();
      await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL });
      const real = h.mail.lastOtp(EMAIL)!;
      const bad = wrongCode(real);

      // Fifty guesses at once, with the right code hidden among them.
      const responses = await Promise.all(
        Array.from({ length: 50 }, (_, i) => verify(h, i === 25 ? real : bad)),
      );
      const wins = responses.filter((r) => r.status === 200).length;
      const guessesThatReachedTheComparison = responses.filter((r) => r.status === 400 || r.status === 200).length;
      // At most MAX_OTP_TRIES guesses were ever compared, and the rest were refused.
      expect(guessesThatReachedTheComparison).toBeLessThanOrEqual(MAX_OTP_TRIES);
      expect(wins).toBeLessThanOrEqual(1);
      expect(responses.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(50 - MAX_OTP_TRIES);
    });

    it("gives a fresh code a fresh set of guesses", async () => {
      const h = createHarness();
      await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL });
      const bad = wrongCode(h.mail.lastOtp(EMAIL)!);
      for (let i = 0; i < MAX_OTP_TRIES - 1; i++) await verify(h, bad).expect(400);

      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + OTP_RESEND_MS + 1000 });
      await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL }).expect(200);
      expect(await h.stores.otps.registerAttempt(EMAIL)).toBe(1);
    });

    it("keeps one email's guesses apart from another's", async () => {
      const h = createHarness();
      await request(h.app).post("/v1/auth/otp/request").send({ email: EMAIL });
      await request(h.app).post("/v1/auth/otp/request").send({ email: "grace@example.com" });
      const bad = wrongCode(h.mail.lastOtp(EMAIL)!);
      for (let i = 0; i < MAX_OTP_TRIES; i++) await verify(h, bad);
      await verify(h, h.mail.lastOtp("grace@example.com")!, "grace@example.com").expect(200);
    });
  });
});

describe("Google sign-in", () => {
  it("creates an account from the verified identity", async () => {
    const h = createHarness();
    const res = await request(h.app).post("/v1/auth/google").set("X-Auth-Mode", "bearer").send({ credential: "google-ada" }).expect(200);
    expect(res.body.user).toMatchObject({
      email: EMAIL,
      name: "Ada Lovelace",
      picture: "https://example.com/ada.png",
      preferredLocale: "hi",
    });
  });

  it("signs a returning user into the same account", async () => {
    const h = createHarness();
    const first = await request(h.app).post("/v1/auth/google").set("X-Auth-Mode", "bearer").send({ credential: "google-ada" });
    const second = await request(h.app).post("/v1/auth/google").set("X-Auth-Mode", "bearer").send({ credential: "google-ada", locale: "en" });
    expect(second.body.user.id).toBe(first.body.user.id);
    expect(second.body.user.preferredLocale).toBe("hi"); // an existing user keeps their setting
  });

  it("joins an email-code account and a Google account for the same address", async () => {
    const h = createHarness();
    const byEmail = await signIn(h, EMAIL);
    const byGoogle = await request(h.app).post("/v1/auth/google").set("X-Auth-Mode", "bearer").send({ credential: "google-ada" });
    expect(byGoogle.body.user.id).toBe(byEmail.userId);
  });

  it("rejects a credential Google did not vouch for", async () => {
    const h = createHarness();
    const res = await request(h.app).post("/v1/auth/google").set("X-Auth-Mode", "bearer").send({ credential: "forged" }).expect(401);
    expect(res.body.code).toBe("invalid_google_token");
  });

  it("rejects a missing credential", async () => {
    const h = createHarness();
    await request(h.app).post("/v1/auth/google").set("X-Auth-Mode", "bearer").send({}).expect(400);
  });
});

describe("bearer tokens", () => {
  const protectedCall = (h: Harness, header?: string) => {
    const call = request(h.app).get("/v1/me");
    return header === undefined ? call : call.set("Authorization", header);
  };

  it("lets a valid token through", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const res = await protectedCall(h, `Bearer ${s.accessToken}`).expect(200);
    expect(res.body).toMatchObject({ id: s.userId, email: EMAIL });
  });

  it("accepts the scheme in any letter case", async () => {
    const h = createHarness();
    const s = await signIn(h);
    await protectedCall(h, `bearer ${s.accessToken}`).expect(200);
  });

  it("answers every failure with the same 401 and a WWW-Authenticate header", async () => {
    const h = createHarness();
    const s = await signIn(h);
    for (const header of [undefined, "", "Bearer", "Basic abc", `Token ${s.accessToken}`, "Bearer not-a-token"]) {
      const res = await protectedCall(h, header).expect(401);
      expect(res.headers["www-authenticate"]).toContain("Bearer");
      expect(res.body.error).toEqual(expect.any(String));
    }
  });

  it("rejects an expired token", async () => {
    const h = createHarness();
    const s = await signIn(h);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 901_000 + 5_000 });
    const res = await protectedCall(h, `Bearer ${s.accessToken}`).expect(401);
    expect(res.body.code).toBe("invalid_token");
  });

  it("rejects a token signed with the wrong secret", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const forged = await createTokenKit("another-secret-another-secret-12345", 900).signAccess({
      userId: s.userId,
      sessionId: "x",
    });
    await protectedCall(h, `Bearer ${forged}`).expect(401);
  });

  it("rejects a token for a user who no longer exists", async () => {
    const h = createHarness();
    const ghost = await createTokenKit(SECRET, 900).signAccess({ userId: "gone", sessionId: "s" });
    await protectedCall(h, `Bearer ${ghost}`).expect(401);
  });

  it("does not accept a refresh token as an access token", async () => {
    const h = createHarness();
    const s = await signIn(h);
    await protectedCall(h, `Bearer ${s.refreshToken}`).expect(401);
  });
});

describe("refresh tokens", () => {
  const refresh = (h: Harness, refreshToken: string) =>
    request(h.app).post("/v1/auth/refresh").set("X-Auth-Mode", "bearer").send({ refreshToken });

  it("trades a refresh token for new tokens, and the new access token works", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const res = await refresh(h, s.refreshToken).expect(200);
    expect(res.body.refreshToken).not.toBe(s.refreshToken);
    expect(res.body.user.id).toBe(s.userId);
    await request(h.app).get("/v1/me").set("Authorization", `Bearer ${res.body.accessToken}`).expect(200);
  });

  it("keeps the user's session going through a chain of refreshes", async () => {
    const h = createHarness();
    let token = (await signIn(h)).refreshToken;
    for (let i = 0; i < 5; i++) {
      const res = await refresh(h, token).expect(200);
      token = res.body.refreshToken;
    }
  });

  it("never stores a refresh token in readable form", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const hash = createTokenKit(SECRET, 900).hashRefreshToken(s.refreshToken);
    const stored = await h.stores.sessions.findByHash(hash);
    expect(stored?.tokenHash).toBe(hash);
    expect(JSON.stringify(stored)).not.toContain(s.refreshToken);
  });

  it("rejects a token it never issued", async () => {
    const h = createHarness();
    const res = await refresh(h, "a".repeat(43)).expect(401);
    expect(res.body.code).toBe("invalid_refresh_token");
  });

  it("rejects a malformed request", async () => {
    const h = createHarness();
    const none = await request(h.app).post("/v1/auth/refresh").set("X-Auth-Mode", "bearer").send({}).expect(401);
    expect(none.body.code).toBe("invalid_refresh_token"); // neither in the body nor in a cookie
    await request(h.app).post("/v1/auth/refresh").set("X-Auth-Mode", "bearer").send({ refreshToken: "short" }).expect(400);
  });

  it("expires after the refresh lifetime", async () => {
    const h = createHarness({ config: { REFRESH_TOKEN_TTL_DAYS: "1" } });
    const s = await signIn(h);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 3600 * 1000 });
    const res = await refresh(h, s.refreshToken).expect(401);
    expect(res.body.code).toBe("invalid_refresh_token");
  });

  it("extends the lifetime every time it is used", async () => {
    const h = createHarness({ config: { REFRESH_TOKEN_TTL_DAYS: "1" } });
    let token = (await signIn(h)).refreshToken;
    const start = Date.now();
    for (const hours of [20, 40, 60]) {
      vi.useFakeTimers({ toFake: ["Date"], now: start + hours * 3600 * 1000 });
      token = (await refresh(h, token).expect(200)).body.refreshToken;
    }
  });

  describe("replay detection", () => {
    it("ends the whole session when an old token comes back after the grace period", async () => {
      const h = createHarness();
      const s = await signIn(h);
      const rotated = await refresh(h, s.refreshToken).expect(200);

      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + REFRESH_RACE_GRACE_MS + 1000 });
      const replay = await refresh(h, s.refreshToken).expect(401);
      expect(replay.body.code).toBe("refresh_reused");

      // The thief and the real owner are both signed out.
      const afterwards = await refresh(h, rotated.body.refreshToken).expect(401);
      expect(afterwards.body.code).toBe("invalid_refresh_token");
    });

    it("does not end the session when two tabs refresh at the same moment", async () => {
      const h = createHarness();
      const s = await signIn(h);
      const [a, b] = await Promise.all([refresh(h, s.refreshToken), refresh(h, s.refreshToken)]);

      const statuses = [a.status, b.status].sort();
      expect(statuses).toEqual([200, 401]);
      const loser = a.status === 401 ? a : b;
      const winner = a.status === 200 ? a : b;
      expect(loser.body.code).toBe("refresh_race");

      // The session is still alive, using the winner's new token.
      await refresh(h, winner.body.refreshToken).expect(200);
    });
  });
});

describe("signing out", () => {
  it("ends the session, so its refresh token stops working", async () => {
    const h = createHarness();
    const s = await signIn(h);
    await request(h.app).post("/v1/auth/logout").send({ refreshToken: s.refreshToken }).expect(204);
    await request(h.app).post("/v1/auth/refresh").set("X-Auth-Mode", "bearer").send({ refreshToken: s.refreshToken }).expect(401);
  });

  it("works with the previous token of a rotated session", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const rotated = await request(h.app).post("/v1/auth/refresh").set("X-Auth-Mode", "bearer").send({ refreshToken: s.refreshToken });
    await request(h.app).post("/v1/auth/logout").send({ refreshToken: s.refreshToken }).expect(204);
    await request(h.app).post("/v1/auth/refresh").set("X-Auth-Mode", "bearer").send({ refreshToken: rotated.body.refreshToken }).expect(401);
  });

  it("does not fail for a token it does not know", async () => {
    const h = createHarness();
    await request(h.app).post("/v1/auth/logout").send({ refreshToken: "z".repeat(43) }).expect(204);
  });

  it("leaves the user's other devices signed in", async () => {
    const h = createHarness();
    const phone = await signIn(h);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + OTP_RESEND_MS + 1000 });
    const laptop = await signIn(h);
    await request(h.app).post("/v1/auth/logout").send({ refreshToken: phone.refreshToken });
    await request(h.app).post("/v1/auth/refresh").set("X-Auth-Mode", "bearer").send({ refreshToken: laptop.refreshToken }).expect(200);
  });

  it("signs out everywhere on request", async () => {
    const h = createHarness();
    const phone = await signIn(h);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + OTP_RESEND_MS + 1000 });
    const laptop = await signIn(h);
    await request(h.app).post("/v1/auth/logout-all").set(laptop.auth).expect(400);
    await request(h.app).post("/v1/auth/logout-all").set(laptop.auth).send({ otp: await confirmationCode(h, laptop.auth, "logout_all") }).expect(204);
    await request(h.app).post("/v1/auth/refresh").set("X-Auth-Mode", "bearer").send({ refreshToken: phone.refreshToken }).expect(401);
    await request(h.app).post("/v1/auth/refresh").set("X-Auth-Mode", "bearer").send({ refreshToken: laptop.refreshToken }).expect(401);
  });

  it("needs a signed-in caller to sign out everywhere", async () => {
    const h = createHarness();
    await request(h.app).post("/v1/auth/logout-all").expect(401);
  });
});

describe("rate limiting", () => {
  it("limits sign-in attempts per IP when switched on", async () => {
    const h = createHarness({ config: { RATE_LIMIT_AUTH: "3" } });
    for (let i = 0; i < 3; i++) await request(h.app).post("/v1/auth/google").set("X-Auth-Mode", "bearer").send({ credential: "forged" }).expect(401);
    const res = await request(h.app).post("/v1/auth/google").set("X-Auth-Mode", "bearer").send({ credential: "forged" }).expect(429);
    expect(res.body.code).toBe("rate_limited");
    expect(res.headers["ratelimit"] ?? res.headers["ratelimit-policy"]).toBeDefined();
  });
});

describe("confirming a destructive action", () => {
  const challenge = async (h: ReturnType<typeof createHarness>, auth: { Authorization: string }, action: string) =>
    (await request(h.app).post("/v1/auth/confirm/google").set(auth).send({ action }).expect(200)).body.nonce as string;

  it("needs a session to ask for a code or a challenge", async () => {
    const h = createHarness();
    for (const path of ["code", "google"]) {
      await request(h.app).post(`/v1/auth/confirm/${path}`).send({ action: "delete_account" }).expect(401);
    }
    expect(h.mail.sent).toHaveLength(0);
  });

  it("keeps each code to the one thing it was asked for", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const logout = await confirmationCode(h, s.auth, "logout_all");
    const remove = await confirmationCode(h, s.auth, "delete_account");
    await request(h.app).post("/v1/auth/otp/request").send({ email: "ada@example.com" }).expect(200);
    const login = h.mail.lastOtp("ada@example.com")!;
    expect(h.mail.sent.slice(-3).map((mail) => mail.purpose)).toEqual(["logout_all", "delete_account", "signin"]);

    // Skipped only when two random codes happen to be equal.
    const refused = async (otp: string, own: string, send: (otp: string) => request.Test) => {
      if (otp !== own) await send(otp).expect(400);
    };
    const toDelete = (otp: string) => request(h.app).delete("/v1/me").set(s.auth).send({ otp });
    const toLogout = (otp: string) => request(h.app).post("/v1/auth/logout-all").set(s.auth).send({ otp });
    await refused(login, remove, toDelete);
    await refused(logout, remove, toDelete);
    await refused(login, logout, toLogout);
    await refused(remove, logout, toLogout);
    if (remove !== login) {
      await request(h.app).post("/v1/auth/otp/verify").send({ email: "ada@example.com", otp: remove }).expect(400);
    }
    await toLogout(logout).expect(204);
    await toDelete(remove).expect(204);
  });

  it("accepts Google for the same account, made for that action, once", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const nonce = await challenge(h, s.auth, "logout_all");
    const send = (credential: string) =>
      request(h.app).post("/v1/auth/logout-all").set(s.auth).send({ credential });
    await send(`google-ada:${nonce}`).expect(204);
    const again = await send(`google-ada:${nonce}`).expect(400);
    expect(again.body.code).toBe("google_expired");
  });

  it.each([
    ["another Google account", (nonce: string) => `google-grace:${nonce}`, "google_mismatch"],
    ["a token from signing in", () => "google-ada", "google_invalid"],
    ["a token with a different nonce", () => "google-ada:something-else", "google_invalid"],
    ["a token Google does not accept", () => "forged", "google_invalid"],
  ])("refuses %s", async (_name, credential, code) => {
    const h = createHarness();
    const s = await signIn(h);
    const nonce = await challenge(h, s.auth, "delete_account");
    const res = await request(h.app).delete("/v1/me").set(s.auth).send({ credential: credential(nonce) }).expect(400);
    expect(res.body.code).toBe(code);
    await request(h.app).get("/v1/me").set(s.auth).expect(200);
  });

  it("refuses the challenge of the other action", async () => {
    const h = createHarness();
    const s = await signIn(h);
    const nonce = await challenge(h, s.auth, "logout_all");
    await request(h.app).delete("/v1/me").set(s.auth).send({ credential: `google-ada:${nonce}` }).expect(400);
  });
});
