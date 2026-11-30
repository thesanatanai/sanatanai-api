import { parseCookie, stringifySetCookie } from "cookie";
import type { Request, Response } from "express";

/**
 * The only cookie is the refresh token. The access token is never put in a cookie: the page
 * keeps it in memory and sends it as `Authorization: Bearer`, so no other site can make the
 * browser send it, and no script can read the refresh token.
 */
export const REFRESH_COOKIE = "refresh_token";

export interface CookieSettings {
  /**
   * Shared parent domain, such as `example.com`, so the site (`example.com`)
   * and the API (`api.example.com`) both receive the cookies. Empty: only the
   * host that set them (and, on localhost, every port of it).
   */
  domain?: string | undefined;
  secure: boolean;
  sameSite: "lax" | "strict" | "none";
}

/** A cookie's value from the request, if it sent one. */
export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  const value = parseCookie(header)[name];
  return value ? value : undefined;
}

export function hasSessionCookie(req: Request) {
  return readCookie(req, REFRESH_COOKIE) !== undefined;
}

const base = (settings: CookieSettings) =>
  ({
    // The browser's scripts never see these. The server and proxy read them from the request.
    httpOnly: true,
    secure: settings.secure,
    sameSite: settings.sameSite,
    path: "/",
    ...(settings.domain ? { domain: settings.domain } : {}),
  }) as const;

/** Puts the refresh token in its cookie. It lives as long as the session, and every refresh slides it. */
export function setSessionCookies(
  res: Response,
  settings: CookieSettings,
  tokens: { refreshToken: string; refreshMaxAgeSeconds: number },
) {
  res.append("Set-Cookie", stringifySetCookie({ name: REFRESH_COOKIE, value: tokens.refreshToken, ...base(settings), maxAge: tokens.refreshMaxAgeSeconds }));
}

/** Removes the refresh cookie from the browser. */
export function clearSessionCookies(res: Response, settings: CookieSettings) {
  res.append("Set-Cookie", stringifySetCookie({ name: REFRESH_COOKIE, value: "", ...base(settings), maxAge: 0, expires: new Date(0) }));
}
