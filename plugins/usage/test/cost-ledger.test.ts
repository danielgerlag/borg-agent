import { describe, expect, it, vi } from "vitest";
import { CostLedger } from "../src/cost-ledger";

function usage(i: number) {
  return {
    providerId: "test.provider", modelId: "test", runId: "run-" + (i % 37),
    correlationId: String(i), inputTokens: 5 + i % 9, outputTokens: i % 4,
    cachedInputTokens: 2, cacheWriteTokens: i % 2,
    currency: i % 2 ? "USD" : "EUR", amount: (i % 5) / 4,
  };
}

function reference(records: ReturnType<typeof usage>[]) {
  const amountsByCurrency: Record<string, number> = {};
  for (const { amount, currency } of records) {
    amountsByCurrency[currency] = (amountsByCurrency[currency] ?? 0) + amount;
  }
  return {
    amountsByCurrency,
    inputTokens: records.reduce((n, row) => n + row.inputTokens, 0),
    outputTokens: records.reduce((n, row) => n + row.outputTokens, 0),
    cachedInputTokens: records.reduce((n, row) => n + row.cachedInputTokens, 0),
    cacheWriteTokens: records.reduce((n, row) => n + row.cacheWriteTokens, 0),
  };
}

describe("incremental usage ledger", () => {
  it("matches independent totals after detail eviction without rescanning stored records", () => {
    const ledger = new CostLedger({ maxRecords: 8 });
    const records = Array.from({ length: 6000 }, (_, i) => usage(i));
    const list = vi.spyOn(ledger, "list");
    const events = vi.fn();
    ledger.subscribeRuns(events);
    for (const row of records) ledger.record(row);
    expect(ledger.summary()).toEqual(reference(records));
    for (const runId of new Set(records.map((row) => row.runId))) {
      expect(ledger.totalForRun(runId)).toEqual(reference(records.filter((row) => row.runId === runId)));
    }
    expect(events).toHaveBeenCalledTimes(records.length);
    expect(list).not.toHaveBeenCalled();
    expect(ledger.list().map((row) => row.correlationId)).toEqual(records.slice(-8).map((row) => row.correlationId));
  });

  it("bounds bytes and recent run totals independently while preserving lifetime currencies", () => {
    const ledger = new CostLedger({ maxRunTotals: 3, maxRecordBytes: 1000 });
    const records = Array.from({ length: 2000 }, (_, i) => ({ ...usage(i), runId: "unique-" + i }));
    for (const row of records) ledger.record(row);
    expect(ledger.list().reduce((n, row) => n + Buffer.byteLength(JSON.stringify(row)), 0)).toBeLessThanOrEqual(1000);
    expect(ledger.totalForRun("unique-0").inputTokens).toBe(0);
    expect(ledger.summary()).toEqual(reference(records));
    const late = { ...usage(0), runId: "unique-0", correlationId: "🌊".repeat(1000) };
    ledger.record(late);
    expect(ledger.list("unique-0")).toEqual([]);
    expect(ledger.summary()).toEqual(reference([...records, late]));
  });
});
