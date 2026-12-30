import { describe, expect, it, vi } from "vitest";
import { ModelStreamBudget, readBoundedJson } from "../src/stream";

const permit = { commit: async () => undefined, maxOutputBytes: 8, maxOutputParts: 2 };
const signal = new AbortController().signal;

describe("bounded model response readers", () => {
  it("decodes split UTF-8 and CRLF, multiple events and a final unterminated line", async () => {
    const budget = new ModelStreamBudget(permit);
    const bytes = new TextEncoder().encode("event: first\r\ndata: 🦉\r\ndata: second\r\n\r\ndata: [DONE]");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const events = [];
    for await (const event of budget.frames(stream, signal)) events.push(event);
    expect(events).toEqual([{ event: "first", data: "🦉\nsecond" }, { event: "message", data: "[DONE]" }]);
  });

  it("bounds one event even when the terminator never arrives", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 20; i++) controller.enqueue(new TextEncoder().encode("private".repeat(150)));
      },
      cancel,
    });
    await expect(new ModelStreamBudget(permit).frames(stream, signal).next())
      .rejects.toEqual(new Error("Model response exceeds its byte or part limit"));
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("bounds non-streaming response bodies before parsing and hides malformed JSON", async () => {
    await expect(readBoundedJson(new Response('{"ok":true}'), 16)).resolves.toEqual({ ok: true });
    await expect(readBoundedJson(new Response("private".repeat(3000)), 16))
      .rejects.toEqual(new Error("Model response exceeds its byte or part limit"));
    await expect(readBoundedJson(new Response("private"), 16)).rejects.toEqual(new Error("Invalid model response"));
  });
});
