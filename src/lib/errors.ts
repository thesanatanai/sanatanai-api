import type { ErrorRequestHandler, RequestHandler } from "express";
import type { Logger } from "pino";
import { ZodError } from "zod";

/** An error that is safe to show to the caller. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly extra: Record<string, unknown> = {},
    /** The underlying failure. Logged for 5xx errors, never sent to the caller. */
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "HttpError";
  }
}

export const badRequest = (message: string, code = "invalid_request") =>
  new HttpError(400, message, code);
export const unauthorized = (message = "Authentication required", code = "unauthorized") =>
  new HttpError(401, message, code);
export const notFound = (message = "Not found") => new HttpError(404, message, "not_found");
export const tooManyRequests = (message: string, extra: Record<string, unknown> = {}) =>
  new HttpError(429, message, "rate_limited", extra);
export const upstream = (message = "The AI service is unavailable right now") =>
  new HttpError(502, message, "upstream_error");

export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json({ error: "Not found", code: "not_found" });
};

/** Errors thrown by body-parser and friends carry a status and a type. */
function isClientHttpError(
  err: unknown,
): err is { status: number; type?: string; expose?: boolean; message: string } {
  if (typeof err !== "object" || err === null) return false;
  const { status, expose } = err as { status?: unknown; expose?: unknown };
  return typeof status === "number" && status >= 400 && status < 500 && expose === true;
}

export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err, req, res, _next) => {
    if (res.headersSent) {
      // A stream is already running; JSON can no longer be sent.
      logger.error({ err }, "error after the response started");
      res.end();
      return;
    }

    if (err instanceof ZodError) {
      res.status(400).json({
        error: "Invalid request",
        code: "invalid_request",
        issues: err.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      });
      return;
    }

    if (err instanceof HttpError) {
      if (err.status >= 500) logger.error({ err, url: req.originalUrl }, err.message);
      if (err.status === 401) res.set("WWW-Authenticate", 'Bearer realm="sanatanai"');
      res.status(err.status).json({ error: err.message, code: err.code, ...err.extra });
      return;
    }

    if (isClientHttpError(err)) {
      const message =
        err.type === "entity.too.large"
          ? "Request body is too large"
          : err.type === "entity.parse.failed"
            ? "Request body is not valid JSON"
            : err.message;
      res.status(err.status).json({ error: message, code: "invalid_request" });
      return;
    }

    logger.error({ err, url: req.originalUrl }, "unhandled error");
    res.status(500).json({ error: "Something went wrong on our side", code: "internal" });
  };
}
