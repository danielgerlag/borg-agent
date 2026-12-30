import type { GraphStepContribution, GraphTriggerContribution } from "@borg-agent/plugin-sdk/capabilities";
import {
  graphDefinitionSchema,
  type GraphDefinition,
  type GraphNode,
  type GraphNodeState,
} from "./contract";
import { GRAPH_ENGINE_ID } from "./engine-id";

type GraphJson = Exclude<GraphNodeState["output"], undefined>;

export function isJsonObject(value: unknown): value is Record<string, GraphJson> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isExpression(value: string): boolean {
  return /^\$(?:input|vars|steps)(?:\.|$)/.test(value.trim());
}

export function requireString(
  config: Record<string, GraphJson>,
  keys: readonly string[],
  label: string,
): string {
  for (const key of keys) {
    const value = config[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  throw new Error(`${label} is required`);
}

export function optionalString(
  config: Record<string, GraphJson>,
  key: string,
): string | undefined {
  const value = config[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${key} must be a non-empty string`);
  }
  return value;
}

function jsonEquals(left: GraphJson, right: GraphJson): boolean {
  if (left === right) {
    return true;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((item, index) => jsonEquals(item, right[index]!))
    );
  }
  if (isJsonObject(left) && isJsonObject(right)) {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        (key, index) =>
          key === rightKeys[index] &&
          jsonEquals(left[key]!, right[key]!),
      )
    );
  }
  return false;
}

export function assertJsonSchema(
  value: GraphJson,
  schema: Record<string, GraphJson>,
  label: string,
  enforceRequired = true,
): void {
  if (Object.keys(schema).length === 0) {
    return;
  }
  const expectedType = schema.type;
  const validType =
    expectedType === undefined ||
    (expectedType === "object" && isJsonObject(value)) ||
    (expectedType === "array" && Array.isArray(value)) ||
    (expectedType === "string" && typeof value === "string") ||
    (expectedType === "number" &&
      typeof value === "number" &&
      Number.isFinite(value)) ||
    (expectedType === "integer" &&
      typeof value === "number" &&
      Number.isInteger(value)) ||
    (expectedType === "boolean" && typeof value === "boolean") ||
    (expectedType === "null" && value === null);
  if (!validType) {
    throw new Error(`${label} must be ${String(expectedType)}`);
  }
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((candidate) => jsonEquals(candidate, value))
  ) {
    throw new Error(`${label} is not one of the allowed values`);
  }
  if (isJsonObject(value)) {
    const required = schema.required;
    if (
      enforceRequired &&
      Array.isArray(required) &&
      required.every((item) => typeof item === "string")
    ) {
      for (const key of required) {
        if (!Object.hasOwn(value, key)) {
          throw new Error(`${label}.${key} is required`);
        }
      }
    }
    const properties = schema.properties;
    for (const [key, propertyValue] of Object.entries(value)) {
      const propertySchema = isJsonObject(properties)
        ? properties[key]
        : undefined;
      if (isJsonObject(propertySchema)) {
        assertJsonSchema(
          propertyValue,
          propertySchema,
          `${label}.${key}`,
        );
      } else if (schema.additionalProperties === false) {
        throw new Error(`${label}.${key} is not allowed`);
      }
    }
  }
  if (Array.isArray(value) && isJsonObject(schema.items)) {
    value.forEach((item, index) =>
      assertJsonSchema(item, schema.items as Record<string, GraphJson>, `${label}[${index}]`),
    );
  }
}

export function requireNumber(
  config: Record<string, GraphJson>,
  keys: readonly string[],
  label: string,
): number {
  for (const key of keys) {
    const value = config[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  throw new Error(`${label} is required`);
}

export function compareVersions(left: string, right: string): number {
  const parse = (version: string): { core: number[]; prerelease: string[] } => {
    const buildIndex = version.indexOf("+");
    const withoutBuild =
      buildIndex >= 0 ? version.slice(0, buildIndex) : version;
    const prereleaseIndex = withoutBuild.indexOf("-");
    const core =
      prereleaseIndex >= 0
        ? withoutBuild.slice(0, prereleaseIndex)
        : withoutBuild;
    const prerelease =
      prereleaseIndex >= 0 ? withoutBuild.slice(prereleaseIndex + 1) : "";
    return {
      core: core.split(".").map((part) => Number(part)),
      prerelease: prerelease.length > 0 ? prerelease.split(".") : [],
    };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0);
    if (difference !== 0) {
      return Math.sign(difference);
    }
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length
      ? 0
      : a.prerelease.length === 0
        ? 1
        : -1;
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === undefined || rightPart === undefined) {
      return leftPart === rightPart ? 0 : leftPart === undefined ? -1 : 1;
    }
    if (leftPart === rightPart) {
      continue;
    }
    const leftNumber = /^\d+$/.test(leftPart) ? Number(leftPart) : undefined;
    const rightNumber = /^\d+$/.test(rightPart) ? Number(rightPart) : undefined;
    if (leftNumber !== undefined && rightNumber !== undefined) {
      return Math.sign(leftNumber - rightNumber);
    }
    if (leftNumber !== undefined || rightNumber !== undefined) {
      return leftNumber !== undefined ? -1 : 1;
    }
    return leftPart.localeCompare(rightPart);
  }
  return 0;
}

export function nextPatchVersion(version: string): string {
  const [core = "0.0.0"] = version.split(/[+-]/, 1);
  const [major = "0", minor = "0", patch = "0"] = core.split(".");
  return `${major}.${minor}.${Number(patch) + 1}`;
}

function validateNodeConfig(node: GraphNode): void {
  const config = node.config;
  switch (node.kind) {
    case "manual":
      return;
    case "schedule": {
      const everyMs = config.everyMs;
      if (
        typeof everyMs !== "number" ||
        !Number.isInteger(everyMs) ||
        everyMs < 1_000
      ) {
        throw new Error(
          `Schedule trigger ${node.id} requires integer config.everyMs >= 1000`,
        );
      }
      return;
    }
    case "incoming_message": {
      const bindings = ["channelId", "adapterId", "destinationId"] as const;
      for (const binding of bindings) {
        const value = config[binding];
        if (
          value !== undefined &&
          (typeof value !== "string" || value.trim().length === 0)
        ) {
          throw new Error(
            `Incoming-message trigger ${node.id} has an invalid ${binding}`,
          );
        }
      }
      if (bindings.every((binding) => config[binding] === undefined)) {
        throw new Error(
          `Incoming-message trigger ${node.id} requires a channel binding`,
        );
      }
      return;
    }
    case "call_tool":
      requireString(config, ["toolId"], `Tool ID for ${node.id}`);
      return;
    case "invoke_agent":
      requireString(config, ["prompt", "task"], `Agent prompt for ${node.id}`);
      optionalString(config, "personaId");
      return;
    case "delay": {
      const value = config.durationMs ?? config.ms;
      if (
        !(
          (typeof value === "number" &&
            Number.isInteger(value) &&
            value >= 0) ||
          (typeof value === "string" && isExpression(value))
        )
      ) {
        throw new Error(
          `Delay step ${node.id} requires non-negative config.durationMs`,
        );
      }
      return;
    }
    case "set_variable": {
      const values = config.values ?? config.variables;
      if (values !== undefined) {
        if (!isJsonObject(values)) {
          throw new Error(`Variable map for ${node.id} must be an object`);
        }
        return;
      }
      requireString(
        config,
        ["name", "variable"],
        `Variable name for ${node.id}`,
      );
      if (!Object.hasOwn(config, "value")) {
        throw new Error(`Variable value for ${node.id} is required`);
      }
      return;
    }
    case "invoke_prompt":
      requireString(config, ["prompt"], `Prompt for ${node.id}`);
      return;
    case "feedback_gate": {
      requireString(config, ["prompt"], `Feedback prompt for ${node.id}`);
      const form = config.form;
      if (
        form !== undefined &&
        form !== "text" &&
        form !== "confirm" &&
        form !== "choice" &&
        !(typeof form === "string" && isExpression(form))
      ) {
        throw new Error(`Feedback form for ${node.id} is invalid`);
      }
      if (form === "choice" && !Array.isArray(config.choices)) {
        throw new Error(`Choice feedback ${node.id} requires choices`);
      }
      return;
    }
    case "branch":
      if (!Object.hasOwn(config, "condition")) {
        throw new Error(`Branch ${node.id} requires config.condition`);
      }
      return;
    case "for_each":
      if (!Object.hasOwn(config, "items")) {
        throw new Error(`For-each ${node.id} requires config.items`);
      }
      requireString(
        config,
        ["itemVariable"],
        `Item variable for ${node.id}`,
      );
      return;
    case "end":
      return;
    default:
      throw new Error(`Graph node ${node.id} uses unsupported kind ${node.kind}`);
  }
}

export function validateGraphDefinition(
  candidate: unknown,
  extensions?: {
    readonly steps?: readonly GraphStepContribution[];
    readonly triggers?: readonly GraphTriggerContribution[];
  },
): GraphDefinition {
  const definition = graphDefinitionSchema.parse(candidate);
  if (definition.engineId !== GRAPH_ENGINE_ID) {
    throw new Error(
      `Graph ${definition.id} requires unavailable engine ${definition.engineId}`,
    );
  }

  const allowedKinds: Record<GraphNode["type"], ReadonlySet<string>> = {
    trigger: new Set([
      "manual",
      "schedule",
      "incoming_message",
      ...(extensions?.triggers?.map(({ kind }) => kind) ?? []),
    ]),
    task: new Set([
      "call_tool",
      "invoke_agent",
      "delay",
      "set_variable",
      "invoke_prompt",
      "feedback_gate",
      ...(extensions?.steps
        ?.filter(({ type }) => type === "task")
        .map(({ kind }) => kind) ?? []),
    ]),
    control: new Set([
      "branch",
      "for_each",
      "end",
      ...(extensions?.steps
        ?.filter(({ type }) => type === "control")
        .map(({ kind }) => kind) ?? []),
    ]),
  };
  const nodes = new Map(definition.nodes.map((node) => [node.id, node]));
  const triggers = definition.nodes.filter((node) => node.type === "trigger");
  const ends = definition.nodes.filter(
    (node) => node.type === "control" && node.kind === "end",
  );
  const gotoTargets = new Set<string>();
  if (triggers.length !== 1) {
    throw new Error(`Graph ${definition.id} must contain exactly one trigger`);
  }
  if (ends.length !== 1) {
    throw new Error(`Graph ${definition.id} must contain exactly one end node`);
  }

  for (const node of definition.nodes) {
    if (!allowedKinds[node.type].has(node.kind)) {
      throw new Error(
        `Graph node ${node.id} has invalid ${node.type} kind ${node.kind}`,
      );
    }
    const external =
      node.type === "trigger"
        ? extensions?.triggers?.find(({ kind }) => kind === node.kind)
        : extensions?.steps?.find(
            ({ kind, type }) => kind === node.kind && type === node.type,
          );
    if (external) {
      const parsed = external.configSchema.safeParse(node.config);
      if (!parsed.success) {
        throw new Error(
          `Graph node ${node.id} has invalid ${node.kind} configuration`,
          { cause: parsed.error },
        );
      }
    } else {
      validateNodeConfig(node);
    }
    if (node.onError.action === "goto") {
      const target = nodes.get(node.onError.nodeId);
      if (!target) {
        throw new Error(
          `Graph node ${node.id} has an unknown goto target ${node.onError.nodeId}`,
        );
      }
      if (target.type === "trigger") {
        throw new Error(
          `Graph node ${node.id} cannot goto trigger ${node.onError.nodeId}`,
        );
      }
      gotoTargets.add(node.onError.nodeId);
    }
  }

  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const node of definition.nodes) {
    outgoing.set(node.id, []);
    incoming.set(node.id, []);
  }
  for (const edge of definition.edges) {
    outgoing.get(edge.source)!.push(edge.target);
    incoming.get(edge.target)!.push(edge.source);
    const source = nodes.get(edge.source)!;
    if (
      source.kind === "branch" &&
      edge.sourceHandle !== undefined &&
      edge.sourceHandle !== "true" &&
      edge.sourceHandle !== "false"
    ) {
      throw new Error(
        `Branch edge ${edge.id} must use sourceHandle true or false`,
      );
    }
  }

  const trigger = triggers[0]!;
  const end = ends[0]!;
  if (incoming.get(trigger.id)!.length > 0) {
    throw new Error(`Trigger ${trigger.id} cannot have incoming edges`);
  }
  if (outgoing.get(end.id)!.length > 0) {
    throw new Error(`End node ${end.id} cannot have outgoing edges`);
  }
  for (const node of definition.nodes) {
    if (
      node.id !== trigger.id &&
      incoming.get(node.id)!.length === 0 &&
      !gotoTargets.has(node.id)
    ) {
      throw new Error(`Graph node ${node.id} has no incoming edge`);
    }
    if (node.id !== end.id && outgoing.get(node.id)!.length === 0) {
      throw new Error(`Graph node ${node.id} has no outgoing edge`);
    }
  }

  const reachable = new Set<string>();
  const visit = (nodeId: string): void => {
    if (reachable.has(nodeId)) {
      return;
    }
    reachable.add(nodeId);
    for (const target of outgoing.get(nodeId) ?? []) {
      visit(target);
    }
  };
  visit(trigger.id);
  for (const target of gotoTargets) {
    visit(target);
  }
  const unreachable = definition.nodes.filter((node) => !reachable.has(node.id));
  if (unreachable.length > 0) {
    throw new Error(
      `Graph ${definition.id} has unreachable nodes: ${unreachable
        .map(({ id }) => id)
        .join(", ")}`,
    );
  }

  const canReachEnd = new Set<string>();
  const visitReverse = (nodeId: string): void => {
    if (canReachEnd.has(nodeId)) {
      return;
    }
    canReachEnd.add(nodeId);
    for (const source of incoming.get(nodeId) ?? []) {
      visitReverse(source);
    }
  };
  visitReverse(end.id);
  const deadEnds = definition.nodes.filter((node) => !canReachEnd.has(node.id));
  if (deadEnds.length > 0) {
    throw new Error(
      `Graph ${definition.id} has nodes that cannot reach end: ${deadEnds
        .map(({ id }) => id)
        .join(", ")}`,
    );
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const assertAcyclic = (nodeId: string): void => {
    if (visiting.has(nodeId)) {
      throw new Error(`Graph ${definition.id} contains a cycle at ${nodeId}`);
    }
    if (visited.has(nodeId)) {
      return;
    }
    visiting.add(nodeId);
    for (const target of outgoing.get(nodeId) ?? []) {
      assertAcyclic(target);
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
  };
  assertAcyclic(trigger.id);
  for (const target of gotoTargets) {
    assertAcyclic(target);
  }

  return definition;
}
