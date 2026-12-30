import type { ModelCompletionRequest } from "@borg-agent/plugin-sdk";
import { describe, expect, it } from "vitest";

export function checkChatContract(
  providerId: string,
  build: (request: ModelCompletionRequest) => Record<string, unknown>,
  tokenField: "max_tokens" | "max_completion_tokens",
) {
  describe(`${providerId} model contract v2`, () => {
    const request = {
      version: 2,
      modelId: "test",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "caption" },
          { type: "image", mediaType: "image/png", data: "aGk=" },
        ],
      }],
      tools: [],
      generation: { maxTokens: 16, temperature: 0, topP: 0.8 },
      providerOptions: { [providerId]: { seed: 7 }, "other.id": { seed: 15 } },
    } as const;
    it("encodes inline images and settings using only this provider's options", () => {
      expect(build(request)).toMatchObject({
        messages: [{
          role: "user",
          content: [
            { type: "text", text: "caption" },
            { type: "image_url", image_url: { url: "data:image/png;base64,aGk=" } },
          ],
        }],
        [tokenField]: 16,
        temperature: 0,
        top_p: 0.8,
        seed: 7,
      });
    });
    it("rejects unsupported file parts, reasoning and wire overrides", () => {
      expect(() => build({
        ...request,
        messages: [{ role: "user", content: [
          { type: "file", mediaType: "text/plain", filename: "a.txt", text: "content" },
        ] }],
      })).toThrow(/Unsupported model input: file/);
      expect(() => build({
        ...request,
        messages: [{ role: "assistant", content: "hi", reasoning: [{ text: "block" }] }],
      })).toThrow(/Unsupported model input: reasoning/);
      expect(() => build({
        ...request, providerOptions: { [providerId]: { messages: [] } },
      })).toThrow(/Unsupported model input: providerOptions/);
    });
  });
}
