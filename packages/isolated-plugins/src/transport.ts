import { fork } from "node:child_process";
import { z } from "@borg-agent/plugin-sdk";

export const MAX_BYTES = 256 * 1024;
const response = z.object({
  id: z.int().positive(),
  json: z.string().max(MAX_BYTES),
}).strict();

export type Request =
  | { type: "activate"; pluginId: string; code: string }
  | { type: "execute"; toolId: string; input: unknown; toolCallId: string };

/** There is no general host RPC dispatcher. Responses must match a live request. */
export function startProcess(signal: AbortSignal, onFailure: (error: Error) => void) {
  signal.throwIfAborted();
  const child = fork(require.resolve("./child"), [], {
    env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {},
    execArgv: ["--max-old-space-size=64"],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    serialization: "json",
  });
  const pending = new Map<number, {
    resolve(value: unknown): void;
    reject(error: Error): void;
  }>();
  let sequence = 0;
  let stopped = false;
  function stop(error: Error) {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener("abort", cancel);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    for (const request of pending.values()) request.reject(error);
    if (!signal.aborted) onFailure(error);
  }
  function cancel() {
    stop(new Error("Isolated plugin deactivated"));
  }
  signal.addEventListener("abort", cancel, { once: true });
  child.on("error", stop);
  child.once("exit", () => stop(new Error("Isolated plugin process exited")));
  child.on("message", (message: unknown) => {
    const result = response.safeParse(message);
    const request = result.success && pending.get(result.data.id);
    if (!request) {
      stop(new Error("Unexpected isolated plugin response"));
      return;
    }
    try {
      request.resolve(JSON.parse(result.data.json));
    } catch {
      stop(new Error("Invalid isolated plugin response"));
    }
  });

  return async (request: Request, abort: AbortSignal): Promise<unknown> => {
    abort.throwIfAborted();
    if (stopped) throw new Error("Isolated plugin unavailable");
    if (pending.size >= 16) throw new Error("Too many isolated tool calls");
    const id = ++sequence;
    if (Buffer.byteLength(JSON.stringify(request)) > MAX_BYTES) {
      throw new Error("Isolated plugin request too large");
    }
    // Aborting synchronous guest code requires terminating its process.
    const interrupted = () => stop(new Error("Isolated tool interrupted"));
    const timer = setTimeout(() => stop(new Error("Isolated plugin timed out")), 5_000);
    abort.addEventListener("abort", interrupted, { once: true });
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.send({ id, request }, (error) => { if (error) stop(error); });
      });
    } finally {
      pending.delete(id);
      abort.removeEventListener("abort", interrupted);
      clearTimeout(timer);
    }
  };
}
