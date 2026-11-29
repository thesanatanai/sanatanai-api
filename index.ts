// Vercel entry point. Vercel checks root-level index.ts before src/, and needs a
// default-exported request handler. Local and Docker runs use src/server.ts.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Express } from "express";
import { bootstrap } from "./src/bootstrap.js";

let appPromise: Promise<Express> | undefined;

function getApp(): Promise<Express> {
  // Connect once per function instance; forget a failed attempt so the next request retries.
  appPromise ??= bootstrap().then(
    (runtime) => runtime.app,
    (err: unknown) => {
      appPromise = undefined;
      throw err;
    },
  );
  return appPromise;
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let app: Express;
  try {
    app = await getApp();
  } catch (err) {
    console.error("sanatanai-api failed to start", err);
    res.statusCode = 500;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "server_unavailable" }));
    return;
  }
  app(req, res);
}
