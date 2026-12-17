import type { Content, Part, ThinkingLevel } from "@google/genai";
import type { Logger } from "pino";
import type { GeminiClient } from "./gemini.js";
import { mergeParts } from "./history.js";
import type { ServerTools } from "./tools.js";

/** What the client receives, one JSON object per Server-Sent Event. */
export type StreamEvent =
  | { type: "text"; text: string }
  | { type: "done" }
  | { type: "error"; code: "generation_failed" | "no_answer"; message: string };

export interface RunChatParams {
  gemini: GeminiClient;
  tools: ServerTools;
  userId: string;
  model: string;
  systemPrompt: string;
  /** The saved history plus the new user message, already cleaned. */
  history: Content[];
  thinkingLevel?: ThinkingLevel | undefined;
  /** Hard cap on chained tool calls per user turn. */
  maxToolSteps: number;
  /** Aborts when the client disconnects. */
  signal: AbortSignal;
  emit(event: StreamEvent): void;
  /** Saves the history, plus ONE model message when there is visible text. */
  save(contents: Content[]): Promise<void>;
  logger: Logger;
}

export const TOOL_LIMIT_NOTICE = "\n\nSorry! Tool Call limit reached";

/**
 * Streams one answer. Without the step cap, a model that keeps asking for tools
 * would hold the connection open and burn Gemini and Tavily quota on a single
 * message.
 *
 * Two lists on purpose:
 *  - `saved`: what goes to the database (history, then ONE model message with
 *    the text the user saw).
 *  - `working`: what goes to Gemini. It also gets this turn's tool calls and
 *    tool results, which are never saved.
 */
export async function runChat(params: RunChatParams): Promise<void> {
  const { gemini, tools, userId, signal, emit, logger } = params;
  const saved = [...params.history];
  const working = [...params.history];
  let visible = "";

  // Where the time goes, logged once per answer. Thoughts are not streamed, so
  // `firstTextMs` is the wait the user feels: model thinking plus every tool round.
  const startedAt = performance.now();
  const ms = () => Math.round(performance.now() - startedAt);
  let firstTextMs: number | undefined;
  let toolMs = 0;
  let steps = 0;
  // Token counts from Gemini, summed over steps. A large `thoughts` means the wait
  // was thinking; a small one with a long wait means Gemini itself was slow to start.
  const usage = { prompt: 0, cached: 0, thoughts: 0, output: 0 };
  let firstChunkMs: number | undefined;
  const report = (outcome: string) =>
    logger.info(
      {
        outcome,
        steps,
        firstChunkMs,
        firstTextMs,
        toolMs,
        totalMs: ms(),
        model: params.model,
        thinking: params.thinkingLevel,
        usage,
      },
      "chat timing",
    );

  const finish = () =>
    params.save(visible ? [...saved, { role: "model", parts: [{ text: visible }] }] : saved);

  try {
    for (let step = 0; ; step++) {
      steps = step + 1;
      const stream = await gemini.models.generateContentStream({
        model: params.model,
        contents: working,
        config: {
          systemInstruction: params.systemPrompt,
          tools: [{ functionDeclarations: tools.declarations }],
          ...(params.thinkingLevel ? { thinkingConfig: { thinkingLevel: params.thinkingLevel } } : {}),
          abortSignal: signal,
        },
      });

      // Exactly what the model returned in this step, in order. Gemini 3 needs
      // its functionCall parts (with thoughtSignature) replayed.
      const modelParts: Part[] = [];
      let stepUsage = { prompt: 0, cached: 0, thoughts: 0, output: 0 };
      for await (const chunk of stream) {
        firstChunkMs ??= ms();
        const u = chunk.usageMetadata;
        if (u) {
          // Each chunk repeats running totals, so keep this step's latest values.
          stepUsage = {
            prompt: u.promptTokenCount ?? 0,
            cached: u.cachedContentTokenCount ?? 0,
            thoughts: u.thoughtsTokenCount ?? 0,
            output: u.candidatesTokenCount ?? 0,
          };
        }
        const parts = chunk.candidates?.[0]?.content?.parts ?? [];
        modelParts.push(...parts);
        // The client only gets the answer text: no tool calls, no thoughts.
        for (const part of parts) {
          if (part.text && !part.thought && !part.functionCall) {
            firstTextMs ??= ms();
            visible += part.text;
            emit({ type: "text", text: part.text });
          }
        }
      }

      usage.prompt += stepUsage.prompt;
      usage.cached += stepUsage.cached;
      usage.thoughts += stepUsage.thoughts;
      usage.output += stepUsage.output;

      const calls = modelParts.flatMap((part) => (part.functionCall ? [part.functionCall] : []));
      if (!calls.length) break; // the final answer

      if (step >= params.maxToolSteps) {
        visible += TOOL_LIMIT_NOTICE;
        emit({ type: "text", text: TOOL_LIMIT_NOTICE });
        break;
      }

      // Give Gemini its own turn (with the functionCall parts), then the answers.
      const toolStart = performance.now();
      const responses = await tools.run(calls, userId);
      toolMs += Math.round(performance.now() - toolStart);
      working.push({ role: "model", parts: mergeParts(modelParts) }, { role: "user", parts: responses });
    }

    await finish();
    report(visible ? "done" : "no_answer");
    if (visible) emit({ type: "done" });
    else {
      // Blocked or empty: nothing the user can read. Say so instead of ending silently.
      emit({ type: "error", code: "no_answer", message: "The model did not return an answer. Please try rephrasing." });
    }
  } catch (err) {
    report(signal.aborted ? "aborted" : "failed");
    if (signal.aborted) {
      // The client left. Keep what they already saw so the history stays whole.
      if (visible) await finish().catch((e: unknown) => logger.error({ err: e }, "could not save partial reply"));
      return;
    }
    logger.error({ err }, "chat generation failed");
    emit({
      type: "error",
      code: "generation_failed",
      message: "Sorry, something went wrong while generating a response.",
    });
  }
}
