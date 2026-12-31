import type { z } from "zod";
import type {
  ChannelAttachmentHandle,
  ChannelCapacity,
  CostSummary,
  DataClassification,
  ExecutionCloseInput,
  ExecutionId,
  ExecutionObservationInput,
  ExecutionResumeBindInput,
  ExecutionRootBindInput,
  ExecutionSecuritySummary,
  ExecutionSubject,
  ModelMessage,
  ParentExecutionGrant,
  Persona,
  PromptScanFinding,
  PromptScanStage,
  Skill,
  WorkspaceFile,
  WorkspaceImportResult,
  WorkspacePreview,
} from "@borg-agent/contracts";
import type {
  Disposable,
  JsonValue,
  StoreEntry,
  StorePage,
  StoreTransactionOperation,
} from "./index";

export interface ConfigStoreProvider {
  readConfig(namespace: string): Promise<unknown | undefined>;
  writeConfig(namespace: string, value: JsonValue): Promise<void>;
  getStore(namespace: string, key: string): Promise<JsonValue | undefined>;
  listStore(namespace: string, prefix: string, page?: StorePage): Promise<readonly StoreEntry[]>;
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
  /** Remove stored model payloads from this closed execution and retain operation tombstones. */
  discardModelResults(): Promise<void>;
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
  /** Drop the in-memory handle without removing files. Allocate again to reopen it. */
  unload(sessionId: string): void;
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
