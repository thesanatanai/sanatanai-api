import type { AddressInfo } from "node:net";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { TOOL_LIMIT_NOTICE } from "../src/ai/engine.js";
import { createHarness, sendMessage, signIn } from "./helpers/harness.js";
import type { Harness, Session, Step } from "./helpers/harness.js";

const say = (text: string) => ({ parts: [{ text }] });
const hi = (text = "Namaste") => ({ message: { parts: [{ text }] } });

async function setup(steps: Step[], config: Record<string, string> = {}) {
  const h = createHarness({ steps, config });
  const s = await signIn(h);
  const chat = (await request(h.app).post("/v1/chats").set(s.auth)).body.id as string;
  return { h, s, chat };
}

const saved = async (h: Harness, s: Session, chat: string) =>
  (await request(h.app).get(`/v1/chats/${chat}`).set(s.auth)).body.messages;

const call = (id: string, name: string, args: Record<string, unknown>) => ({ functionCall: { id, name, args } });

/** The functionResponse parts Gemini was given on a later call. */
const toolResults = (h: Harness, callIndex: number) =>
  (h.ai.calls[callIndex]!.contents as { role: string; parts: { functionResponse?: { name: string; response: unknown } }[] }[])
    .filter((content) => content.parts.some((p) => p.functionResponse))
    .flatMap((content) => content.parts.map((p) => p.functionResponse));

describe("POST /v1/chats/:id/messages", () => {
  describe("a plain answer", () => {
    it("streams the text as events and ends with done", async () => {
      const { h, s, chat } = await setup([[[{ text: "Nama" }], [{ text: "ste" }]]]);
      const { res, events } = await sendMessage(h, s, chat, hi());
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toMatch(/text\/event-stream/);
      expect(res.headers["cache-control"]).toContain("no-cache");
      expect(res.headers["x-accel-buffering"]).toBe("no");
      expect(events).toEqual([{ type: "text", text: "Nama" }, { type: "text", text: "ste" }, { type: "done" }]);
    });

    it("saves the question and the whole answer, and moves the chat to the top", async () => {
      const { h, s, chat } = await setup([[[{ text: "Nama" }], [{ text: "ste" }]]]);
      const before = Date.now();
      await sendMessage(h, s, chat, hi("Hello"));
      const messages = await saved(h, s, chat);
      expect(messages).toEqual([
        { role: "user", parts: [{ text: "Hello" }] },
        { role: "model", parts: [{ text: "Namaste" }] },
      ]);
      const list = await request(h.app).get("/v1/chats").set(s.auth);
      expect(list.body[0].timestamp).toBeGreaterThanOrEqual(before);
    });

    it("keeps attachments in the saved question", async () => {
      const { h, s, chat } = await setup([[[{ text: "A cat." }]]]);
      const body = { message: { parts: [{ text: "what is this" }, { inlineData: { data: "QUJD", mimeType: "image/png" } }] } };
      await sendMessage(h, s, chat, body);
      expect((await saved(h, s, chat))[0]).toEqual({ role: "user", parts: body.message.parts });
    });

    it("sends earlier messages to Gemini, with the new question last", async () => {
      const { h, s, chat } = await setup([[[{ text: "one" }]], [[{ text: "two" }]]]);
      await sendMessage(h, s, chat, hi("first"));
      await sendMessage(h, s, chat, hi("second"));
      expect(h.ai.calls[1]!.contents).toEqual([
        { role: "user", parts: [{ text: "first" }] },
        { role: "model", parts: [{ text: "one" }] },
        { role: "user", parts: [{ text: "second" }] },
      ]);
    });

    it("uses the configured model, the user's name and memories, and no client-chosen settings", async () => {
      const { h, s, chat } = await setup([[[{ text: "ok" }]]], { CHAT_MODEL: "gemini-test-model" });
      await request(h.app).patch("/v1/me").set(s.auth).send({ name: "Ada", memories: ["prefers Hindi sweets"] });
      await sendMessage(h, s, chat, { ...hi(), model: "gemini-expensive", config: { thinkingConfig: { thinkingBudget: 99999 } } });
      const sent = h.ai.calls[0]!;
      expect(sent.model).toBe("gemini-test-model");
      expect(String(sent.config?.systemInstruction)).toContain("Ada");
      expect(String(sent.config?.systemInstruction)).toContain("prefers Hindi sweets");
      // Client-sent settings are ignored; the server's own fast default applies.
      expect(sent.config?.thinkingConfig).toEqual({ thinkingLevel: "LOW" });
    });

    it("adds the custom persona to the system prompt without saving it", async () => {
      const { h, s, chat } = await setup([[[{ text: "ok" }]]]);
      await sendMessage(h, s, chat, { ...hi(), persona: "Answer like a strict teacher" });
      expect(String(h.ai.calls[0]!.config?.systemInstruction)).toContain("Answer like a strict teacher");
      expect(JSON.stringify(await saved(h, s, chat))).not.toContain("strict teacher");
    });

    it("uses the configured default thinking level when the client does not ask", async () => {
      const { h, s, chat } = await setup([[[{ text: "ok" }]]], { CHAT_THINKING: "minimal" });
      await sendMessage(h, s, chat, hi());
      expect(h.ai.calls[0]!.config?.thinkingConfig).toEqual({ thinkingLevel: "MINIMAL" });
    });

    it("passes the thinking level through when asked", async () => {
      const { h, s, chat } = await setup([[[{ text: "ok" }]]]);
      await sendMessage(h, s, chat, { ...hi(), thinking: "high" });
      expect(h.ai.calls[0]!.config?.thinkingConfig).toEqual({ thinkingLevel: "HIGH" });
    });

    it("never shows thoughts or tool calls, and never saves them", async () => {
      const { h, s, chat } = await setup([
        [[{ text: "secret reasoning", thought: true }, { text: "Visible." }]],
      ]);
      const { events } = await sendMessage(h, s, chat, hi());
      expect(events).toEqual([{ type: "text", text: "Visible." }, { type: "done" }]);
      expect(JSON.stringify(await saved(h, s, chat))).not.toContain("secret reasoning");
    });
  });

  describe("tools", () => {
    it("searches the web, gives the result back to Gemini and streams the final answer", async () => {
      const { h, s, chat } = await setup([
        [[call("c1", "web_search", { query: "ekadashi date" })]],
        [[{ text: "It is on Friday." }]],
      ]);
      const { events } = await sendMessage(h, s, chat, hi("when is ekadashi?"));

      expect(h.web.calls).toEqual([{ tool: "search", arg: "ekadashi date" }]);
      expect(events).toEqual([{ type: "text", text: "It is on Friday." }, { type: "done" }]);
      expect(h.ai.calls).toHaveLength(2);

      // Gemini got its own call back, followed by the tool's answer.
      const second = h.ai.calls[1]!.contents as { role: string; parts: Record<string, unknown>[] }[];
      expect(second.at(-2)).toMatchObject({ role: "model", parts: [{ functionCall: { name: "web_search" } }] });
      expect(second.at(-1)).toMatchObject({
        role: "user",
        parts: [{ functionResponse: { name: "web_search", response: { output: { answer: "answer for ekadashi date" } } } }],
      });
    });

    it("saves only the question and the visible answer, not the tool turns", async () => {
      const { h, s, chat } = await setup([[[call("c1", "web_search", { query: "x" })]], [[{ text: "Done." }]]]);
      await sendMessage(h, s, chat, hi("look it up"));
      expect(await saved(h, s, chat)).toEqual([
        { role: "user", parts: [{ text: "look it up" }] },
        { role: "model", parts: [{ text: "Done." }] },
      ]);
    });

    it("keeps the text the user saw before a tool call", async () => {
      const { h, s, chat } = await setup([
        [[{ text: "Let me check. " }], [call("c1", "web_search", { query: "x" })]],
        [[{ text: "Found it." }]],
      ]);
      const { events } = await sendMessage(h, s, chat, hi());
      expect(events.filter((e) => e["type"] === "text").map((e) => e["text"]).join("")).toBe("Let me check. Found it.");
      expect((await saved(h, s, chat))[1].parts[0].text).toBe("Let me check. Found it.");
    });

    it("opens a page", async () => {
      const { h, s, chat } = await setup([
        [[call("c1", "web_fetch", { url: "https://example.com/page" })]],
        [[{ text: "Read it." }]],
      ]);
      await sendMessage(h, s, chat, hi());
      expect(h.web.calls).toEqual([{ tool: "fetch", arg: "https://example.com/page" }]);
    });

    it("runs several calls from one step and answers them all, in order", async () => {
      const { h, s, chat } = await setup([
        [[call("a", "web_search", { query: "one" }), call("b", "web_search", { query: "two" })]],
        [[{ text: "ok" }]],
      ]);
      await sendMessage(h, s, chat, hi());
      expect(h.web.calls.map((c) => c.arg).sort()).toEqual(["one", "two"]);
      const results = toolResults(h, 1);
      expect(results).toHaveLength(2);
      expect(results.map((r) => r?.name)).toEqual(["web_search", "web_search"]);
    });

    it("saves a memory the model asks to keep", async () => {
      const { h, s, chat } = await setup([
        [[call("c1", "set_memory", { memory: "Is vegetarian" })]],
        [[{ text: "Noted." }]],
      ]);
      await sendMessage(h, s, chat, hi("I am vegetarian"));
      const memories = await request(h.app).get("/v1/me/memories").set(s.auth);
      expect(memories.body).toEqual(["Is vegetarian"]);
      expect(toolResults(h, 1)[0]?.response).toEqual({ output: { success: true, alreadyKnown: false } });
    });

    it("tells the model when a memory is already known", async () => {
      const { h, s, chat } = await setup([[[call("c1", "set_memory", { memory: "Is vegetarian" })]], [[{ text: "ok" }]]]);
      await request(h.app).patch("/v1/me").set(s.auth).send({ memories: ["Is vegetarian"] });
      await sendMessage(h, s, chat, hi());
      expect(toolResults(h, 1)[0]?.response).toEqual({ output: { success: true, alreadyKnown: true } });
    });

    it("deletes a memory by index", async () => {
      const { h, s, chat } = await setup([[[call("c1", "delete_memory", { index: 1 })]], [[{ text: "ok" }]]]);
      await request(h.app).patch("/v1/me").set(s.auth).send({ memories: ["zero", "one", "two"] });
      await sendMessage(h, s, chat, hi());
      expect((await request(h.app).get("/v1/me/memories").set(s.auth)).body.sort()).toEqual(["two", "zero"].sort());
      expect(toolResults(h, 1)[0]?.response).toEqual({ output: { success: true, deleted: "one" } });
    });

    it("deletes several memories by their original positions, highest first", async () => {
      const { h, s, chat } = await setup([
        [[call("a", "delete_memory", { index: 0 }), call("b", "delete_memory", { index: 2 })]],
        [[{ text: "ok" }]],
      ]);
      await request(h.app).patch("/v1/me").set(s.auth).send({ memories: ["m0", "m1", "m2", "m3"] });
      await sendMessage(h, s, chat, hi());
      expect((await request(h.app).get("/v1/me/memories").set(s.auth)).body.sort()).toEqual(["m1", "m3"]);
    });

    it("explains a memory index that is out of range", async () => {
      const { h, s, chat } = await setup([[[call("c1", "delete_memory", { index: 5 })]], [[{ text: "ok" }]]]);
      await sendMessage(h, s, chat, hi());
      expect(JSON.stringify(toolResults(h, 1)[0]?.response)).toContain("No memory at index 5");
    });

    it("explains that memory is full", async () => {
      const { h, s, chat } = await setup([[[call("c1", "set_memory", { memory: "one too many" })]], [[{ text: "ok" }]]]);
      const fifty = Array.from({ length: 50 }, (_, i) => `memory ${i}`);
      await request(h.app).patch("/v1/me").set(s.auth).send({ memories: fifty });
      await sendMessage(h, s, chat, hi());
      expect(JSON.stringify(toolResults(h, 1)[0]?.response)).toContain("Memory is full");
      expect((await request(h.app).get("/v1/me/memories").set(s.auth)).body).toHaveLength(50);
    });

    it("answers an unknown tool with an error instead of failing", async () => {
      const { h, s, chat } = await setup([[[call("c1", "rm_rf", {})]], [[{ text: "ok" }]]]);
      const { events } = await sendMessage(h, s, chat, hi());
      expect(events.at(-1)).toEqual({ type: "done" });
      expect(JSON.stringify(toolResults(h, 1)[0]?.response)).toContain('Unknown tool \\"rm_rf\\"');
    });

    it.each([
      ["web_search", { query: "" }],
      ["web_search", {}],
      ["web_fetch", { url: "file:///etc/passwd" }],
      ["web_fetch", { url: "javascript:alert(1)" }],
      ["set_memory", { memory: "x".repeat(301) }],
      ["delete_memory", { index: -1 }],
      ["delete_memory", { index: "one" }],
    ])("rejects bad arguments for %s %j without running it", async (name, args) => {
      const { h, s, chat } = await setup([[[call("c1", name, args)]], [[{ text: "ok" }]]]);
      await sendMessage(h, s, chat, hi());
      expect(JSON.stringify(toolResults(h, 1)[0]?.response)).toContain("Invalid arguments");
      expect(h.web.calls).toHaveLength(0);
    });

    it("stops after the step limit and says so", async () => {
      const { h, s, chat } = await setup([[[call("c", "web_search", { query: "again" })]]], { MAX_TOOL_CALLS: "2" });
      const { events } = await sendMessage(h, s, chat, hi());
      expect(h.ai.calls).toHaveLength(3); // the first call, then two rounds of tools
      expect(h.web.calls).toHaveLength(2);
      expect(events).toEqual([{ type: "text", text: TOOL_LIMIT_NOTICE }, { type: "done" }]);
      expect((await saved(h, s, chat))[1].parts[0].text).toBe(TOOL_LIMIT_NOTICE);
    });
  });

  describe("when something goes wrong", () => {
    it("sends an error event, hides the details, and saves nothing", async () => {
      const { h, s, chat } = await setup([[new Error("API key AIza-SECRET is invalid")]]);
      const { res, events } = await sendMessage(h, s, chat, hi());
      expect(res.status).toBe(200); // the stream had already started
      expect(events).toEqual([
        { type: "error", code: "generation_failed", message: "Sorry, something went wrong while generating a response." },
      ]);
      expect(res.body).not.toContain("AIza-SECRET");
      expect(await saved(h, s, chat)).toEqual([]);
    });

    it("reports a failure part-way through, after some text was sent", async () => {
      const { h, s, chat } = await setup([[[{ text: "Half an ans" }], new Error("connection reset")]]);
      const { events } = await sendMessage(h, s, chat, hi());
      expect(events[0]).toEqual({ type: "text", text: "Half an ans" });
      expect(events.at(-1)).toMatchObject({ type: "error", code: "generation_failed" });
    });

    it("says so when the model returns nothing, and still keeps the question", async () => {
      const { h, s, chat } = await setup([[[{ text: "" }]]]);
      const { events } = await sendMessage(h, s, chat, hi("a blocked question"));
      expect(events).toEqual([{ type: "error", code: "no_answer", message: expect.any(String) }]);
      expect(await saved(h, s, chat)).toEqual([{ role: "user", parts: [{ text: "a blocked question" }] }]);
    });

    it("recovers when a failed turn left the question without an answer", async () => {
      const { h, s, chat } = await setup([[[{ text: "" }]], [[{ text: "Now it works" }]]]);
      await sendMessage(h, s, chat, hi("first try"));
      await sendMessage(h, s, chat, hi("second try"));
      // The two questions in a row are joined into one turn, which Gemini accepts.
      expect(h.ai.calls[1]!.contents).toEqual([{ role: "user", parts: [{ text: "first try" }, { text: "second try" }] }]);
      expect((await saved(h, s, chat)).at(-1)).toEqual({ role: "model", parts: [{ text: "Now it works" }] });
    });
  });

  describe("when the client goes away", () => {
    it("stops Gemini and keeps the part of the answer that was already shown", async () => {
      const { h, s, chat } = await setup([[[{ text: "Partial " }], [{ text: "answer" }], "hang"]]);
      const server = h.app.listen(0);
      try {
        const { port } = server.address() as AddressInfo;
        const abort = new AbortController();
        const res = await fetch(`http://127.0.0.1:${port}/v1/chats/${chat}/messages`, {
          method: "POST",
          headers: { ...s.auth, "Content-Type": "application/json" },
          body: JSON.stringify(hi("tell me more")),
          signal: abort.signal,
        });
        const reader = res.body!.getReader();
        let seen = "";
        while (!seen.includes("answer")) seen += new TextDecoder().decode((await reader.read()).value);
        abort.abort();

        await vi.waitFor(async () => {
          expect(await saved(h, s, chat)).toEqual([
            { role: "user", parts: [{ text: "tell me more" }] },
            { role: "model", parts: [{ text: "Partial answer" }] },
          ]);
        });
        expect(h.ai.calls[0]!.config?.abortSignal?.aborted).toBe(true);
      } finally {
        server.close();
      }
    });
  });

  describe("requests that are refused before anything streams", () => {
    it("needs a token", async () => {
      const { h, chat } = await setup([[[{ text: "x" }]]]);
      await request(h.app).post(`/v1/chats/${chat}/messages`).send(hi()).expect(401);
      expect(h.ai.calls).toHaveLength(0);
    });

    it("is 404 for a chat that does not exist", async () => {
      const { h, s } = await setup([[[{ text: "x" }]]]);
      const res = await request(h.app).post("/v1/chats/nope/messages").set(s.auth).send(hi()).expect(404);
      expect(res.headers["content-type"]).toMatch(/json/);
      expect(h.ai.calls).toHaveLength(0);
    });

    it("is 404 for someone else's chat", async () => {
      const { h, chat } = await setup([[[{ text: "x" }]]]);
      const grace = await signIn(h, "grace@example.com");
      await request(h.app).post(`/v1/chats/${chat}/messages`).set(grace.auth).send(hi()).expect(404);
      expect(h.ai.calls).toHaveLength(0);
    });

    it.each([
      ["no message", {}],
      ["no parts", { message: { parts: [] } }],
      ["an empty part", { message: { parts: [{}] } }],
      ["empty text", { message: { parts: [{ text: "" }] } }],
      ["a model message", { message: { role: "model", parts: [{ text: "x" }] } }],
      ["too many parts", { message: { parts: Array.from({ length: 5 }, () => ({ text: "x" })) } }],
      ["too much text", { message: { parts: [{ text: "x".repeat(100_001) }] } }],
      ["an unknown thinking level", { ...hi(), thinking: "extreme" }],
    ])("rejects %s", async (_name, body) => {
      const { h, s, chat } = await setup([[[{ text: "x" }]]]);
      const res = await request(h.app).post(`/v1/chats/${chat}/messages`).set(s.auth).send(body).expect(400);
      expect(res.body.code).toBe("invalid_request");
      expect(h.ai.calls).toHaveLength(0);
    });
  });
});

describe("POST /v1/chats/:id/title", () => {
  it("names the chat and returns the title", async () => {
    const { h, s, chat } = await setup([], { TITLE_MODEL: "gemini-title-model" });
    h.ai.returnText('"Gita Study Plan."');
    const res = await request(h.app).post(`/v1/chats/${chat}/title`).set(s.auth).send({ message: "Help me study the Gita" }).expect(200);
    expect(res.body).toEqual({ title: "Gita Study Plan" });
    expect(h.ai.textCalls[0]!.model).toBe("gemini-title-model");
    const list = await request(h.app).get("/v1/chats").set(s.auth);
    expect(list.body.find((c: { id: string }) => c.id === chat).title).toBe("Gita Study Plan");
  });

  it("is 404 for an unknown chat, without calling Gemini", async () => {
    const { h, s } = await setup([]);
    await request(h.app).post("/v1/chats/nope/title").set(s.auth).send({ message: "hi" }).expect(404);
    expect(h.ai.textCalls).toHaveLength(0);
  });

  it("is 502 when Gemini fails, and does not leak why", async () => {
    const { h, s, chat } = await setup([]);
    h.ai.failText(new Error("quota exceeded for key AIza-SECRET"));
    const res = await request(h.app).post(`/v1/chats/${chat}/title`).set(s.auth).send({ message: "hi" }).expect(502);
    expect(res.body.code).toBe("upstream_error");
    expect(JSON.stringify(res.body)).not.toContain("AIza-SECRET");
  });

  it("is 502 when Gemini returns nothing, and keeps the old title", async () => {
    const { h, s, chat } = await setup([]);
    h.ai.returnText("  \n ");
    await request(h.app).post(`/v1/chats/${chat}/title`).set(s.auth).send({ message: "hi" }).expect(502);
    const list = await request(h.app).get("/v1/chats").set(s.auth);
    expect(list.body[0].title).toBe("New Chat");
  });

  it("rejects an empty message", async () => {
    const { h, s, chat } = await setup([]);
    await request(h.app).post(`/v1/chats/${chat}/title`).set(s.auth).send({ message: " " }).expect(400);
  });
});

describe("POST /v1/enhance", () => {
  it("returns a better version of the message, and saves nothing", async () => {
    const { h, s } = await setup([], { ENHANCE_MODEL: "gemini-enhance-model" });
    await request(h.app).patch("/v1/me").set(s.auth).send({ name: "Ada" });
    h.ai.returnText("Explain karma yoga in simple terms.");
    const res = await request(h.app).post("/v1/enhance").set(s.auth).send({ message: "karma yoga" }).expect(200);
    expect(res.body).toEqual({ message: "Explain karma yoga in simple terms." });
    expect(h.ai.textCalls[0]!.model).toBe("gemini-enhance-model");
    expect(String(h.ai.textCalls[0]!.config?.systemInstruction)).toContain("Ada");
  });

  it("needs a token", async () => {
    const { h } = await setup([]);
    await request(h.app).post("/v1/enhance").send({ message: "hi" }).expect(401);
  });

  it("is 502 when Gemini fails", async () => {
    const { h, s } = await setup([]);
    h.ai.failText();
    await request(h.app).post("/v1/enhance").set(s.auth).send({ message: "hi" }).expect(502);
  });

  it("rejects a message that is too long", async () => {
    const { h, s } = await setup([]);
    await request(h.app).post("/v1/enhance").set(s.auth).send({ message: "x".repeat(4001) }).expect(400);
  });
});

describe("rate limit on AI endpoints", () => {
  it("gives each user one shared budget across messages, titles and enhancing", async () => {
    const { h, s, chat } = await setup([[[{ text: "ok" }]]], { RATE_LIMIT_CHAT: "3" });
    await sendMessage(h, s, chat, hi());
    await request(h.app).post(`/v1/chats/${chat}/title`).set(s.auth).send({ message: "hi" }).expect(200);
    await request(h.app).post("/v1/enhance").set(s.auth).send({ message: "hi" }).expect(200);
    const res = await request(h.app).post("/v1/enhance").set(s.auth).send({ message: "hi" }).expect(429);
    expect(res.body.code).toBe("rate_limited");
  });

  it("does not make one user's requests count against another's", async () => {
    const { h, s } = await setup([[[{ text: "ok" }]]], { RATE_LIMIT_CHAT: "1" });
    const grace = await signIn(h, "grace@example.com");
    await request(h.app).post("/v1/enhance").set(s.auth).send({ message: "hi" }).expect(200);
    await request(h.app).post("/v1/enhance").set(s.auth).send({ message: "hi" }).expect(429);
    await request(h.app).post("/v1/enhance").set(grace.auth).send({ message: "hi" }).expect(200);
  });
});

// Keeps a reference so the helper stays imported if a test above is removed.
void say;
