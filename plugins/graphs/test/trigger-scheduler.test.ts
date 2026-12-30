import { z } from "@borg-agent/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { GraphTriggerScheduler } from "../src/trigger-scheduler";
import { createGraphHarness, linearDefinition } from "./harness";

const graph = linearDefinition({
  id: "clock", triggerKind: "schedule", triggerConfig: { everyMs: 5000 },
});
const timer = "trigger:clock";
const key = "trigger-schedules/clock";

describe("GraphTriggerScheduler", () => {
  it("coalesces missed ticks, rearms against its clock and rejects stale timers", async () => {
    let now = Date.parse("2026-02-01T00:00:00Z");
    const fixture = createGraphHarness();
    fixture.storedValues.set(key, {
      version: 1, definitionVersion: graph.version, everyMs: 5000,
      nextRunAt: "2026-01-01T00:00:00.000Z",
    });
    const deliver = vi.fn().mockResolvedValue(undefined);
    const scheduler = new GraphTriggerScheduler(fixture.context, deliver, () => now);
    await scheduler.arm(graph);
    const stale = fixture.scheduledTasks.get(timer)!;
    expect(stale.runAt).toBe(new Date(now).toISOString());
    await fixture.runScheduled(timer);
    expect(deliver).toHaveBeenCalledOnce();
    expect(fixture.scheduledTasks.get(timer)?.runAt).toBe(new Date(now + 5000).toISOString());
    await stale.callback(new AbortController().signal);
    expect(deliver).toHaveBeenCalledOnce();

    now += 1000;
    const current = fixture.scheduledTasks.get(timer)!;
    await scheduler.arm({ ...graph, version: "1.0.1" });
    expect(current.controller.signal.aborted).toBe(true);
    expect(fixture.scheduledTasks.get(timer)?.runAt).toBe(new Date(now + 5000).toISOString());
    await current.callback(new AbortController().signal);
    expect(deliver).toHaveBeenCalledOnce();
    await scheduler.dispose();
    expect(fixture.scheduledTasks.size).toBe(0);
  });

  it("never rearms when cancellation races an outstanding delivery", async () => {
    const fixture = createGraphHarness();
    let started!: (signal: AbortSignal) => void;
    const delivery = new Promise<AbortSignal>((resolve) => { started = resolve; });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const scheduler = new GraphTriggerScheduler(fixture.context, async ({ signal }) => {
      started(signal);
      await pending;
    });
    await scheduler.arm(graph);
    const fired = fixture.runScheduled(timer);
    const signal = await delivery;
    await scheduler.dispose();
    expect(signal.aborted).toBe(true);
    finish();
    await fired;
    expect(fixture.scheduledTasks.size).toBe(0);
  });

  it("disposes a subscription that arrives after cancellation and ignores subsequent events", async () => {
    const dispose = vi.fn();
    const deliver = vi.fn();
    let started!: () => void;
    const subscribed = new Promise<void>((resolve) => { started = resolve; });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    let fire!: () => void | Promise<void>;
    const fixture = createGraphHarness(undefined, {
      triggers: [{
        kind: "external", label: "Test", configSchema: z.object({}),
        subscribe: async (_config, trigger) => {
          fire = trigger;
          started();
          await pending;
          return { dispose };
        },
      }],
    });
    const scheduler = new GraphTriggerScheduler(fixture.context, deliver);
    const arming = scheduler.arm(linearDefinition({ id: "late", triggerKind: "external" }));
    await subscribed;
    await scheduler.cancel("late");
    finish();
    await arming;
    await fire();
    expect(dispose).toHaveBeenCalledOnce();
    expect(deliver).not.toHaveBeenCalled();
  });
});
