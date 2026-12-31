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

type RunProjection = Omit<RunUsage, "runId">;
type RunLookup = (id: string) => RunProjection | undefined;

const empty: CostSummary = Object.freeze({
  inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0,
  amountsByCurrency: Object.freeze({}),
});

function add(previous: CostSummary, usage: UsageRecord): CostSummary {
  const amounts = previous.amountsByCurrency;
  const currency = usage.currency;
  const summary = costSummarySchema.parse({
    inputTokens: previous.inputTokens + usage.inputTokens,
    outputTokens: previous.outputTokens + usage.outputTokens,
    cachedInputTokens: previous.cachedInputTokens + (usage.cachedInputTokens ?? 0),
    cacheWriteTokens: previous.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
    amountsByCurrency: currency !== undefined && usage.amount !== undefined
      ? { ...amounts, [currency]: (Object.hasOwn(amounts, currency) ? amounts[currency]! : 0) + usage.amount }
      : amounts,
  });
  Object.freeze(summary.amountsByCurrency);
  return Object.freeze(summary);
}

export class CostLedger {
  readonly #runListeners = new Map<(event: RunUsage) => void, RunLookup | undefined>();
  readonly #runTotals = new Map<string, CostSummary>();
  readonly #records = new Map<CostRecord, number>();
  readonly #maxRecords: number;
  readonly #maxRecordBytes: number;
  readonly #maxRunTotals: number;
  #recordBytes = 0;
  #total: CostSummary = empty;
  readonly #subscribers = new Map<
    symbol,
    (summary: CostSummary) => void | Promise<void>
  >();

  constructor(limits: {
    readonly maxRecords?: number;
    readonly maxRecordBytes?: number;
    readonly maxRunTotals?: number;
  } = {}) {
    this.#maxRecords = limits.maxRecords ?? 2048;
    this.#maxRecordBytes = limits.maxRecordBytes ?? 2 * 1024 * 1024;
    this.#maxRunTotals = limits.maxRunTotals ?? 4096;
    for (const value of [this.#maxRecords, this.#maxRecordBytes, this.#maxRunTotals]) {
      if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Invalid usage retention limit");
    }
  }

  /** A retained loop snapshot can restore totals evicted from the recent-run cache. */
  subscribeRuns(listener: (event: RunUsage) => void, lookup?: RunLookup): Disposable {
    this.#runListeners.set(listener, lookup);
    return { dispose: () => { this.#runListeners.delete(listener); } };
  }

  record(candidate: unknown): CostRecord {
    const usage = usageRecordSchema.parse(candidate);
    const record: CostRecord = Object.freeze({
      ...usage,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    });
    const total = add(this.#total, usage);
    const run = usage.runId ? add(this.summary(usage.runId), usage) : undefined;
    this.#total = total;
    if (usage.runId && run) {
      this.#runTotals.delete(usage.runId);
      this.#runTotals.set(usage.runId, run);
      if (this.#runTotals.size > this.#maxRunTotals) {
        this.#runTotals.delete(this.#runTotals.keys().next().value!);
      }
    }
    const bytes = Buffer.byteLength(JSON.stringify(record));
    if (bytes <= this.#maxRecordBytes && this.#maxRecords > 0) {
      this.#records.set(record, bytes);
      this.#recordBytes += bytes;
      while (this.#records.size > this.#maxRecords || this.#recordBytes > this.#maxRecordBytes) {
        const [oldest, size] = this.#records.entries().next().value!;
        this.#records.delete(oldest);
        this.#recordBytes -= size;
      }
    }
    this.#publish();
    if (usage.runId && run) {
      const { amountsByCurrency, ...tokens } = run;
      const event = { runId: usage.runId, ...tokens, costsByCurrency: amountsByCurrency };
      for (const listener of this.#runListeners.keys()) listener(event);
    }
    return record;
  }

  list(runId?: string): readonly CostRecord[] {
    return [...this.#records.keys()].filter(
      (record) => runId === undefined || record.runId === runId,
    );
  }

  summary(runId?: string): CostSummary {
    if (runId === undefined) return this.#total;
    const cached = this.#runTotals.get(runId);
    if (cached) return cached;
    for (const lookup of this.#runListeners.values()) {
      const run = lookup?.(runId);
      if (run) return {
        inputTokens: run.inputTokens, outputTokens: run.outputTokens,
        cachedInputTokens: run.cachedInputTokens, cacheWriteTokens: run.cacheWriteTokens,
        amountsByCurrency: run.costsByCurrency,
      };
    }
    return empty;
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
