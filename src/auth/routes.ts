import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import { HttpError } from "../lib/errors.js";
import { limiter } from "../lib/rateLimit.js";
import { confirmActionSchema, confirmBody, emailSchema, localeSchema, otpSchema } from "../lib/schemas.js";
import { REFRESH_COOKIE, clearSessionCookies, readCookie, setSessionCookies } from "./cookies.js";
import type { CookieSettings } from "./cookies.js";
import { currentUser, requireAuth } from "./middleware.js";
import type { AuthResult, AuthService } from "./service.js";
import type { TokenKit } from "./tokens.js";
import type { UserStore } from "../stores/types.js";

const googleBody = z.object({
  credential: z.string().min(1).max(4096),
  locale: localeSchema.optional(),
});
const otpRequestBody = z.object({ email: emailSchema });
const confirmRequestBody = z.object({ action: confirmActionSchema });
const otpVerifyBody = z.object({
  email: emailSchema,
  otp: otpSchema,
  locale: localeSchema.optional(),
});
/** The refresh token may come in the body (apps) or in its cookie (browsers). */
const refreshBody = z.object({ refreshToken: z.string().min(16).max(256).optional() });

interface AuthRoutesDeps {
  auth: AuthService;
  tokens: TokenKit;
  users: UserStore;
  cookies: CookieSettings;
  refreshTtlSeconds: number;
  /** Requests per IP per 15 minutes. 0 turns the limit off. */
  rateLimit: number;
}

/**
 * Apps and scripts send `X-Auth-Mode: bearer` and get the tokens in the JSON
 * body. Everything else is a browser: the tokens go into cookies and never
 * into a body that page scripts could read.
 */
const wantsBearer = (req: Request) => req.get("x-auth-mode")?.toLowerCase() === "bearer";

/** Mounted at /v1/auth. */
export function authRoutes({ auth, tokens, users, cookies, refreshTtlSeconds, rateLimit }: AuthRoutesDeps) {
  const router = Router();
  router.use(limiter({ limit: rateLimit, windowMs: 15 * 60 * 1000 }));

  function sendSession(req: Request, res: Response, result: AuthResult) {
    if (wantsBearer(req)) {
      res.json(result);
      return;
    }
    setSessionCookies(res, cookies, {
      refreshToken: result.refreshToken,
      refreshMaxAgeSeconds: refreshTtlSeconds,
    });
    // The page keeps the access token in memory and never in a cookie. The refresh token is
    // only ever in its cookie, which scripts cannot read.
    res.json({ accessToken: result.accessToken, expiresIn: result.expiresIn, user: result.user });
  }

  router.post("/google", async (req, res) => {
    const { credential, locale } = googleBody.parse(req.body);
    sendSession(req, res, await auth.loginWithGoogle(credential, locale, { userAgent: req.get("user-agent") }));
  });

  router.post("/otp/request", async (req, res) => {
    const { email } = otpRequestBody.parse(req.body);
    res.json({ message: "Done", ...(await auth.requestOtp(email)) });
  });

  router.post("/otp/verify", async (req, res) => {
    const { email, otp, locale } = otpVerifyBody.parse(req.body);
    sendSession(req, res, await auth.verifyOtp(email, otp, locale, { userAgent: req.get("user-agent") }));
  });

  router.post("/refresh", async (req, res) => {
    const { refreshToken: fromBody } = refreshBody.parse(req.body ?? {});
    const refreshToken = fromBody ?? readCookie(req, REFRESH_COOKIE);
    try {
      if (!refreshToken) throw new HttpError(401, "Please sign in again.", "invalid_refresh_token");
      sendSession(req, res, await auth.refresh(refreshToken));
    } catch (error) {
      // A session that is over must not leave its cookies behind: the site's proxy
      // would still think the visitor is signed in. A lost race is not the end:
      // the other request has just set newer cookies, which must stay.
      if (error instanceof HttpError && error.status === 401 && error.code !== "refresh_race" && !wantsBearer(req)) {
        clearSessionCookies(res, cookies);
      }
      throw error;
    }
  });

  router.post("/logout", async (req, res) => {
    const { refreshToken: fromBody } = refreshBody.parse(req.body ?? {});
    const refreshToken = fromBody ?? readCookie(req, REFRESH_COOKIE);
    if (refreshToken) await auth.logout(refreshToken);
    clearSessionCookies(res, cookies);
    res.status(204).end();
  });

  // Both go to the signed-in account only, so nobody else can make it receive these.
  router.post("/confirm/code", requireAuth(tokens, users), async (req, res) => {
    const { action } = confirmRequestBody.parse(req.body ?? {});
    res.json({ message: "Done", ...(await auth.requestOtp(currentUser(req).email, action)) });
  });

  router.post("/confirm/google", requireAuth(tokens, users), async (req, res) => {
    const { action } = confirmRequestBody.parse(req.body ?? {});
    res.json(await auth.googleChallenge(currentUser(req).email, action));
  });

  router.post("/logout-all", requireAuth(tokens, users), async (req, res) => {
    const { id, email } = currentUser(req);
    await auth.confirm(email, "logout_all", confirmBody.parse(req.body ?? {}));
    await auth.logoutEverywhere(id);
    clearSessionCookies(res, cookies);
    res.status(204).end();
  });

  return router;
}
