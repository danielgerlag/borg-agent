import type { LlmProviderContribution } from "@borg-agent/plugin-sdk";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LoopEvent, LoopStartInput } from "@borg-agent/contracts";
import { describe, expect, it, vi } from "vitest";
import { CostLedger } from "../../../plugins/usage/src/cost-ledger";
import { CommandEventBus, LoopManager, PluginManager, WorkspaceService } from "../src";
import { LoopRetention } from "../src/loop-retention";
import { createSecurityRuntime } from "./security-runtime";

const owner = "test.chat";

function input(prompt: string, sessionId?: string): LoopStartInput {
  const id = randomUUID();
  return {
    prompt,
    sessionId,
    security: {
      kind: "root", subject: { kind: "retention", id }, classification: "internal",
      provenance: { kind: "plugin", id: owner }, operationPrefix: "retention/" + id,
    },
  };
}

function usage(runId: string) {
  return {
    runId, inputTokens: 3, outputTokens: 2, amount: 1, currency: "USD",
    correlationId: randomUUID(), providerId: "test.model", modelId: "small",
  };
}

describe("loop retention", () => {
  it("evicts completed answers and replays only the newest terminal events", async () => {
    const { models, executions, tools } = createSecurityRuntime();
    const loops = new LoopManager(models, executions, tools, {
      retention: { maxCompletedRuns: 4, maxEvents: 2 },
    });
    models.registerProvider("test.model", {
      id: "test.model",
      models: ["small"],
      egress: { kind: "remote", capacity: "internal", destination: "https://example.invalid/model" },
      async complete(_request, permit) {
        await permit.commit();
        return { content: "answer", usage: { inputTokens: 1, outputTokens: 1 } };
      },
    } satisfies LlmProviderContribution);
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      const run = await loops.start(input("short " + i), owner);
      ids.push(run.id);
      await new Promise<void>((resolve) => {
        const subscription = loops.subscribeRun(run.id, owner, (event) => {
          if (event.type === "final" || event.type === "failed") {
            void subscription.dispose();
            resolve();
          }
        });
      });
      await loops.cancelOwned(owner);
      expect(loops.get(run.id)?.output).toBe("answer");
    }
    expect(loops.list().map(({ id }) => id).sort()).toEqual(ids.slice(-4).sort());
    const replayed: LoopEvent[] = [];
    loops.subscribeRun(ids.at(-1)!, owner, (event) => { replayed.push(event); });
    await loops.shutdown();
    expect(replayed).toMatchObject([{ type: "state", status: "completed" }, { type: "final" }]);
  });

  it("keeps a bounded FIFO of finalized runs while cancelled work drains", async () => {
    const { models, executions, tools } = createSecurityRuntime();
    const loops = new LoopManager(models, executions, tools, {
      retention: { maxCompletedRuns: 3, maxCompletedBytes: 2048 },
    });
    const bind = executions.bind.bind(executions);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(executions, "bind").mockImplementationOnce(async (...args) => {
      await gate;
      return bind(...args);
    });
    const delayed = await loops.start(input("delayed"), "test.slow");
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      const run = await loops.start(input("short"), owner);
      ids.push(run.id);
      loops.cancel(run.id);
      if (i === 50) loops.cancel(delayed.id);
      await loops.cancelOwned(owner);
      expect(loops.list(owner).length).toBeLessThanOrEqual(3);
      expect(loops.get(delayed.id)?.status).toBe(i < 50 ? "running" : "cancelled");
    }
    expect(loops.get(ids[0]!)).toBeUndefined();
    expect(() => loops.subscribeRun(ids[0]!, owner, vi.fn())).toThrow(/unavailable/);
    for (const id of ids.slice(-3)) expect(loops.get(id)?.status).toBe("cancelled");
    release();
    await loops.cancelOwned("test.slow");
    expect(loops.list()).toHaveLength(3);
    expect(loops.get(delayed.id)?.status).toBe("cancelled");

    const huge = await loops.start(input("🌊".repeat(600)), owner);
    const live = vi.fn();
    loops.subscribeRun(huge.id, owner, live);
    loops.cancel(huge.id);
    await loops.cancelOwned(owner);
    expect(live).toHaveBeenCalledWith(expect.objectContaining({ status: "cancelled" }));
    expect(loops.get(huge.id)).toBeUndefined();
    expect(loops.list()).toHaveLength(3);
    await loops.shutdown();
  });

  it("enforces the combined snapshot byte budget and forgets pending session state on finalization", async () => {
    const { models, executions, tools } = createSecurityRuntime();
    const directory = await mkdtemp(path.join(tmpdir(), "loop-retention-"));
    const workspaces = new WorkspaceService(directory);
    const session = randomUUID();
    workspaces.allocate(owner, session);
    const loops = new LoopManager(models, executions, tools, {
      workspaces, retention: { maxCompletedBytes: 1400 },
    });
    try {
      for (let i = 0; i < 4; i++) {
        const run = await loops.start(input("🌊".repeat(130)), owner);
        loops.cancel(run.id);
        await loops.cancelOwned(owner);
      }
      expect(loops.list(owner)).toHaveLength(1);
      const pending = await loops.start(input("pending", session), owner);
      loops.cancel(pending.id);
      loops.forgetSession(owner, session);
      expect(loops.get(pending.id)?.status).toBe("cancelled");
      await loops.cancelOwned(owner);
      expect(loops.get(pending.id)).toBeUndefined();
      expect(loops.list(owner)).toHaveLength(1);
    } finally {
      await loops.shutdown();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("bounds replay across runs and drops earlier events when skipping an oversized payload", () => {
    const event = (runId: string, token: string): LoopEvent => ({
      type: "model_token", token, timestamp: new Date().toISOString(), runId,
    });
    const runs = [randomUUID(), randomUUID()];
    const retention = new LoopRetention({ maxEvents: 3, maxEventBytes: 1024 }, vi.fn());
    for (let i = 0; i < 500; i++) retention.append(event(runs[i % 2]!, String(i)));
    expect([...retention.history(runs[0]!)]).toMatchObject([{ token: "498" }]);
    expect([...retention.history(runs[1]!)]).toMatchObject([{ token: "497" }, { token: "499" }]);
    retention.append(event(runs[0]!, "🌊".repeat(500)));
    retention.append(event(runs[0]!, "after"));
    expect([...retention.history(runs[0]!)]).toMatchObject([{ token: "after" }]);
    for (const id of runs) retention.append(event(id, "x".repeat(500)));
    expect([...retention.history(runs[0]!)]).toHaveLength(0);
    expect([...retention.history(runs[1]!)]).toHaveLength(1);
  });

  it("retains a replay suffix, restores late usage and forgets deleted workspaces by owner", async () => {
    const { models, executions, tools } = createSecurityRuntime();
    const directory = await mkdtemp(path.join(tmpdir(), "loop-retention-"));
    const workspaces = new WorkspaceService(directory);
    const loops = new LoopManager(models, executions, tools, { workspaces, retention: { maxEvents: 2 } });
    const plugins = new PluginManager(new CommandEventBus(), "0.1.0", { loops, workspaces });
    const sessionId = randomUUID();
    const manifest = {
      id: owner, main: owner + "/main", version: "0.1.0", engines: { borg: "^0.1.0" },
      contributes: {}, permissions: ["workspace.manage"],
    };
    let release!: () => Promise<void>;
    try {
      await plugins.activate({
        manifest,
        loadMain: async () => ({
          ...manifest,
          activate(context) {
            const workspace = context.capability("borg.workspace", "^1");
            workspace.allocate(sessionId);
            release = () => workspace.release(sessionId);
          },
        }),
      });
      workspaces.allocate("test.other", sessionId);
      const other = await loops.start(input("keep", sessionId), "test.other");
      loops.cancel(other.id);
      const run = await loops.start(input("delete", sessionId), owner);
      loops.cancel(run.id);
      await Promise.all([loops.cancelOwned(owner), loops.cancelOwned("test.other")]);
      const costs = new CostLedger({ maxRecords: 0, maxRunTotals: 1 });
      costs.subscribeRuns((event) => loops.reportUsage(event), (id) => loops.get(id));
      costs.record(usage(run.id));
      costs.record(usage(other.id));
      costs.record(usage(run.id));
      expect(loops.get(run.id)).toMatchObject({ status: "cancelled", inputTokens: 6, costsByCurrency: { USD: 2 } });
      const replayed: LoopEvent[] = [];
      loops.subscribeRun(run.id, owner, (event) => { replayed.push(event); });
      await loops.cancelOwned(owner);
      expect(replayed).toMatchObject([{ type: "usage", inputTokens: 6 }]);
      await release();
      costs.record(usage(run.id));
      expect(loops.get(run.id)).toBeUndefined();
      expect(loops.get(other.id)?.inputTokens).toBe(3);
      expect(replayed).toHaveLength(1);
      expect(costs.summary().inputTokens).toBe(12);
    } finally {
      await loops.shutdown();
      await plugins.deactivateAll();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
