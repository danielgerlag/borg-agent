import { describe, expect, it } from "vitest";
import { z } from "@borg-agent/plugin-sdk";
import { decodeInstance, planRecovery } from "../src/recovery";
import { linearDefinition } from "./harness";

function checkpoint(taskKind: string) {
  const definition = linearDefinition({ id: "restore", taskKind });
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  return decodeInstance({
    version: 2,
    definition,
    security: { executionId: crypto.randomUUID() },
    instance: {
      id,
      graphId: definition.id,
      graphName: definition.name,
      definitionVersion: definition.version,
      engineId: definition.engineId,
      mode: definition.mode,
      trigger: "manual",
      status: "waiting",
      input: {},
      variables: {},
      createdAt: now,
      updatedAt: now,
      nodeStates: [
        { nodeId: "start", status: "completed", attempts: 1 },
        { nodeId: "work", status: "waiting", attempts: 1 },
        { nodeId: "end", status: "pending", attempts: 0 },
      ],
    },
    executionCount: 2,
    startAnnounced: true,
    terminalAnnounced: false,
    preservedAttemptNodes: [],
    agentExecutionIds: {},
    forcedNodes: [],
    edgeStates: { "start-work": "active", "work-end": "pending" },
  }, id);
}

describe("graph recovery decisions", () => {
  it.each(["call_tool", "invoke_agent", "third_party"])("blocks an uncertain %s even when waiting", (kind) => {
    const record = checkpoint(kind);
    const before = structuredClone(record);
    expect(planRecovery(record, [])).toEqual({ kind: "interrupt", nodeId: "work" });
    expect(record).toEqual(before);
  });

  it("keeps prompt attempts and requires explicit replay safety for extensions", () => {
    expect(planRecovery(checkpoint("invoke_prompt"), [])).toEqual({
      kind: "resume", delays: [], retry: [{ nodeId: "work", preserveAttempt: true }],
    });
    expect(planRecovery(checkpoint("custom"), [{
      type: "task", kind: "custom", label: "Custom", configSchema: z.object({}),
      replaySafe: true, execute: () => null,
    }])).toEqual({
      kind: "resume", delays: [], retry: [{ nodeId: "work", preserveAttempt: false }],
    });
  });

  it("rejects mismatched and unknown records before planning", () => {
    const record = checkpoint("call_tool");
    expect(() => decodeInstance(record, crypto.randomUUID())).toThrow(/inconsistent snapshot/);
    expect(() => decodeInstance({ ...record, version: 3 }, record.instance.id))
      .toThrow(/Unsupported graph instance version 3/);
    record.instance.nodeStates.splice(1, 1);
    expect(() => decodeInstance(record, record.instance.id)).toThrow(/inconsistent snapshot/);
  });
});
