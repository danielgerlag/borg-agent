import { executionIdSchema } from "@borg-agent/contracts";
import { z } from "@borg-agent/plugin-sdk";
import type { GraphStepContribution } from "@borg-agent/plugin-sdk/capabilities";
import { graphDefinitionSchema, graphInstanceSchema, type GraphDefinition } from "./contract";
import { GRAPH_ENGINE_ID } from "./engine-id";

const edgeStateSchema = z.enum(["pending", "active", "inactive"]);
export type EdgeState = z.infer<typeof edgeStateSchema>;

const persistedDefinitionSchema = z
  .object({
    version: z.literal(1),
    definition: graphDefinitionSchema,
  })
  .strict();

export const persistedInstanceSchema = z
  .object({
    version: z.literal(2),
    instance: graphInstanceSchema,
    security: z
      .object({
        executionId: executionIdSchema,
      })
      .strict(),
    definition: graphDefinitionSchema,
    edgeStates: z.record(z.string(), edgeStateSchema),
    forcedNodes: z.array(z.string()),
    executionCount: z.number().int().nonnegative(),
    startAnnounced: z.boolean(),
    terminalAnnounced: z.boolean(),
    preservedAttemptNodes: z.array(z.string()),
    agentExecutionIds: z.record(z.string(), executionIdSchema),
    pendingClose: z
      .object({
        outcome: z.enum([
          "completed",
          "failed",
          "cancelled",
          "interrupted",
        ]),
        reason: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

export type InstanceRecord = z.infer<typeof persistedInstanceSchema>;

function requireVersion(value: unknown, kind: string, expected: number): void {
  const version = value && typeof value === "object" && "version" in value
    ? value.version : undefined;
  if (version !== expected) {
    throw new Error(`Unsupported graph ${kind} version ${String(version)} (expected ${expected})`);
  }
}

export function decodeDefinition(value: unknown): GraphDefinition {
  requireVersion(value, "definition", 1);
  return persistedDefinitionSchema.parse(value).definition;
}

export function decodeInstance(value: unknown, id: string): InstanceRecord {
  requireVersion(value, "instance", 2);
  const record = persistedInstanceSchema.parse(value);
  const { instance, definition } = record;
  const nodeIds = new Set(instance.nodeStates.map(({ nodeId }) => nodeId));
  if (
    instance.id !== id ||
    instance.graphId !== definition.id ||
    instance.definitionVersion !== definition.version ||
    instance.engineId !== GRAPH_ENGINE_ID || definition.engineId !== GRAPH_ENGINE_ID ||
    instance.nodeStates.length !== definition.nodes.length ||
    definition.nodes.some((node) => !nodeIds.has(node.id)) ||
    record.forcedNodes.some((nodeId) => !nodeIds.has(nodeId)) ||
    (record.pendingClose && (instance.status === "running" || instance.status === "waiting"))
  ) {
    throw new Error(`Persisted graph instance ${id} has an inconsistent snapshot`);
  }
  return record;
}

export type RecoveryPlan =
  | { kind: "terminal"; close: InstanceRecord["pendingClose"]; announce: boolean }
  | { kind: "interrupt"; nodeId: string }
  | {
      kind: "resume";
      delays: string[];
      retry: { nodeId: string; preserveAttempt: boolean }[];
    };

const resumable = new Set([
  "delay", "set_variable", "branch", "for_each", "end", "feedback_gate", "invoke_prompt",
]);

/** Decide before changing any node. One uncertain operation blocks the entire run. */
export function planRecovery(
  record: InstanceRecord,
  steps: readonly GraphStepContribution[],
): RecoveryPlan {
  const { instance, definition } = record;
  if (instance.status !== "running" && instance.status !== "waiting") {
    return {
      kind: "terminal",
      close: record.pendingClose,
      announce: instance.status !== "cancelled" && !record.terminalAnnounced,
    };
  }

  const plan: RecoveryPlan = { kind: "resume", retry: [], delays: [] };
  const nodes = new Map(definition.nodes.map((node) => [node.id, node]));
  for (const { nodeId, status, waitUntil } of instance.nodeStates) {
    if (status !== "running" && status !== "waiting") continue;
    const node = nodes.get(nodeId)!;
    if (node.kind === "delay" && status === "waiting" && waitUntil) {
      plan.delays.push(nodeId);
      continue;
    }
    const safeStep = steps.some(({ kind, type, replaySafe }) =>
      kind === node.kind && type === node.type && replaySafe === true);
    if (node.kind === "call_tool" || node.kind === "invoke_agent" ||
        (node.type !== "trigger" && !resumable.has(node.kind) && !safeStep)) {
      return { kind: "interrupt", nodeId };
    }
    // The model journal deduplicates using the original operation/attempt key.
    plan.retry.push({ nodeId, preserveAttempt: node.kind === "invoke_prompt" });
  }
  return plan;
}
