import {
  costSummarySchema,
  usageRecordSchema,
  type CostSummary,
  type UsageRecord,
  type LoopEvent,
} from "@borg-agent/contracts";
import { randomUUID } from "node:crypto";
import type { Disposable } from "@borg-agent/plugin-sdk";

export interface CostRecord extends UsageRecord {
  readonly id: string;
  readonly createdAt: string;
}

type RunUsage = Omit<Extract<LoopEvent, { type: "usage" }>, "timestamp" | "type">;

export class CostLedger {
  readonly #runListeners = new Set<(event: RunUsage) => void>();

  subscribeRuns(listener: (event: RunUsage) => void): Disposable {
    this.#runListeners.add(listener);
    return { dispose: () => { this.#runListeners.delete(listener); } };
  }

  readonly #records: CostRecord[] = [];
  readonly #subscribers = new Map<
    symbol,
    (summary: CostSummary) => void | Promise<void>
  >();

  record(candidate: unknown): CostRecord {
    const usage = usageRecordSchema.parse(candidate);
    const record: CostRecord = Object.freeze({
      ...usage,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    });
    this.#records.push(record);
    this.#publish();
    if (record.runId && this.#runListeners.size) {
      const { amountsByCurrency, ...tokens } = this.totalForRun(record.runId);
      const event = { runId: record.runId, ...tokens, costsByCurrency: amountsByCurrency };
      for (const listener of this.#runListeners) listener(event);
    }
    return record;
  }

  list(runId?: string): readonly CostRecord[] {
    return this.#records.filter(
      (record) => runId === undefined || record.runId === runId,
    );
  }

  summary(runId?: string): CostSummary {
    return this.#summarize(this.list(runId));
  }

  totalForRun(runId: string): CostSummary {
    return this.summary(runId);
  }

  subscribe(handler: (summary: CostSummary) => void | Promise<void>): Disposable {
    const token = Symbol("cost-subscriber");
    this.#subscribers.set(token, handler);
    this.#notify(handler, this.summary());
    return {
      dispose: () => {
        this.#subscribers.delete(token);
      },
    };
  }

  #summarize(records: readonly CostRecord[]): CostSummary {
    const amountsByCurrency: Record<string, number> = {};
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;
    let cacheWriteTokens = 0;
    for (const record of records) {
      inputTokens += record.inputTokens;
      outputTokens += record.outputTokens;
      cachedInputTokens += record.cachedInputTokens ?? 0;
      cacheWriteTokens += record.cacheWriteTokens ?? 0;
      if (record.amount !== undefined && record.currency !== undefined) {
        amountsByCurrency[record.currency] =
          (amountsByCurrency[record.currency] ?? 0) + record.amount;
      }
    }
    return costSummarySchema.parse({
      inputTokens,
      outputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      amountsByCurrency,
    });
  }

  #publish(): void {
    const snapshot = this.summary();
    for (const subscriber of this.#subscribers.values()) {
      this.#notify(subscriber, snapshot);
    }
  }

  #notify(
    handler: (summary: CostSummary) => void | Promise<void>,
    snapshot: CostSummary,
  ): void {
    try {
      void Promise.resolve(handler(snapshot)).catch((error: unknown) =>
        console.error("[kernel] cost subscriber failed", error),
      );
    } catch (error) {
      console.error("[kernel] cost subscriber failed", error);
    }
  }
}
