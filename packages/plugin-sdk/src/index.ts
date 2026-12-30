import { satisfiesBorgEngine } from "./engine-range";
export { isSemanticVersion, isValidBorgEngineRange, satisfiesBorgEngine } from "./engine-range";
import type {
  BusEnvelope,
  ChannelAttachmentHandle,
  ChannelCapacity,
  CommandDefinition,
  CommandInput,
  CommandOutput,
  CostSummary,
  DataClassification,
  EventDefinition,
  EventPayload,
  ExecutionCloseInput,
  ExecutionId,
  ExecutionObservationInput,
  ExecutionResumeBindInput,
  ExecutionRootBindInput,
  ExecutionSecuritySummary,
  ExecutionSubject,
  FeedbackAnswer,
  LoopEvent,
  LoopRunSnapshot,
  LoopStartInput,
  ModelCompletionRequest,
  ModelCompletionResult,
  ModelGatewayRequest,
  ModelMessage,
  ModelOperationKey,
  ModelUsage,
  ParentExecutionGrant,
  Persona,
  Skill,
  ProviderEgress,
  PromptScanFinding,
  PromptScanStage,
  ReleasedModelCompletion,
  ToolSecurityMetadata,
  WorkspaceFile,
  WorkspaceImportResult,
  WorkspacePreview,
  DynamicToolDefinition,
  ToolApproval,
} from "@borg-agent/contracts";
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

export interface ConfigStoreProvider {
  readConfig(namespace: string): Promise<unknown | undefined>;
  writeConfig(namespace: string, value: JsonValue): Promise<void>;
  getStore(namespace: string, key: string): Promise<JsonValue | undefined>;
  listStore(namespace: string, prefix: string): Promise<readonly StoreEntry[]>;
  applyStoreTransaction(
    namespace: string,
    operations: readonly StoreTransactionOperation[],
  ): Promise<void>;
}

export interface SecretStoreProvider {
  readonly kind: "development" | "os";
  get(namespace: string, key: string): Promise<string | undefined>;
  set(namespace: string, key: string, value: string): Promise<void>;
  delete(namespace: string, key: string): Promise<void>;
  has(namespace: string, key: string): Promise<boolean>;
}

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
  list(prefix?: string): Promise<readonly StoreEntry[]>;
  transaction(operations: readonly StoreTransactionOperation[]): Promise<void>;
}

export interface PluginSecrets {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  has(key: string): Promise<boolean>;
}

export interface PluginPersistenceContributions {
  registerConfigStore(provider: ConfigStoreProvider): Disposable;
  registerSecretStore(provider: SecretStoreProvider): Disposable;
}

export interface NotificationRequest {
  readonly title: string;
  readonly body: string;
  readonly level?: "info" | "success" | "warning" | "error" | undefined;
  readonly os?: boolean | undefined;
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
  readonly toolExecutionMode?: string;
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
  commit(): Promise<void>;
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

export type ExecutionBindIntent =
  | ExecutionRootBindInput
  | ExecutionResumeBindInput
  | {
      /** Inherit a detached execution owned by this plugin, even after close. */
      readonly mode: "continuation";
      readonly subject: ExecutionSubject;
      readonly previousExecutionId: ExecutionId;
    }
  | {
      readonly mode: "child";
      readonly subject: ExecutionSubject;
      readonly parent: ParentExecutionGrant;
    };

export interface ExecutionBinding {
  readonly id: ExecutionId;
  observe(
    input: ExecutionObservationInput,
  ): Promise<ExecutionSecuritySummary>;
  importDetachedResult(
    childExecutionId: ExecutionId,
  ): Promise<ExecutionSecuritySummary>;
  summary(): Promise<ExecutionSecuritySummary>;
  close(input: ExecutionCloseInput): Promise<ExecutionSecuritySummary>;
}

export interface PluginExecutions {
  bind(intent: ExecutionBindIntent): Promise<ExecutionBinding>;
  grant(executionId: ExecutionId): Promise<ParentExecutionGrant>;
}

export interface LoopTurn {
  readonly runId: string;
  readonly turn: number;
  readonly signal: AbortSignal;
}

/** Wrappers must await next exactly once. The kernel owns all inputs and results. */
export type LoopCallWrapper = (turn: LoopTurn, next: () => Promise<void>) => Promise<void>;

/** A strategy chooses how to proceed with approved model output.
 * Only the kernel can dispatch the tool calls or release the final answer. */
export type LoopDecision = "finish" | "tools" | { readonly observation: string };

export interface LoopCompletion {
  readonly content: string | undefined;
  readonly toolCallCount: number;
}

export interface LoopStrategyContribution {
  readonly id: string;
  readonly useTools?: boolean;
  decide(turn: LoopTurn, completion: LoopCompletion): LoopDecision | Promise<LoopDecision>;
  /** Extra context goes through the normal input scanner as user content. */
  beforeModel?(turn: LoopTurn): Promise<string | void> | string | void;
  wrapModelCall?: LoopCallWrapper;
  wrapToolCall?: LoopCallWrapper;
  afterTurn?(turn: LoopTurn): void | Promise<void>;
  onCompact?(turn: LoopTurn, discarded: readonly ModelMessage[]): Promise<string | void> | string | void;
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

export interface PluginCost {
  summary(): CostSummary;
  subscribe(handler: (summary: CostSummary) => void | Promise<void>): Disposable;
}

export interface PluginPersonas {
  get(personaId: string): Persona | undefined;
  list(includeArchived?: boolean): readonly Persona[];
  getDefault(): Persona;
  setDefault(personaId: string): Promise<Persona>;
  create(candidate: unknown): Promise<Persona>;
  update(
    personaId: string,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<Persona>;
  archive(personaId: string): Promise<void>;
}

export interface PluginSkills {
  get(skillId: string): Skill | undefined;
  list(includeArchived?: boolean): readonly Skill[];
  create(candidate: unknown): Promise<Skill>;
  update(
    skillId: string,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<Skill>;
  archive(skillId: string): Promise<void>;
}

export interface PluginWorkspace {
  allocate(sessionId: string): {
    readonly sessionId: string;
    readonly rootPath: string;
  };
  get(sessionId: string):
    | {
        readonly sessionId: string;
        readonly rootPath: string;
      }
    | undefined;
  listFiles(sessionId: string): Promise<readonly WorkspaceFile[]>;
  readFile(sessionId: string, relativePath: string): Promise<WorkspacePreview>;
  importNativePaths(
    sessionId: string,
    nativePaths: readonly string[],
    destDir?: string,
  ): Promise<WorkspaceImportResult>;
  release(sessionId: string): Promise<void>;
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

export interface MemoryRecord {
  readonly id: string;
  readonly kind: "semantic";
  readonly text: string;
  readonly personaId: string;
  readonly sessionId?: string | undefined;
  readonly classification: DataClassification;
  readonly provenance: { readonly kind: "plugin"; readonly id: string };
  readonly createdAt: string;
}

export interface MemoryWriteInput {
  readonly text: string;
  readonly personaId: string;
  readonly sessionId?: string | undefined;
  readonly classification?: DataClassification | undefined;
}

export interface MemoryQuery {
  readonly personaId: string;
  readonly sessionId?: string | undefined;
  readonly text?: string | undefined;
  readonly limit?: number | undefined;
}

export interface MemoryProviderContribution {
  readonly id: string;
  write(record: MemoryRecord): void | Promise<void>;
  retrieve(
    query: MemoryQuery,
  ): readonly MemoryRecord[] | Promise<readonly MemoryRecord[]>;
}

export interface PluginMemory {
  registerProvider(provider: MemoryProviderContribution): Disposable;
  write(input: MemoryWriteInput): Promise<MemoryRecord>;
  retrieve(query: MemoryQuery): Promise<readonly MemoryRecord[]>;
}

export type SandboxKind = "os" | "uv" | "node";

export interface SandboxRunInput {
  readonly kind: SandboxKind;
  readonly root: string;
  readonly source?: string | undefined;
  readonly argv?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface SandboxRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface PluginSandbox {
  run(input: SandboxRunInput): Promise<SandboxRunResult>;
}

export interface PromptScanContext {
  readonly stage: PromptScanStage;
  readonly text: string;
  readonly truncated: boolean;
  readonly source: {
    readonly kind: "user" | "channel" | "tool" | "model";
    readonly id: string;
  };
  readonly runId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly signal: AbortSignal;
}

export interface PromptScannerContribution {
  readonly id: string;
  readonly stages: readonly PromptScanStage[];
  scan(context: PromptScanContext): Promise<readonly PromptScanFinding[]>;
}

export interface PluginScanners {
  register(scanner: PromptScannerContribution): Disposable;
}

export interface ChannelInboundDraft {
  readonly text: string;
  readonly destinationId: string;
  readonly externalId: string;
  readonly sender?: string | undefined;
  readonly classification?: DataClassification | undefined;
  readonly attachments?: readonly ChannelAttachmentHandle[] | undefined;
  readonly metadata?: Readonly<Record<string, JsonValue>> | undefined;
  readonly receivedAt?: string | undefined;
}

export interface ChannelSendRequest {
  readonly adapterId: string;
  readonly destinationId: string;
  readonly text: string;
  readonly idempotencyKey: string;
  readonly classification?: DataClassification | undefined;
  readonly runId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly attachments?: readonly ChannelAttachmentHandle[] | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type ChannelSendReceipt =
  | {
      readonly status: "sent";
      readonly messageId: string;
      readonly externalId: string;
      readonly sentAt: string;
    }
  | {
      readonly status: "duplicate";
      readonly messageId: string;
      readonly externalId?: string | undefined;
    }
  | {
      readonly status: "denied";
      readonly reasons: readonly string[];
    };

export interface ChannelAdapterReceipt {
  readonly externalId: string;
  readonly sentAt: string;
}

export interface ChannelAdapter {
  readonly id: string;
  readonly capacity: ChannelCapacity;
  readonly destinations: readonly string[];
  start?(options: {
    readonly ingest: (draft: ChannelInboundDraft) => void | Promise<void>;
    readonly signal: AbortSignal;
  }): void | Disposable | Promise<void | Disposable>;
  send(
    request: ChannelSendRequest,
  ): ChannelAdapterReceipt | Promise<ChannelAdapterReceipt>;
}

export interface PluginChannels {
  register(adapter: ChannelAdapter): Disposable;
  send(request: ChannelSendRequest): Promise<ChannelSendReceipt>;
}

export interface PluginWebSocketConnectOptions {
  readonly signal?: AbortSignal | undefined;
  readonly protocols?: readonly string[] | undefined;
  readonly maxMessageBytes?: number | undefined;
  readonly maxQueuedMessages?: number | undefined;
}

export interface PluginWebSocketConnection extends Disposable {
  readonly ready: Promise<void>;
  onMessage(handler: (data: string) => void | Promise<void>): Disposable;
  onClose(
    handler: (code: number, reason: string) => void | Promise<void>,
  ): Disposable;
  onError(handler: (error: Error) => void | Promise<void>): Disposable;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface PluginWebSockets {
  connect(
    url: string,
    options?: PluginWebSocketConnectOptions | undefined,
  ): Promise<PluginWebSocketConnection>;
}

export interface PluginTlsConnectOptions {
  readonly host: string;
  readonly port: number;
  readonly servername?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface PluginTlsSocket extends Disposable {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  /**
   * Settles when the socket is fully torn down. Always fulfills.
   * Stream errors are the diagnostic; this is the join handle.
   */
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

export interface PluginTls {
  connect(options: PluginTlsConnectOptions): Promise<PluginTlsSocket>;
}

export type OAuthLoopbackHost = "127.0.0.1" | "localhost";
export type OAuthErrorCode = "invalid" | "unavailable" | "denied" | "failed";

export interface PluginOAuthConnectRequest {
  readonly clientId: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint?: string | undefined;
  readonly scopes: readonly string[];
  readonly loopbackHost?: OAuthLoopbackHost | undefined;
  readonly extraAuthorizationParams?: Readonly<Record<string, string>> | undefined;
  readonly extraTokenParams?: Readonly<Record<string, string>> | undefined;
}

export interface OAuthSessionSnapshot {
  readonly connected: boolean;
  readonly accountLabel?: string | undefined;
  readonly expiresAt?: string | undefined;
}

export interface PluginOAuth {
  connect(
    request: PluginOAuthConnectRequest,
    signal?: AbortSignal,
    accountId?: string,
  ): Promise<OAuthSessionSnapshot>;
  snapshot(accountId?: string): Promise<OAuthSessionSnapshot>;
  accessToken(signal?: AbortSignal, accountId?: string): Promise<string>;
  disconnect(accountId?: string): Promise<void>;
}

export interface GraphStepExecutionContext {
  readonly instanceId: string;
  readonly nodeId: string;
  readonly input: Readonly<Record<string, JsonValue>>;
  readonly variables: Readonly<Record<string, JsonValue>>;
  readonly signal: AbortSignal;
}

export interface GraphStepContribution {
  readonly kind: string;
  readonly type: "task" | "control";
  readonly label: string;
  readonly replaySafe?: boolean;
  readonly configSchema: z.ZodType;
  execute(
    config: JsonValue,
    context: GraphStepExecutionContext,
  ): JsonValue | Promise<JsonValue>;
}

export interface GraphTriggerContribution {
  readonly kind: string;
  readonly label: string;
  readonly configSchema: z.ZodType;
  subscribe(
    config: JsonValue,
    trigger: (input?: Readonly<Record<string, JsonValue>>) => void | Promise<void>,
    signal: AbortSignal,
  ): Disposable | Promise<Disposable>;
}

export interface PluginGraphs {
  registerStep(contribution: GraphStepContribution): Disposable;
  registerTrigger(contribution: GraphTriggerContribution): Disposable;
  listSteps(): readonly GraphStepContribution[];
  listTriggers(): readonly GraphTriggerContribution[];
}

export interface PluginScheduler {
  schedule(
    id: string,
    runAt: string,
    callback: (signal: AbortSignal) => void | Promise<void>,
  ): Disposable;
  scheduleCron(
    id: string,
    expression: string,
    callback: (signal: AbortSignal) => void | Promise<void>,
  ): Disposable;
  cancel(id: string): boolean;
}

export interface PluginRuntime {
  spawn(task: (signal: AbortSignal) => void | Promise<void>): Disposable;
}

export interface PluginProcessSpawnOptions {
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly graceTimeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface PluginProcessExit {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface PluginProcess extends Disposable {
  readonly pid: number;
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exit: Promise<PluginProcessExit>;
  close(): Promise<void>;
  kill(): Promise<void>;
}

export interface PluginProcesses {
  spawn(
    command: string,
    args: readonly string[],
    options?: PluginProcessSpawnOptions,
  ): Promise<PluginProcess>;
}

export interface PluginHttp {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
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

export interface PluginCapabilities {
  readonly loopStrategies: { register(strategy: LoopStrategyContribution): Disposable };
  readonly persistence: PluginPersistenceContributions;
  readonly executions: PluginExecutions;
  readonly cost: PluginCost;
  readonly personas: PluginPersonas;
  readonly skills: PluginSkills;
  readonly workspace: PluginWorkspace;
  readonly memory: PluginMemory;
  readonly sandbox: PluginSandbox;
  readonly scanners: PluginScanners;
  readonly graphs: PluginGraphs;
  readonly scheduler: PluginScheduler;
  readonly runtime: PluginRuntime;
  readonly process: PluginProcesses;
  readonly http: PluginHttp;
  readonly channels: PluginChannels;
  readonly webSockets: PluginWebSockets;
  readonly tls: PluginTls;
  readonly oauth: PluginOAuth;
  readonly a2a: {
    snapshot(): {
      readonly enabled: boolean;
      readonly listening: boolean;
      readonly port: number;
      readonly personaId?: string | undefined;
    };
  };
  readonly window: {
    show(): void;
  };
  readonly dataDir: string;
  notify(request: NotificationRequest): void;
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

export interface PluginTestHarness {
  readonly plugin: PluginDefinition;
  readonly context: PluginContext;
  deactivate(): Promise<void>;
}

export async function createTestHarness(
  plugin: PluginDefinition,
  context: PluginContext,
): Promise<PluginTestHarness> {
  if (plugin.id !== context.pluginId) {
    throw new Error(
      `Plugin ${plugin.id} cannot activate in harness context ${context.pluginId}`,
    );
  }
  const activation = await plugin.activate(context);
  let active = true;
  return {
    plugin,
    context,
    deactivate: async () => {
      if (!active) {
        return;
      }
      active = false;
      try {
        await plugin.deactivate?.(context);
      } finally {
        await activation?.dispose();
      }
    },
  };
}



/** Supply only the services exercised by the test. Missing host methods fail on use. */
export function createFakePluginContext(
  overrides: Partial<PluginContext & PluginCapabilities> = {},
): PluginContext {
  function missing<T>(service: string): T {
    return new Proxy({}, {
      get(_, key) {
        throw new Error(`Provide a fake for ${service}.${String(key)}`);
      },
    }) as T;
  }
  return {
    pluginId: overrides.pluginId ?? "test.plugin",
    signal: overrides.signal ?? new AbortController().signal,
    host: overrides.host ?? { version: "0.2.0", platform: "test" },
    logger: overrides.logger ?? console,
    bus: overrides.bus ?? missing("bus"),
    config: overrides.config ?? missing("config"),
    store: overrides.store ?? missing("store"),
    secrets: overrides.secrets ?? missing("secrets"),
    tools: overrides.tools ?? missing("tools"),
    models: overrides.models ?? missing("models"),
    loops: overrides.loops ?? missing("loops"),
    interactions: overrides.interactions ?? missing("interactions"),
    prompts: overrides.prompts ?? missing("prompts"),
    capability: (<K extends keyof PluginCapabilities>(
      id: `borg.${K}`, range: string,
    ): PluginCapabilities[K] => {
      const key = id.slice(5) as K;
      const value = overrides[key];
      if (!Object.hasOwn(overrides, key) || value === undefined) {
        if (overrides.capability) return overrides.capability(id, range);
        throw new CapabilityError(id, "unavailable", "no fake provided");
      }
      checkCapabilityVersion(id, range);
      return value;
    }),
  };
}

export function checkCapabilityVersion(id: string, range: string): void {
  const version = "1.0.0";
  const normalized = range.trim().replace(/^\^(\d+)$/, "^$1.0.0");
  if (!normalized || !satisfiesBorgEngine(normalized, version)) {
    throw new CapabilityError(id, "version", `requested ${range}, host provides ${version}`);
  }
}
