import { satisfiesBorgEngine } from "./engine-range";
export { isSemanticVersion, isValidBorgEngineRange, satisfiesBorgEngine } from "./engine-range";
import type {
  BusEnvelope,
  CommandDefinition,
  CommandInput,
  CommandOutput,
  DynamicToolDefinition,
  EventDefinition,
  EventPayload,
  ExecutionId,
  FeedbackAnswer,
  LoopEvent,
  LoopRunSnapshot,
  LoopStartInput,
  ModelCompletionRequest,
  ModelCompletionResult,
  ModelGatewayRequest,
  ModelOperationKey,
  ModelUsage,
  ParentExecutionGrant,
  ProviderEgress,
  ReleasedModelCompletion,
  ToolApproval,
  ToolSecurityMetadata,
  WorkspaceFile,
  WorkspacePreview,
} from "@borg-agent/contracts";
import type {
  PluginCapabilities,
} from "./capabilities";
import { z } from "zod";

export { z } from "zod";
export type {
  ChannelAttachmentHandle,
  ChannelCapacity,
  DataClassification,
  DynamicToolDefinition,
  ExecutionCloseInput,
  ExecutionId,
  ExecutionObservationInput,
  ExecutionSecuritySummary,
  ExecutionSubject,
  ModelCompletionRequest,
  ModelCompletionResult,
  ModelGatewayRequest,
  ModelMessage,
  ModelContentPart,
  ModelGenerationSettings,
  ModelReasoningBlock,
  ModelOperationKey,
  ModelToolCall,
  ModelUsage,
  ParentExecutionGrant,
  ProviderEgress,
  PromptScanAction,
  PromptScanFinding,
  PromptScanStage,
  ReleasedModelCompletion,
  ToolApproval,
  ToolSecurityMetadata,
  WorkspaceImportResult,
  WorkspacePreview,
} from "@borg-agent/contracts";

export interface Disposable {
  dispose(): void | Promise<void>;
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  | JsonPrimitive
  | { readonly [key: string]: JsonValue }
  | readonly JsonValue[];

/** Read up to limit entries in UTF-8 key order, excluding the last key of the previous page. */
export interface StorePage {
  readonly limit: number;
  readonly after?: string;
}

export interface StoreEntry {
  readonly key: string;
  readonly value: JsonValue;
}

export type StoreTransactionOperation =
  | {
      readonly type: "set";
      readonly key: string;
      readonly value: JsonValue;
    }
  | {
      readonly type: "delete";
      readonly key: string;
    };

export interface PluginConfig {
  get(): Promise<Readonly<Record<string, unknown>>>;
  update(
    patch: Readonly<Record<string, unknown>>,
  ): Promise<Readonly<Record<string, unknown>>>;
  watch(
    handler: (config: Readonly<Record<string, unknown>>) => void | Promise<void>,
  ): Disposable;
}

export interface PluginStore {
  get(key: string): Promise<JsonValue | undefined>;
  set(key: string, value: JsonValue): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string, page?: StorePage): Promise<readonly StoreEntry[]>;
  transaction(operations: readonly StoreTransactionOperation[]): Promise<void>;
}

export interface PluginSecrets {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  has(key: string): Promise<boolean>;
}

export interface ToolExecutionContext {
  readonly toolCallId: string;
  readonly runId?: string | undefined;
  readonly executionId?: ExecutionId | undefined;
  readonly parentExecutionGrant?: ParentExecutionGrant | undefined;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly signal: AbortSignal;
}

export interface ToolContribution<
  TInput extends z.ZodType = z.ZodType,
  TOutput extends z.ZodType = z.ZodType,
> {
  readonly id: string;
  readonly description: string;
  readonly input: TInput;
  readonly output: TOutput;
  readonly approval: ToolApproval;
  readonly sideEffect: boolean;
  readonly security?: ToolSecurityMetadata | undefined;
  execute(
    input: z.output<TInput>,
    context: ToolExecutionContext,
  ): z.input<TOutput> | Promise<z.input<TOutput>>;
}

export function defineTool<
  const TInput extends z.ZodType,
  const TOutput extends z.ZodType,
>(
  tool: ToolContribution<TInput, TOutput>,
): ToolContribution<TInput, TOutput> {
  return Object.freeze(tool);
}

/** Runtime view of an agent. Hosts own storage and product settings. */
export interface AgentProfile {
  readonly id: string;
  readonly instructions: string;
  readonly preferredModels: readonly string[];
  readonly secondaryModels: readonly string[];
  readonly allowedTools: readonly string[];
  readonly skillIds: readonly string[];
  readonly loopStrategy: string;
  readonly toolExecutionMode?: "sequential-partial";
  readonly archived?: boolean;
}

export interface ToolProviderScope {
  readonly runId: string;
  readonly ownerPluginId: string;
  readonly persona?: AgentProfile | undefined;
  readonly personaId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly signal: AbortSignal;
}

export interface PreparedToolCatalog {
  readonly definitions: readonly DynamicToolDefinition[];
  execute(
    toolId: string,
    input: JsonValue,
    context: ToolExecutionContext,
  ): JsonValue | Promise<JsonValue>;
  dispose?(): void | Promise<void>;
  close?(): void | Promise<void>;
}

export interface ToolProviderContribution {
  readonly id: string;
  readonly namespace?: string | undefined;
  prepare?(
    scope: ToolProviderScope,
  ): PreparedToolCatalog | Promise<PreparedToolCatalog>;
  open?(
    scope: ToolProviderScope,
  ): PreparedToolCatalog | Promise<PreparedToolCatalog>;
}

export function defineToolProvider(
  provider: ToolProviderContribution,
): ToolProviderContribution {
  return Object.freeze(provider);
}

export interface PluginTools {
  register(tool: ToolContribution): Disposable;
  registerProvider(provider: ToolProviderContribution): Disposable;
  registerExecutionScope(options: {
    readonly runId: string;
    readonly executionId?: ExecutionId | undefined;
    readonly sessionId: string;
    readonly personaId?: string | undefined;
    readonly allowedTools?: readonly string[] | undefined;
  }): Disposable & { prepare(): Promise<void> };
  invoke(
    toolId: string,
    input: unknown,
    options?: {
      readonly runId?: string | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<JsonValue>;
  listCatalog(): readonly {
    readonly id: string;
    readonly description: string;
    readonly inputSchema: JsonValue;
  }[];
}

export interface ProviderDispatchPermit {
  /** Bound streamed data as it arrives, including tool arguments and reasoning. */
  readonly maxOutputBytes?: number;
  readonly maxOutputParts?: number;
  commit(): Promise<void>;
}

/** A pre-dispatch rejection with a fixed, non-sensitive reason. */
export class UnsupportedModelInputError extends Error {
  constructor(readonly feature: "image" | "file" | "reasoning" | "generation" | "providerOptions") {
    super(`Unsupported model input: ${feature}`);
    this.name = "UnsupportedModelInputError";
  }
}

export class IndeterminateModelCallError extends Error {
  constructor(
    readonly executionId: ExecutionId,
    readonly operationKey: ModelOperationKey,
    readonly phase: "dispatched" | "output-pending",
  ) {
    super(
      `Model operation ${operationKey} has an indeterminate provider result`,
    );
    this.name = "IndeterminateModelCallError";
  }
}

export interface LlmProviderContribution {
  readonly id: string;
  readonly models: readonly string[];
  readonly egress: ProviderEgress;
  complete(
    request: ModelCompletionRequest,
    permit: ProviderDispatchPermit,
    signal: AbortSignal,
    onRawToken?: ((token: string) => void | Promise<void>) | undefined,
    onUsage?:
      | ((usage: ModelUsage) => void | Promise<void>)
      | undefined,
  ): Promise<ModelCompletionResult>;
}

export interface PluginModels {
  registerProvider(provider: LlmProviderContribution): Disposable;
  complete(
    request: Omit<ModelGatewayRequest, "tools">,
    signal?: AbortSignal,
  ): Promise<ReleasedModelCompletion>;
}

export interface PluginLoops {
  start(input: LoopStartInput): Promise<LoopRunSnapshot>;
  get(runId: string): LoopRunSnapshot | undefined;
  list(): readonly LoopRunSnapshot[];
  pause(runId: string): boolean;
  resume(runId: string): boolean;
  cancel(runId: string): boolean;
  subscribe(
    runId: string,
    handler: (event: LoopEvent) => void | Promise<void>,
  ): Disposable;
}

export interface HumanInputRequest {
  readonly title?: string | undefined;
  readonly prompt: string;
  readonly form: "text" | "confirm" | "choice";
  readonly choices?:
    | readonly { readonly id: string; readonly label: string }[]
    | undefined;
  readonly source: {
    readonly sessionId?: string | undefined;
    readonly runId?: string | undefined;
    readonly instanceId?: string | undefined;
    readonly stepId?: string | undefined;
    readonly toolCallId?: string | undefined;
  };
  readonly timeoutMs?: number | undefined;
}

export interface PluginInteractions {
  requestHumanInput(
    request: HumanInputRequest,
    signal?: AbortSignal,
  ): {
    readonly interactionId: string;
    readonly response: Promise<FeedbackAnswer>;
  };
}

export interface PromptSlotContext {
  readonly personaId: string;
  readonly sessionId?: string | undefined;
  readonly feature?: string | undefined;
  readonly prompt?: string | undefined;
  readonly workspace?:
    | {
        listFiles(): Promise<readonly WorkspaceFile[]>;
        readFile?(relativePath: string): Promise<WorkspacePreview>;
      }
    | undefined;
}

export interface PromptSlotContribution {
  readonly id: string;
  readonly order: number;
  render(
    context: PromptSlotContext,
  ): string | undefined | Promise<string | undefined>;
}

export interface PluginPrompts {
  registerSlot(slot: PromptSlotContribution): Disposable;
}

export interface PluginLogger {
  debug(message: string, metadata?: Readonly<Record<string, unknown>>): void;
  info(message: string, metadata?: Readonly<Record<string, unknown>>): void;
  warn(message: string, metadata?: Readonly<Record<string, unknown>>): void;
  error(message: string, metadata?: Readonly<Record<string, unknown>>): void;
}

export interface PluginBus {
  handle<TCommand extends CommandDefinition>(
    command: TCommand,
    handler: (
      input: CommandInput<TCommand>,
      signal: AbortSignal,
      envelope: BusEnvelope,
    ) => CommandOutput<TCommand> | Promise<CommandOutput<TCommand>>,
  ): Disposable;
  invoke<TCommand extends CommandDefinition>(
    command: TCommand,
    input: CommandInput<TCommand>,
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<CommandOutput<TCommand>>;
  provides(command: CommandDefinition): boolean;
  emit<TEvent extends EventDefinition>(
    event: TEvent,
    payload: EventPayload<TEvent>,
  ): Promise<void>;
  on<TEvent extends EventDefinition>(
    event: TEvent,
    handler: (
      payload: EventPayload<TEvent>,
      envelope: BusEnvelope,
    ) => void | Promise<void>,
  ): Disposable;
}

export interface PluginContext {
  readonly pluginId: string;
  readonly signal: AbortSignal;
  readonly bus: PluginBus;
  readonly config: PluginConfig;
  readonly store: PluginStore;
  readonly secrets: PluginSecrets;
  readonly tools: PluginTools;
  readonly models: PluginModels;
  readonly loops: PluginLoops;
  readonly interactions: PluginInteractions;
  readonly prompts: PluginPrompts;
  readonly logger: PluginLogger;
  readonly host: {
    readonly version: string;
    readonly platform: string;
  };
  capability<K extends keyof PluginCapabilities>(
    id: `borg.${K}`,
    range: string,
  ): PluginCapabilities[K];
}

export class CapabilityError extends Error {
  constructor(
    readonly id: string,
    readonly code: "unavailable" | "permission" | "version",
    detail: string,
  ) {
    super(`Capability ${id}: ${detail}`);
    this.name = "CapabilityError";
  }
}

export interface PluginContributionDeclaration {
  readonly commands?: readonly string[] | undefined;
  readonly events?: readonly string[] | undefined;
  readonly extensionPoints?: readonly string[] | undefined;
  readonly kinds?: readonly string[] | undefined;
}

export interface PluginDefinition {
  readonly id: string;
  readonly version: string;
  readonly engines: {
    readonly borg: string;
  };
  readonly permissions: readonly string[];
  readonly contributes: PluginContributionDeclaration;
  readonly configSchema?: z.ZodType;
  activate(context: PluginContext): void | Disposable | Promise<void | Disposable>;
  deactivate?(context: PluginContext): void | Promise<void>;
}

export interface BorgPluginManifest {
  readonly id: string;
  readonly version: string;
  readonly engines: {
    readonly borg: string;
  };
  readonly main: string;
  readonly ui?: string | undefined;
  readonly permissions: readonly string[];
  readonly contributes: PluginContributionDeclaration;
}

const semanticVersionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export const pluginManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9-]+)+$/),
  version: z.string().regex(semanticVersionPattern),
  engines: z.object({
    borg: z.string().min(1),
  }),
  main: z.string().min(1),
  ui: z.string().min(1).optional(),
  permissions: z.array(z.string()),
  contributes: z.object({
    commands: z.array(z.string()).optional(),
    events: z.array(z.string()).optional(),
    extensionPoints: z.array(z.string()).optional(),
    kinds: z.array(z.string()).optional(),
  }),
});

export function definePlugin<const TPlugin extends PluginDefinition>(plugin: TPlugin): TPlugin {
  return Object.freeze(plugin);
}

export function checkCapabilityVersion(id: string, range: string): void {
  const version = "1.0.0";
  const normalized = range.trim().replace(/^\^(\d+)$/, "^$1.0.0");
  if (!normalized || !satisfiesBorgEngine(normalized, version)) {
    throw new CapabilityError(id, "version", `requested ${range}, host provides ${version}`);
  }
}
