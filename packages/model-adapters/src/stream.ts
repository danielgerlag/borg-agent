import type { ProviderDispatchPermit } from "@borg-agent/plugin-sdk";

export interface SseFrame {
  readonly event: string;
  readonly data: string;
}

// Bound one incomplete wire event independently of the aggregate decoded data.
// Leave room for JSON framing, usage metadata and SSE headers on small budgets.
const ENVELOPE_BYTES = 16 * 1024;
const DEFAULT_OUTPUT_BYTES = 1024 * 1024;
const LIMIT_ERROR = "Model response exceeds its byte or part limit";

export class ModelStreamBudget {
  readonly #encoder = new TextEncoder();
  readonly #frameBytes: number;
  #remainingBytes: number;
  #remainingParts: number;

  constructor(permit: ProviderDispatchPermit) {
    this.#remainingBytes = permit.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES;
    this.#remainingParts = permit.maxOutputParts ?? 4096;
    this.#frameBytes = this.#remainingBytes + ENVELOPE_BYTES;
  }

  part(): void {
    if (--this.#remainingParts < 0) throw new Error(LIMIT_ERROR);
  }

  take(value: string): string {
    if (value.length > this.#remainingBytes) throw new Error(LIMIT_ERROR);
    this.#remainingBytes -= this.#encoder.encode(value).length;
    if (this.#remainingBytes < 0) throw new Error(LIMIT_ERROR);
    return value;
  }

  async *frames(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<SseFrame> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let frameBytes = 0;
    let line = "";
    let event = "message";
    let data: string[] = [];
    try {
      while (true) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        // A final newline flushes an unterminated data line at EOF.
        const bytes = done ? Uint8Array.of(10) : value;
        let offset = 0;
        while (offset < bytes.length) {
          const newline = bytes.indexOf(10, offset);
          const end = newline < 0 ? bytes.length : newline;
          frameBytes += end - offset + (newline < 0 ? 0 : 1);
          if (frameBytes > this.#frameBytes) throw new Error(LIMIT_ERROR);
          line += decoder.decode(bytes.subarray(offset, end), { stream: newline < 0 });
          if (newline < 0) break;
          offset = newline + 1;
          if (line.endsWith("\r")) line = line.slice(0, -1);
          if (!line) {
            if (data.length) yield { event, data: data.join("\n") };
            data = [];
            event = "message";
            frameBytes = 0;
          } else if (line.startsWith("data:")) {
            data.push(line.slice(5).trimStart());
          } else if (line.startsWith("event:")) {
            event = line.slice(6).trim();
          }
          line = "";
        }
        if (done) {
          if (data.length) yield { event, data: data.join("\n") };
          return;
        }
      }
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}

/** Non-streaming compatibility endpoints must also bound the body before parsing. */
export async function readBoundedJson(response: Response, limit = DEFAULT_OUTPUT_BYTES): Promise<unknown> {
  if (!response.body) throw new Error("Missing model response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remaining = limit + ENVELOPE_BYTES;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      remaining -= value.byteLength;
      if (remaining < 0) throw new Error(LIMIT_ERROR);
      text += decoder.decode(value, { stream: true });
    }
    try {
      return JSON.parse(text + decoder.decode());
    } catch {
      throw new Error("Invalid model response");
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
