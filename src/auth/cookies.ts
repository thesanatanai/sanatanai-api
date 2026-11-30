import { parseCookie, stringifySetCookie } from "cookie";
import type { Request, Response } from "express";

/** Cookie names. The site and the API must agree on them. */
export const ACCESS_COOKIE = "access_token";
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
  return readCookie(req, ACCESS_COOKIE) !== undefined || readCookie(req, REFRESH_COOKIE) !== undefined;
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

/**
 * Puts both tokens in cookies. The access cookie lives as long as the access
 * token; the refresh cookie as long as the session, and every refresh slides it.
 */
export function setSessionCookies(
  res: Response,
  settings: CookieSettings,
  tokens: { accessToken: string; accessMaxAgeSeconds: number; refreshToken: string; refreshMaxAgeSeconds: number },
) {
  res.append("Set-Cookie", stringifySetCookie({ name: ACCESS_COOKIE, value: tokens.accessToken, ...base(settings), maxAge: tokens.accessMaxAgeSeconds }));
  res.append("Set-Cookie", stringifySetCookie({ name: REFRESH_COOKIE, value: tokens.refreshToken, ...base(settings), maxAge: tokens.refreshMaxAgeSeconds }));
}

/** Removes both cookies from the browser. */
export function clearSessionCookies(res: Response, settings: CookieSettings) {
  for (const name of [ACCESS_COOKIE, REFRESH_COOKIE]) {
    res.append("Set-Cookie", stringifySetCookie({ name, value: "", ...base(settings), maxAge: 0, expires: new Date(0) }));
  }
}
