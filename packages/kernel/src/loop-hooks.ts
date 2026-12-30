import type { LoopCallWrapper, LoopStrategyContribution, LoopTurn } from "@borg-agent/plugin-sdk/capabilities";
import type { ModelMessage } from "@borg-agent/plugin-sdk";

/** A hook may observe, delay or reject a call. It cannot substitute a result or dispatch twice. */
export async function wrapCall<T>(
  hook: LoopCallWrapper | undefined,
  context: LoopTurn,
  dispatch: () => Promise<T>,
): Promise<T> {
  if (!hook) return dispatch();
  let pending: Promise<T> | undefined;
  let open = true;
  try {
    await hook(context, () => {
      if (!open || pending) throw new Error("Loop hook must call next exactly once");
      context.signal.throwIfAborted();
      pending = Promise.resolve().then(dispatch);
      const observed = pending.then(() => undefined);
      // An incorrectly implemented hook may return without awaiting next().
      void observed.catch(() => undefined);
      return observed;
    });
  } finally {
    open = false;
    // A wrapper can fail while its authorized call is still in flight.
    await pending?.catch(() => undefined);
  }
  if (!pending) throw new Error("Loop hook did not call next");
  return pending;
}

/** Reserve system instructions, the current request, and the newest complete action. */
export async function compactHistory(
  messages: ModelMessage[],
  prompt: ModelMessage,
  limit: number | undefined,
  strategy: LoopStrategyContribution,
  context: LoopTurn,
): Promise<void> {
  if (!limit) return;
  const groups: ModelMessage[][] = [];
  let inRun = false;
  for (const message of messages) {
    if (message === prompt) {
      inRun = true;
      continue;
    }
    if (message.role === "system") continue;
    const previous = groups.at(-1);
    // Earlier conversation groups start at a user message. During a run,
    // keep a generated action with all of its tool or sandbox results.
    const continuation = inRun ? message.role !== "assistant" : message.role === "assistant";
    if (previous && continuation) previous.push(message);
    else groups.push([message]);
  }
  let count = groups.reduce((sum, group) => sum + group.length, 0);
  if (count <= limit) return;
  const discarded = new Set<ModelMessage>();
  for (const group of groups.slice(0, -1)) {
    if (count <= limit) break;
    for (const message of group) discarded.add(message);
    count -= group.length;
  }
  if (!discarded.size) return;
  const summary = await strategy.onCompact?.(context, structuredClone([...discarded]));
  const kept = messages.filter((message) => !discarded.has(message));
  if (summary) {
    kept.splice(kept[0]?.role === "system" ? 1 : 0, 0, { role: "user", content: summary });
  }
  messages.splice(0, messages.length, ...kept);
}
