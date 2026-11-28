import { describe, expect, it } from "vitest";
import { mergeParts, toGeminiHistory, toStoredMessages } from "../src/ai/history.js";

describe("toGeminiHistory", () => {
  it("keeps text and attachments in order", () => {
    const inlineData = { data: "QUJD", mimeType: "image/png" };
    expect(toGeminiHistory([{ role: "user", parts: [{ text: "look" }, { inlineData }] }])).toEqual([
      { role: "user", parts: [{ text: "look" }, { inlineData }] },
    ]);
  });

  it("drops empty parts and empty messages", () => {
    expect(
      toGeminiHistory([
        { role: "user", parts: [{ text: "" }, {}] },
        { role: "model", parts: [] },
        { role: "user", parts: [{ text: "real" }] },
      ]),
    ).toEqual([{ role: "user", parts: [{ text: "real" }] }]);
  });

  it("joins neighbours with the same role, so Gemini sees alternating turns", () => {
    expect(
      toGeminiHistory([
        { role: "user", parts: [{ text: "a" }] },
        { role: "user", parts: [{ text: "b" }] },
        { role: "model", parts: [{ text: "c" }] },
        { role: "model", parts: [{ text: "d" }] },
      ]),
    ).toEqual([
      { role: "user", parts: [{ text: "a" }, { text: "b" }] },
      { role: "model", parts: [{ text: "c" }, { text: "d" }] },
    ]);
  });

  it("closes the gap when an empty message sat between two of the same role", () => {
    expect(
      toGeminiHistory([
        { role: "user", parts: [{ text: "a" }] },
        { role: "model", parts: [] },
        { role: "user", parts: [{ text: "b" }] },
      ]),
    ).toEqual([{ role: "user", parts: [{ text: "a" }, { text: "b" }] }]);
  });

  it("does not change what it was given", () => {
    const input = [
      { role: "user" as const, parts: [{ text: "a" }] },
      { role: "user" as const, parts: [{ text: "b" }] },
    ];
    const copy = structuredClone(input);
    toGeminiHistory(input);
    expect(input).toEqual(copy);
  });

  it("is empty for no messages", () => {
    expect(toGeminiHistory([])).toEqual([]);
  });
});

describe("toStoredMessages", () => {
  it("keeps only text and attachments", () => {
    expect(
      toStoredMessages([
        {
          role: "model",
          parts: [
            { text: "answer" },
            { text: "private", thought: true, thoughtSignature: "sig" },
            { functionCall: { name: "web_search", args: {} } },
            { inlineData: { data: "QUJD", mimeType: "image/png" } },
            { inlineData: { data: "", mimeType: "image/png" } },
          ],
        },
      ]),
    ).toEqual([
      {
        role: "model",
        parts: [{ text: "answer" }, { text: "private" }, { inlineData: { data: "QUJD", mimeType: "image/png" } }],
      },
    ]);
  });

  it("drops messages with nothing to keep, and unknown roles", () => {
    expect(
      toStoredMessages([
        { role: "model", parts: [{ functionCall: { name: "x", args: {} } }] },
        { role: "system", parts: [{ text: "x" }] },
        { role: "user" },
        { role: "user", parts: [{ text: "kept" }] },
      ]),
    ).toEqual([{ role: "user", parts: [{ text: "kept" }] }]);
  });
});

describe("mergeParts", () => {
  it("joins neighbouring plain text and drops empty text", () => {
    expect(mergeParts([{ text: "Hel" }, { text: "" }, { text: "lo" }])).toEqual([{ text: "Hello" }]);
  });

  it("keeps function calls and signed parts exactly as received", () => {
    const call = { functionCall: { id: "1", name: "web_search", args: { query: "x" } }, thoughtSignature: "sig" };
    const thought = { text: "thinking", thought: true };
    const signed = { text: "signed", thoughtSignature: "abc" };
    expect(mergeParts([thought, { text: "a" }, { text: "b" }, signed, call])).toEqual([
      thought,
      { text: "ab" },
      signed,
      call,
    ]);
  });

  it("does not merge across a function call", () => {
    const call = { functionCall: { name: "web_search", args: {} } };
    expect(mergeParts([{ text: "a" }, call, { text: "b" }])).toEqual([{ text: "a" }, call, { text: "b" }]);
  });

  it("does not change what it was given", () => {
    const parts = [{ text: "a" }, { text: "b" }];
    mergeParts(parts);
    expect(parts).toEqual([{ text: "a" }, { text: "b" }]);
  });
});
