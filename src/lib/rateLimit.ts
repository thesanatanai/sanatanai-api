import type { Request, RequestHandler } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";

interface LimiterOptions {
  /** Requests allowed per window. 0 turns the limiter off. */
  limit: number;
  windowMs: number;
  /** Defaults to the client IP. */
  key?: (req: Request) => string | undefined;
}

/**
 * Counts live in this process's memory, which is right for one server. Behind
 * several instances, give express-rate-limit a shared store (for example Redis).
 */
export function limiter({ limit, windowMs, key }: LimiterOptions): RequestHandler {
  if (limit <= 0) return (_req, _res, next) => next();
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (req) => key?.(req) ?? ipKeyGenerator(req.ip ?? ""),
    handler: (_req, res) => {
      res
        .status(429)
        .json({ error: "Too many requests. Please slow down.", code: "rate_limited" });
    },
  });
}
