import { Type } from "@google/genai";
import type { FunctionCall, FunctionDeclaration, Part } from "@google/genai";
import { tavily } from "@tavily/core";
import type { Logger } from "pino";
import { z } from "zod";
import { MEMORY_MAX_CHARS, MEMORY_MAX_COUNT } from "../lib/schemas.js";
import type { UserStore } from "../stores/types.js";

// Every result is re-read (and re-thought) by the model on the next step, so
// fewer and shorter results mean a faster answer, not just a cheaper one.
const TAVILY = { depth: "basic", maxResults: 5, maxChars: 12_000, snippetChars: 1_200 } as const;

// Every tool returns a plain object (Gemini needs an object as the response)
// and never throws: failures come back as { error } so the model can recover.

/** The model's way to reach the web. Replaced by a fake in tests. */
export interface WebTools {
  search(query: string): Promise<unknown>;
  fetchPage(url: string): Promise<unknown>;
}

export function createTavilyTools(apiKey: string, logger: Logger): WebTools {
  const client = tavily({ apiKey });
  return {
    async search(query) {
      try {
        const res = await client.search(query, {
          includeAnswer: "basic",
          searchDepth: TAVILY.depth,
          maxResults: TAVILY.maxResults,
        });
        // Only what the model needs: no images, request ids, timings, scores.
        return {
          answer: res.answer,
          results: res.results.map(({ title, url, content, publishedDate }) => ({
            title,
            url,
            content: content.slice(0, TAVILY.snippetChars),
            publishedDate,
          })),
        };
      } catch (err) {
        logger.error({ err }, "web_search failed");
        return {
          error:
            "Unable to search right now. Answer from your own knowledge and say that you could not search.",
        };
      }
    },

    async fetchPage(url) {
      try {
        const res = await client.extract([url]);
        return {
          results: res.results.map(({ url, title, rawContent }) => {
            const text = rawContent ?? "";
            return {
              url,
              title,
              content: text.slice(0, TAVILY.maxChars),
              truncated: text.length > TAVILY.maxChars,
            };
          }),
          failed: res.failedResults,
        };
      } catch (err) {
        logger.error({ err }, "web_fetch failed");
        return { error: "Unable to open that page right now. Answer from your own knowledge." };
      }
    },
  };
}

const declarations: FunctionDeclaration[] = [
  {
    name: "web_search",
    description: "Search the web (via Tavily) and get a summary plus sources.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: "The term or question to search for on the web." },
      },
      required: ["query"],
    },
  },
  {
    name: "web_fetch",
    description: "Fetch the readable contents of one specific http(s) URL.",
    parameters: {
      type: Type.OBJECT,
      properties: { url: { type: Type.STRING, description: "The full URL to open." } },
      required: ["url"],
    },
  },
  {
    name: "set_memory",
    description: "Save one short fact about the user that will be useful in future chats.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        memory: {
          type: Type.STRING,
          description: `The fact to remember (max ${MEMORY_MAX_CHARS} characters).`,
        },
      },
      required: ["memory"],
    },
  },
  {
    name: "delete_memory",
    description: "Delete a memory that is wrong, outdated or not useful.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        index: { type: Type.INTEGER, description: "Index of the memory to delete (starts from 0)." },
      },
      required: ["index"],
    },
  },
];

export interface ServerTools {
  declarations: FunctionDeclaration[];
  /**
   * Runs every function call the model made in ONE step and returns the
   * matching `functionResponse` parts, in the same order as the calls.
   * - Unknown tools and bad arguments come back as { error } instead of crashing.
   * - Web tools run in parallel.
   * - Memory tools touch the same document, so they run one by one: deletes
   *   first, highest index first, so an earlier delete never shifts the index
   *   of a later one.
   */
  run(calls: FunctionCall[], userId: string): Promise<Part[]>;
}

export function createServerTools(deps: { web: WebTools; users: UserStore; logger: Logger }): ServerTools {
  const { web, users, logger } = deps;

  async function setMemory(memory: string, userId: string) {
    const result = await users.addMemory(userId, memory, MEMORY_MAX_COUNT);
    if (result === "full" || result === "missing") {
      return {
        error: `Memory is full (limit ${MEMORY_MAX_COUNT}) or the user was not found. Delete a less useful memory first with delete_memory.`,
      };
    }
    return { success: true, alreadyKnown: result === "exists" };
  }

  async function deleteMemory(index: number, userId: string) {
    const user = await users.findById(userId);
    if (!user) return { error: "User not found" };
    const deleted = user.memories[index];
    if (deleted === undefined) {
      return {
        error: `No memory at index ${index}. There are ${user.memories.length} memories (indexes start at 0).`,
      };
    }
    await users.removeMemory(userId, deleted);
    return { success: true, deleted };
  }

  // Arguments are validated with Zod before anything runs.
  const defineTool =
    <S extends z.ZodType>(schema: S, run: (args: z.infer<S>, userId: string) => Promise<unknown>) =>
    async (rawArgs: unknown, userId: string): Promise<unknown> => {
      const parsed = schema.safeParse(rawArgs);
      if (!parsed.success) return { error: `Invalid arguments. ${z.prettifyError(parsed.error)}` };
      return run(parsed.data, userId);
    };

  const registry = {
    web_search: defineTool(z.object({ query: z.string().trim().min(1).max(400) }), ({ query }) =>
      web.search(query),
    ),
    web_fetch: defineTool(z.object({ url: z.url({ protocol: /^https?$/ }) }), ({ url }) =>
      web.fetchPage(url),
    ),
    set_memory: defineTool(
      z.object({ memory: z.string().trim().min(1).max(MEMORY_MAX_CHARS) }),
      ({ memory }, userId) => setMemory(memory, userId),
    ),
    delete_memory: defineTool(z.object({ index: z.number().int().min(0) }), ({ index }, userId) =>
      deleteMemory(index, userId),
    ),
  };
  const isServerTool = (name?: string): name is keyof typeof registry =>
    !!name && Object.hasOwn(registry, name);

  const toResponse = (result: unknown): Record<string, unknown> =>
    result && typeof result === "object" && !Array.isArray(result) && "error" in result
      ? (result as Record<string, unknown>)
      : { output: result ?? null };

  return {
    declarations,

    async run(calls, userId) {
      const results: unknown[] = new Array(calls.length);

      const exec = async (i: number) => {
        const { name, args } = calls[i]!;
        try {
          results[i] = isServerTool(name)
            ? await registry[name](args, userId)
            : { error: `Unknown tool "${name}". Available tools: ${Object.keys(registry).join(", ")}.` };
        } catch (err) {
          logger.error({ err, tool: name }, "tool failed");
          results[i] = { error: "The tool failed. Continue without it." };
        }
      };

      const all = calls.map((_, i) => i);
      const isDelete = (i: number) => calls[i]!.name === "delete_memory";
      const isMemory = (i: number) => isDelete(i) || calls[i]!.name === "set_memory";
      const deleteIndex = (i: number) => Number(calls[i]!.args?.["index"]) || 0;

      const webCalls = all.filter((i) => !isMemory(i));
      const memoryCalls = all.filter(isMemory).sort((a, b) => {
        if (isDelete(a) !== isDelete(b)) return isDelete(a) ? -1 : 1;
        return isDelete(a) ? deleteIndex(b) - deleteIndex(a) : a - b;
      });

      await Promise.all([
        Promise.all(webCalls.map(exec)),
        (async () => {
          for (const i of memoryCalls) await exec(i);
        })(),
      ]);

      return calls.map((call, i) => ({
        functionResponse: { id: call.id, name: call.name, response: toResponse(results[i]) },
      }));
    },
  };
}
