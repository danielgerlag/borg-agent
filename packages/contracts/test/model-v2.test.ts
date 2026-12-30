import { describe, expect, it } from "vitest";
import {
  MODEL_CONTRACT_VERSION,
  modelCompletionRequestSchema,
  modelCompletionResultSchema,
  modelMessageSchema,
} from "../src/index";

describe("v2 model requests", () => {
  const legacy = {
    modelId: "mock:scripted", messages: [{ role: "user", content: "text only" }], tools: [],
  };

  it("keeps plain string requests and validates v2 messages and controls", () => {
    expect(modelCompletionRequestSchema.parse(legacy)).toEqual(legacy);
    const request = {
      ...legacy,
      version: MODEL_CONTRACT_VERSION,
      messages: [
        { role: "assistant", content: "answer", reasoning: [{ text: "note", signature: "sig" }] },
        { role: "user", content: [
          { type: "text", text: "describe" },
          { type: "image", mediaType: "image/jpeg", data: "YQ==" },
          { type: "file", filename: "a.txt", mediaType: "text/plain", text: "some text" },
        ] },
      ],
      generation: { temperature: 0, topP: 1, maxTokens: 256 },
      providerOptions: { "test.model": { nested: { flags: [true, null, 1] } } },
    };
    expect(modelCompletionRequestSchema.parse(request)).toEqual(request);
    const result = {
      content: "answer", reasoning: [{ text: "note" }], usage: { inputTokens: 2, outputTokens: 3 },
    };
    expect(modelCompletionResultSchema.parse(result)).toEqual(result);
  });

  it("rejects invalid controls, empty parts, external media and misplaced reasoning", () => {
    for (const options of [
      { version: 3 }, { generation: { temperature: -1 } }, { generation: { maxTokens: 0 } },
      { generation: { topP: 2 } }, { providerOptions: { "test.model": { nested: undefined } } },
    ]) {
      expect(modelCompletionRequestSchema.safeParse({ ...legacy, ...options }).success).toBe(false);
    }
    for (const invalid of [
      { content: [] }, { content: "x", reasoning: [{ text: "note" }] },
      { content: [{ type: "file", path: "/etc/passwd" }] },
      { content: [{ type: "image", mediaType: "image/png", data: "https://example.test" }] },
    ]) {
      expect(modelMessageSchema.safeParse({ role: "user", ...invalid }).success).toBe(false);
    }
  });
});
