import type { Config } from "../config.js";
import { createMemoryStores } from "./memory.js";
import { createMongoStores } from "./mongo.js";
import type { Stores } from "./types.js";

export async function createStores(config: Config): Promise<Stores> {
  if (config.STORE === "memory") return createMemoryStores();
  return createMongoStores(config.MONGO_URI!);
}

export type { Stores } from "./types.js";
