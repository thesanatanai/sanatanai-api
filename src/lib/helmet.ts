import type { IncomingMessage, ServerResponse } from "node:http";
import helmetExport from "helmet";
import type { HelmetOptions } from "helmet";

type HelmetFactory = (
  options?: Readonly<HelmetOptions>,
) => (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void;

// Vercel's Node builder type-checks with a module resolver that ignores the
// import/require mode, so it picks helmet's CJS typings (index.d.cts) for this
// ESM file and types the default import as the whole module object. At runtime
// Node loads index.mjs and the default import is the factory itself; the
// `.default` fallback only exists to satisfy that alternate view of the types.
const resolved: unknown = helmetExport;

export const helmet = (
  typeof resolved === "function" ? resolved : (resolved as { default: HelmetFactory }).default
) as HelmetFactory;
