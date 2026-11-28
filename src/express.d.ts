import type { User } from "./types.js";

declare global {
  namespace Express {
    interface Request {
      /** Set by requireAuth on every route behind it. */
      auth?: { userId: string; sessionId: string; user: User };
    }
  }
}

export {};
