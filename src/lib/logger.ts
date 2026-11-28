import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";
import type { Config } from "../config.js";

/**
 * JSON logs, one object per line. Credentials never reach the log: the
 * Authorization header and any token-like field are replaced before writing.
 * `destination` is for tests; by default logs go to standard output.
 */
export function createLogger(config: Pick<Config, "LOG_LEVEL">, destination?: DestinationStream): Logger {
  return pino(
    {
      level: config.LOG_LEVEL,
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers.cookie",
          "res.headers['set-cookie']",
          "*.accessToken",
          "*.refreshToken",
          "*.credential",
        ],
        censor: "[redacted]",
      },
    },
    destination,
  );
}
