import type { RequestHandler } from "express";
import { unauthorized } from "../lib/errors.js";
import { ACCESS_COOKIE, readCookie } from "./cookies.js";
import type { UserStore } from "../stores/types.js";
import type { TokenKit } from "./tokens.js";

/**
 * Requires the access token, from `Authorization: Bearer <token>` (apps and
 * scripts) or else from the `access_token` cookie (browsers). A bad bearer
 * header is never rescued by a cookie. On success, `req.auth` holds
 * the user. Every failure is the same 401, so the response does not reveal
 * whether a token was expired, forged or belonged to a deleted user. The
 * client's answer to any of them is to refresh once and retry.
 */
export function requireAuth(tokens: TokenKit, users: UserStore): RequestHandler {
  return async (req, _res, next) => {
    const header = req.get("authorization");
    const bearer = header === undefined ? undefined : /^Bearer\s+(\S+)$/i.exec(header)?.[1];
    if (header !== undefined && bearer === undefined) throw unauthorized("Authentication required");
    const token = bearer ?? readCookie(req, ACCESS_COOKIE);
    if (!token) throw unauthorized("Authentication required");

    const claims = await tokens.verifyAccess(token);
    if (!claims) throw unauthorized("Invalid or expired token", "invalid_token");

    const user = await users.findById(claims.userId);
    if (!user) throw unauthorized("Invalid or expired token", "invalid_token");

    req.auth = { userId: user.id, sessionId: claims.sessionId, user };
    next();
  };
}

/** The signed-in user. Only call this behind requireAuth. */
export function currentUser(req: Express.Request) {
  if (!req.auth) throw unauthorized("Authentication required");
  return req.auth.user;
}
