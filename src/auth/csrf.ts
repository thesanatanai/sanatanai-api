import type { RequestHandler } from "express";
import { HttpError } from "../lib/errors.js";
import { hasSessionCookie } from "./cookies.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Cookies are sent by the browser on its own, so a request that changes
 * something must come from a page we trust. Browsers always say which page in
 * the Origin header of such a request. A request with our cookies and a
 * different Origin is refused. A request without an Origin is not from a
 * browser page (curl, a phone app), and cannot be forged by one.
 *
 * `SameSite` already stops most cross-site cookies; this is the second wall,
 * for sibling sites on the same parent domain.
 */
export function originGuard(allowedOrigins: readonly string[]): RequestHandler {
  const allowed = new Set(allowedOrigins);
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    const origin = req.get("origin");
    if (!origin || allowed.has("*") || allowed.has(origin)) return next();
    if (hasSessionCookie(req)) {
      throw new HttpError(403, "This origin may not use this session.", "bad_origin");
    }
    next();
  };
}
