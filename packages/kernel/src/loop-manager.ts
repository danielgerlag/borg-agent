import { LoopRetention } from "./loop-retention";
import { compactHistory, wrapCall } from "./loop-hooks";
import type { HostLoopStrategy, AgentProfiles } from "./host-services";
import {
  loopEventSchema,
  loopRunSnapshotSchema,
  loopStartInputSchema,
  modelOperationKeySchema,
  type LoopEvent,
  type LoopRunSnapshot,
  type LoopStartInput,
} from "@borg-agent/contracts";
import type { AgentProfile, Disposable, JsonValue, ModelMessage } from "@borg-agent/plugin-sdk";
import type { LoopStrategyContribution } from "@borg-agent/plugin-sdk/capabilities";
import { randomUUID } from "node:crypto";
import {
  type ExecutionBinding,
  ExecutionSecurityService,
} from "./execution-security";
import { ModelGateway } from "./model-gateway";
import type { PromptAssembler } from "./prompt-assembler";
import { ToolInvocationError, ToolService } from "./tool-service";
import type { WorkspaceService } from "./workspace-service";

interface LoopRun {
  snapshot: LoopRunSnapshot;
  readonly controller: AbortController;
  readonly ownerPluginId: string;
  readonly toolInvocationAllowed: boolean;
  readonly ownerSignal?: AbortSignal | undefined;
  readonly onOwnerAbort?: (() => void) | undefined;
  toolPolicy?: Disposable | undefined;
  policyCleanup?: Promise<void>;
  finalization?: Promise<void>;
  forgetOnFinalize?: boolean;
  execution?: ExecutionBinding | undefined;
  ownsExecution: boolean;
  activePolicyInteractionId?: string | undefined;
  activeToolCallId?: string | undefined;
  activeToolPluginId?: string | undefined;
  pauseRequested: boolean;
  resumeFromPause?: (() => void) | undefined;
}

interface LoopEventSubscription {
  readonly runId: string;
  readonly subscriber: (event: LoopEvent) => void | Promise<void>;
  active: boolean;
  tail: Promise<void>;
}

type ParsedLoopStartInput = ReturnType<typeof loopStartInputSchema.parse>;
type ResolvedLoopStartInput = Omit<ParsedLoopStartInput, "allowedTools"> & {
  readonly strategy: LoopStrategyContribution;
  readonly profile: AgentProfile | undefined;
  readonly allowedTools: readonly string[];
  readonly additionalAllowedTools?: readonly string[] | undefined;
  readonly systemPrompt?: string | undefined;
};
type WithoutTimestamp<T> = T extends { readonly timestamp: string }
  ? Omit<T, "timestamp">
  : never;
type LoopEventCandidate = WithoutTimestamp<LoopEvent>;
const APPROVED_TOKEN_REPLAY_INTERVAL_MS = 20;
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) {
      deepFreeze(entry);
    }
    Object.freeze(value);
  }
  return value;
}

export interface LoopManagerOptions {
  /** Maximum wait for owned execution cleanup and terminal event deliveries. */
  readonly drainTimeoutMs?: number;
  /** Host-wide limits. Bytes are measured as UTF-8 encoded JSON. */
  readonly retention?: {
    readonly maxCompletedRuns?: number;
    readonly maxCompletedBytes?: number;
    readonly maxEvents?: number;
    readonly maxEventBytes?: number;
  };
  readonly logError?: (message: string, error: unknown) => void;
  readonly canInvokeTools?: (pluginId: string) => boolean;
  readonly profiles?: AgentProfiles | undefined;
  readonly prompts?: PromptAssembler;
  readonly workspaces?: WorkspaceService;
  /** First provider is the default when neither the run nor the profile selects one. */
  readonly strategies?: readonly HostLoopStrategy[] | undefined;
}

export class LoopManager {
  #shutdown: Promise<void> | undefined;
  #stopped = false;
  readonly #defaultStrategy: string | undefined;
  readonly #strategies = new Map<string, { strategy: HostLoopStrategy; signal?: AbortSignal }>();
  readonly #runs = new Map<string, LoopRun>();
  readonly #subscribers = new Map<
    symbol,
    (snapshot: LoopRunSnapshot) => void | Promise<void>
  >();
  readonly #eventSubscribers = new Map<
    symbol,
    LoopEventSubscription
  >();
  readonly #retention: LoopRetention;
  readonly #announcedInteractionIds = new Set<string>();

  constructor(
    readonly models: ModelGateway,
    readonly executions: ExecutionSecurityService,
    readonly tools: ToolService,
    private readonly options: LoopManagerOptions = {},
  ) {
    this.#retention = new LoopRetention(options.retention ?? {}, (id) => {
      // Remove registry references. Already queued live deliveries still finish.
      for (const [token, subscription] of this.#eventSubscribers) {
        if (subscription.runId === id) this.#eventSubscribers.delete(token);
      }
    });
    this.#defaultStrategy = options.strategies?.[0]?.id;
    for (const strategy of options.strategies ?? []) {
      if (this.#strategies.has(strategy.id)) throw new Error(`Duplicate strategy ${strategy.id}`);
      this.#strategies.set(strategy.id, { strategy });
    }
    this.tools.interactions.subscribe((pending) => {
      const waitingRunIds = new Set(
        pending.flatMap((interaction) => {
          const run = interaction.source.runId
            ? this.#runs.get(interaction.source.runId)
            : undefined;
          return run && this.#belongsToActiveTool(run, interaction)
            ? [run.snapshot.id]
            : [];
        }),
      );
      const pendingInteractionIds = new Set(pending.map(({ id }) => id));
      for (const interactionId of this.#announcedInteractionIds) {
        if (!pendingInteractionIds.has(interactionId)) {
          this.#announcedInteractionIds.delete(interactionId);
        }
      }
      for (const interaction of pending) {
        if (
          interaction.source.runId &&
          !this.#announcedInteractionIds.has(interaction.id) &&
          (() => {
            const run = this.#runs.get(interaction.source.runId);
            return run
              ? this.#belongsToActiveTool(run, interaction)
              : false;
          })()
        ) {
          this.#announcedInteractionIds.add(interaction.id);
          this.#emit({
            type: "interaction_wait",
            runId: interaction.source.runId,
            interactionId: interaction.id,
            kind: interaction.kind,
          });
        }
      }
      for (const run of this.#runs.values()) {
        if (!["running", "waiting"].includes(run.snapshot.status)) {
          continue;
        }
        const status = waitingRunIds.has(run.snapshot.id)
          ? "waiting"
          : "running";
        if (run.snapshot.status !== status) {
          this.#update(run, { status });
        }
      }
    });
  }

  registerStrategy(pluginId: string, contribution: LoopStrategyContribution): Disposable {
    const { id, decide, useTools, beforeModel, wrapModelCall, wrapToolCall, afterTurn, onCompact } = contribution;
    if (!id.startsWith(`${pluginId}.`) || !/^[a-z][a-z0-9.-]{1,159}$/.test(id)) {
      throw new Error(`Strategy id must be namespaced under ${pluginId}`);
    }
    if (this.#strategies.has(id)) throw new Error(`Duplicate strategy ${id}`);
    const controller = new AbortController();
    // Never accept a provider factory or a system instruction from a plugin.
    if (typeof decide !== "function") throw new Error("Loop strategy requires decide");
    const strategy: LoopStrategyContribution = {
      id,
      decide,
      ...(useTools !== undefined && { useTools }),
      ...(beforeModel && { beforeModel }),
      ...(wrapModelCall && { wrapModelCall }),
      ...(wrapToolCall && { wrapToolCall }),
      ...(afterTurn && { afterTurn }),
      ...(onCompact && { onCompact }),
    };
    this.#strategies.set(id, { strategy, signal: controller.signal });
    return {
      dispose: () => {
        if (controller.signal.aborted) return;
        this.#strategies.delete(id);
        controller.abort();
      },
    };
  }

  async start(
    candidate: LoopStartInput,
    ownerPluginId = "kernel.loop",
    ownerSignal?: AbortSignal,
    toolInvocationAllowed = this.options.canInvokeTools?.(ownerPluginId) ?? ownerPluginId === "kernel.loop",
  ): Promise<LoopRunSnapshot> {
    if (this.#shutdown) throw new Error("Loop manager is shutting down");
    ownerSignal?.throwIfAborted();
    const parsedInput = loopStartInputSchema.parse(candidate);
    const persona = this.options.profiles
      ? parsedInput.personaId
        ? this.options.profiles.get(parsedInput.personaId)
        : this.options.profiles.getDefault()
      : undefined;
    if (this.options.profiles && (!persona || persona.archived)) {
      throw new Error(`Persona ${parsedInput.personaId} is unavailable`);
    }
    if (persona && parsedInput.strategyId && parsedInput.strategyId !== persona.loopStrategy) {
      throw new Error("The selected persona fixes the loop strategy");
    }
    const strategyId = parsedInput.strategyId ?? persona?.loopStrategy ?? this.#defaultStrategy;
    const entry = strategyId ? this.#strategies.get(strategyId) : undefined;
    if (strategyId && !entry) throw new Error(`Loop strategy ${strategyId} is unavailable`);
    if (entry?.signal) {
      ownerSignal = ownerSignal ? AbortSignal.any([ownerSignal, entry.signal]) : entry.signal;
    }
    if (
      persona?.toolExecutionMode !== undefined &&
      persona.toolExecutionMode !== "sequential-partial"
    ) {
      throw new Error(
        `Tool execution mode ${persona.toolExecutionMode} is not implemented`,
      );
    }
    const preferredModel = persona?.preferredModels[0];
    const resolvedPreference = persona
      ? this.models.resolvePreferences(persona.preferredModels)
      : undefined;
    const separator = preferredModel?.indexOf(":") ?? -1;
    const preferredProviderId =
      preferredModel && separator > 0
        ? preferredModel.slice(0, separator)
        : undefined;
    const preferredModelId =
      preferredModel && separator > 0
        ? preferredModel.slice(separator + 1)
        : preferredModel;
    const sessionId = parsedInput.sessionId;
    const workspaces = this.options.workspaces;
    const workspace = sessionId
      ? workspaces?.get(ownerPluginId, sessionId)
      : undefined;
    if (sessionId && !workspace) {
      throw new Error(`Workspace for session ${sessionId} is unavailable`);
    }
    const provider = entry?.strategy;
    const strategy: LoopStrategyContribution & { instruction?: string } =
      provider && "create" in provider
        ? provider.create({ profileStrategy: persona?.loopStrategy, workspaceRoot: workspace?.rootPath })
        : provider ?? { id: "single", decide: () => "finish" };
    const assembled =
      persona && this.options.prompts
        ? await this.options.prompts.assemble({
            personaId: persona.id,
            sessionId,
            feature: ownerPluginId,
            prompt: parsedInput.prompt,
            workspace:
              workspace && sessionId && workspaces
                ? {
                    listFiles: () =>
                      workspaces.listFiles(ownerPluginId, sessionId),
                    readFile: (relativePath: string) =>
                      workspaces.readFile(
                        ownerPluginId,
                        sessionId,
                        relativePath,
                      ),
                  }
                : undefined,
          })
        : undefined;
    const input: ResolvedLoopStartInput = {
      ...parsedInput,
      strategy,
      profile: persona,
      personaId: persona?.id ?? parsedInput.personaId,
      providerId:
        parsedInput.providerId ??
        (parsedInput.modelId
          ? undefined
          : resolvedPreference?.providerId ?? preferredProviderId),
      modelId:
        parsedInput.modelId ??
        (parsedInput.providerId
          ? undefined
          : resolvedPreference?.modelId ?? preferredModelId),
      allowedTools: persona?.allowedTools ?? parsedInput.allowedTools ?? ["*"],
      additionalAllowedTools:
        persona && parsedInput.allowedTools
          ? parsedInput.allowedTools
          : undefined,
      systemPrompt: [assembled?.system, strategy.instruction].filter(Boolean).join("\n\n"),
    };
    // Prompt assembly may have crossed shutdown or plugin deactivation.
    if (this.#shutdown) throw new Error("Loop manager is shutting down");
    ownerSignal?.throwIfAborted();
    const now = new Date().toISOString();
    const controller = new AbortController();
    const runId = randomUUID();
    const onOwnerAbort = (): void => {
      this.cancel(runId, ownerPluginId);
    };
    const run: LoopRun = {
      controller,
      ownerPluginId,
      toolInvocationAllowed,
      ownerSignal,
      onOwnerAbort: ownerSignal ? onOwnerAbort : undefined,
      ownsExecution: input.security.kind === "root",
      pauseRequested: false,
      snapshot: deepFreeze(loopRunSnapshotSchema.parse({
        id: runId,
        status: "running",
        prompt: input.prompt,
        personaId: input.personaId,
        sessionId: input.sessionId,
        providerId: input.providerId,
        modelId: input.modelId,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        costsByCurrency: {},
        createdAt: now,
        updatedAt: now,
      })),
    };
    this.#runs.set(run.snapshot.id, run);
    ownerSignal?.addEventListener("abort", onOwnerAbort, { once: true });
    this.#publish(run.snapshot);
    this.#emit({
      type: "state",
      runId: run.snapshot.id,
      status: "running",
    });
    run.finalization = this.#execute(run, input)
      .finally(() => {
        this.#runs.delete(runId);
        if (!run.forgetOnFinalize) this.#retention.retain(ownerPluginId, run.snapshot);
      })
      .catch((error: unknown) => this.#reportFailure(run, "finalization", error));
    return run.snapshot;
  }

  get(
    runId: string,
    requesterPluginId?: string,
  ): LoopRunSnapshot | undefined {
    const run = this.#runs.get(runId) ?? this.#retention.get(runId);
    if (
      !run ||
      (requesterPluginId !== undefined &&
        requesterPluginId !== run.ownerPluginId)
    ) {
      return undefined;
    }
    return run.snapshot;
  }

  list(requesterPluginId?: string): readonly LoopRunSnapshot[] {
    return [...this.#runs.values(), ...this.#retention.completed()]
      .filter(
        (run) =>
          requesterPluginId === undefined ||
          requesterPluginId === run.ownerPluginId,
      )
      .map(({ snapshot }) => snapshot)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  /** Drop session content on workspace deletion, without losing unfinished cleanup. */
  forgetSession(pluginId: string, sessionId: string): void {
    for (const run of [...this.#runs.values(), ...this.#retention.completed()]) {
      if (run.ownerPluginId !== pluginId || run.snapshot.sessionId !== sessionId) continue;
      const id = run.snapshot.id;
      const pending = this.#runs.get(id);
      if (pending) pending.forgetOnFinalize = true;
      for (const subscription of this.#eventSubscribers.values()) {
        if (subscription.runId === id) subscription.active = false;
      }
      this.#retention.forget(id);
    }
  }

  countLive(ownerPluginId?: string): number {
    return [...this.#runs.values()].filter(
      (run) =>
        (ownerPluginId === undefined || run.ownerPluginId === ownerPluginId) &&
        ["running", "waiting", "paused"].includes(run.snapshot.status),
    ).length;
  }

  cancel(runId: string, requesterPluginId?: string): boolean {
    const run = this.#runs.get(runId);
    if (
      !run ||
      (requesterPluginId !== undefined &&
        requesterPluginId !== run.ownerPluginId) ||
      !["running", "waiting", "paused"].includes(run.snapshot.status)
    ) {
      return false;
    }
    run.pauseRequested = false;
    run.resumeFromPause?.();
    run.controller.abort(new Error(`Loop ${runId} was cancelled`));
    this.#update(run, { status: "cancelled", error: "Cancelled" });
    return true;
  }

  pause(runId: string, requesterPluginId?: string): boolean {
    const run = this.#runs.get(runId);
    if (
      !run ||
      (requesterPluginId !== undefined &&
        requesterPluginId !== run.ownerPluginId) ||
      !["running", "waiting"].includes(run.snapshot.status)
    ) {
      return false;
    }
    run.pauseRequested = true;
    return true;
  }

  resume(runId: string, requesterPluginId?: string): boolean {
    const run = this.#runs.get(runId);
    if (
      !run ||
      (requesterPluginId !== undefined &&
        requesterPluginId !== run.ownerPluginId) ||
      (!run.pauseRequested && run.snapshot.status !== "paused")
    ) {
      return false;
    }
    run.pauseRequested = false;
    run.resumeFromPause?.();
    return true;
  }

  async cancelOwned(pluginId: string): Promise<void> {
    if (this.#shutdown) {
      // Global shutdown already waited for every owner, including on timeout.
      await this.#shutdown.catch(() => undefined);
      return;
    }
    await this.#drain(pluginId);
  }

  shutdown(): Promise<void> {
    if (!this.#shutdown) {
      // Publish the barrier before cancellation can re-enter from an abort handler.
      this.#shutdown = Promise.resolve()
        .then(() => this.#drain())
        .finally(() => { this.#stopped = true; });
    }
    return this.#shutdown;
  }

  async #drain(pluginId?: string): Promise<void> {
    const runs = [...this.#runs.values()].filter((run) =>
      pluginId === undefined || run.ownerPluginId === pluginId,
    );
    const subscribers = [...this.#eventSubscribers.values()].filter(({ runId }) => this.get(runId, pluginId));
    for (const run of runs) this.cancel(run.snapshot.id);

    const drain = async (): Promise<void> => {
      await Promise.all(runs.map((run) => run.finalization));
      // Finalization itself can publish usage or terminal events.
      await Promise.all(subscribers.map(({ tail }) => tail));
    };
    const timeout = this.options.drainTimeoutMs ?? 3_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        drain(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(
            `Loop drain exceeded ${timeout}ms for ${runs.length} run(s)`,
          )), timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  #reportFailure(run: LoopRun, action: string, error: unknown): void {
    const message = `[kernel] loop ${run.snapshot.id} ${action} failed`;
    try {
      (this.options.logError ?? console.error)(message, error);
    } catch {
      console.error(message, error);
    }
  }

  subscribe(
    subscriber: (snapshot: LoopRunSnapshot) => void | Promise<void>,
  ): Disposable {
    const token = Symbol("loop-subscriber");
    this.#subscribers.set(token, subscriber);
    return {
      dispose: () => {
        this.#subscribers.delete(token);
      },
    };
  }

  subscribeRun(
    runId: string,
    requesterPluginId: string,
    subscriber: (event: LoopEvent) => void | Promise<void>,
  ): Disposable {
    if (!this.get(runId, requesterPluginId) || this.#runs.get(runId)?.forgetOnFinalize) {
      throw new Error(`Loop ${runId} is unavailable`);
    }
    const token = Symbol("loop-event-subscriber");
    const subscription: LoopEventSubscription = {
      runId,
      subscriber,
      active: true,
      tail: Promise.resolve(),
    };
    this.#eventSubscribers.set(token, subscription);
    for (const event of this.#retention.history(runId)) {
      this.#deliverEvent(subscription, event);
    }
    return {
      dispose: () => {
        subscription.active = false;
        this.#eventSubscribers.delete(token);
      },
    };
  }

  async #execute(run: LoopRun, input: ResolvedLoopStartInput): Promise<void> {
    const messages: ModelMessage[] = [
      ...(input.systemPrompt
        ? [{ role: "system" as const, content: input.systemPrompt }]
        : []),
      ...(input.conversation ?? []),
      { role: "user", content: input.prompt },
    ];
    let providerId = input.providerId;
    let modelId = input.modelId;
    try {
      const execution =
        input.security.kind === "root"
          ? await this.executions.bind(
              run.ownerPluginId,
              {
                mode: "root",
                subject: input.security.subject,
                classification: input.security.classification,
                provenance: input.security.provenance,
              },
              "detached",
            )
          : await this.executions.bind(
              run.ownerPluginId,
              {
                mode: "resume",
                executionId: input.security.executionId,
              },
              "detached",
            );
      run.execution = execution;
      run.controller.signal.throwIfAborted();
      this.#update(run, { executionId: execution.id });
      const executionSummary = await execution.summary();
      run.controller.signal.throwIfAborted();
      const workspace = input.sessionId
        ? this.options.workspaces?.get(run.ownerPluginId, input.sessionId)
        : undefined;
      const persona = input.profile;
      run.toolPolicy = this.tools.registerRunPolicy(
        run.snapshot.id,
        run.ownerPluginId,
        input.allowedTools,
        {
          executionId: execution.id,
          initialClassification: executionSummary.classification,
          sessionId: input.sessionId,
          workspaceRoot: workspace?.rootPath,
          additionalAllowedTools: input.additionalAllowedTools,
          ...(persona ? { persona } : {}),
        },
      );
      run.controller.signal.throwIfAborted();
      await this.tools.prepareRun(run.snapshot.id);
      const { strategy, maxTurns = 8 } = input;
      const prompt = messages.at(-1)!;
      for (let turn = 0; turn < maxTurns; turn += 1) {
        run.controller.signal.throwIfAborted();
        await this.#waitAtSafePoint(run);
        const context = Object.freeze({ runId: run.snapshot.id, turn, signal: run.controller.signal });
        await compactHistory(messages, prompt, input.maxHistoryMessages, strategy, context);
        context.signal.throwIfAborted();
        const hint = await strategy.beforeModel?.(context);
        context.signal.throwIfAborted();
        this.#update(run, { status: "running" });
        this.#emit({
          type: "model_start",
          runId: run.snapshot.id,
          providerId,
          modelId,
        });
        let streamed = false;
        const completion = await wrapCall(strategy.wrapModelCall, context, () =>
          this.models.complete(
            {
              ownerPluginId: run.ownerPluginId,
              feature: "loop",
              runId: run.snapshot.id,
            },
            {
              executionId: execution.id,
              operationKey: modelOperationKeySchema.parse(
                `${input.security.operationPrefix}/model/${turn}`,
              ),
              providerId,
              modelId,
              messages: hint ? [...messages, { role: "user", content: hint }] : messages,
              tools: strategy.useTools && run.toolInvocationAllowed
                ? this.tools.listDefinitions(
                    input.allowedTools,
                    input.additionalAllowedTools,
                    run.snapshot.id,
                  )
                : [],
            },
            run.controller.signal,
            {
              onPolicyWait: (interactionId) => {
                run.activePolicyInteractionId = interactionId;
                if (!this.#announcedInteractionIds.has(interactionId)) {
                  this.#announcedInteractionIds.add(interactionId);
                  this.#update(run, { status: "waiting" });
                  this.#emit({
                    type: "interaction_wait",
                    runId: run.snapshot.id,
                    interactionId,
                    kind: "classification",
                  });
                }
              },
              onApprovedToken: async (token) => {
                streamed = true;
                this.#emit({
                  type: "model_token",
                  runId: run.snapshot.id,
                  token,
                });
                await new Promise<void>((resolve) => {
                  setTimeout(resolve, APPROVED_TOKEN_REPLAY_INTERVAL_MS);
                });
              },
            },
          ),
        );
        if (run.activePolicyInteractionId) {
          this.#announcedInteractionIds.delete(
            run.activePolicyInteractionId,
          );
          run.activePolicyInteractionId = undefined;
        }
        providerId = completion.providerId;
        modelId = completion.modelId;
        if (providerId !== run.snapshot.providerId || modelId !== run.snapshot.modelId) {
          this.#update(run, { providerId, modelId });
        }
        await this.#waitAtSafePoint(run);
        if (completion.content && !streamed) {
          this.#emit({
            type: "model_token",
            runId: run.snapshot.id,
            token: completion.content,
          });
        }
        this.#emit({
          type: "model_end",
          runId: run.snapshot.id,
          providerId,
          modelId,
        });

        const decision = await strategy.decide(context, Object.freeze({
          content: completion.content,
          toolCallCount: completion.toolCalls?.length ?? 0,
        }));
        await this.#waitAtSafePoint(run);
        if (decision === "finish") {
          if (completion.content === undefined) throw new Error("Model returned no final answer");
          await strategy.afterTurn?.(context);
          run.controller.signal.throwIfAborted();
          await this.#closeOwnedExecution(run, "completed");
          run.controller.signal.throwIfAborted();
          this.#update(run, { status: "completed", output: completion.content });
          this.#emit({ type: "final", runId: run.snapshot.id, output: completion.content });
          return;
        }
        if (decision === "tools") {
          if (!completion.toolCalls?.length) throw new Error("No tool calls to dispatch");
          messages.push({
            role: "assistant",
            content: completion.content ?? "",
            reasoning: completion.reasoning,
            toolCalls: completion.toolCalls,
          });
          for (const toolCall of completion.toolCalls) {
            await this.#waitAtSafePoint(run);
            if (!strategy.useTools || !run.toolInvocationAllowed) {
              throw new ToolInvocationError(
                "forbidden",
                `Plugin ${run.ownerPluginId} cannot invoke tools from a loop`,
              );
            }
            this.#emit({
              type: "tool_start",
              runId: run.snapshot.id,
              toolId: toolCall.name,
              toolCallId: toolCall.id,
              input: toolCall.input,
            });
            run.activeToolCallId = toolCall.id;
            run.activeToolPluginId = this.tools.getProviderPluginId(
              toolCall.name,
              run.snapshot.id,
            );
            let output: JsonValue;
            const refreshExecutionClassification = async (): Promise<void> => {
              const summary = await execution.summary();
              this.tools.bindExecutionClassification(
                run.snapshot.id,
                run.ownerPluginId,
                execution.id,
                summary.classification,
              );
            };
            try {
              output = await wrapCall(strategy.wrapToolCall, context, () =>
                this.tools.invoke(toolCall.name, toolCall.input, {
                  callerPluginId: run.ownerPluginId,
                  runId: run.snapshot.id,
                  toolCallId: toolCall.id,
                  signal: run.controller.signal,
                  beforeAuthorization: refreshExecutionClassification,
                  beforeCommit: refreshExecutionClassification,
                  onInteraction: (interactionId) => {
                    if (!this.#announcedInteractionIds.has(interactionId)) {
                      this.#announcedInteractionIds.add(interactionId);
                      this.#update(run, { status: "waiting" });
                      this.#emit({
                        type: "interaction_wait",
                        runId: run.snapshot.id,
                        interactionId,
                        kind: "tool_approval",
                      });
                    }
                  },
                }),
              );
            } finally {
              run.activeToolCallId = undefined;
              run.activeToolPluginId = undefined;
            }
            run.controller.signal.throwIfAborted();
            this.#update(run, { status: "running" });
            messages.push({
              role: "tool",
              toolCallId: toolCall.id,
              content: JSON.stringify(output),
            });
            this.#emit({
              type: "tool_result",
              runId: run.snapshot.id,
              toolId: toolCall.name,
              toolCallId: toolCall.id,
              output,
            });
          }
        } else {
          if (typeof decision?.observation !== "string") throw new Error("Invalid loop decision");
          messages.push(
            { role: "assistant", content: completion.content ?? "", reasoning: completion.reasoning },
            { role: "user", content: decision.observation },
          );
        }
        await strategy.afterTurn?.(context);
      }
      throw new Error(`${strategy.id} loop exceeded its ${maxTurns}-turn budget`);
    } catch (error) {
      if (run.controller.signal.aborted) {
        if (run.snapshot.status !== "cancelled") {
          this.#update(run, { status: "cancelled", error: "Cancelled" });
        }
        await this.#closeOwnedExecution(run, "cancelled");
        return;
      }
      const message =
        error instanceof ToolInvocationError
          ? `${error.code}: ${error.message}`
          : error instanceof Error
            ? error.message
            : String(error);
      this.#update(run, { status: "failed", error: message });
      this.#emit({
        type: "failed",
        runId: run.snapshot.id,
        error: message,
      });
      await this.#closeOwnedExecution(run, "failed");
    } finally {
      this.#releasePolicy(run);
      await run.policyCleanup;
    }
  }

  // Abort catalog preparation promptly on cancel, but keep disposal in the
  // run's drain barrier. Both synchronous throws and rejections are observed.
  #releasePolicy(run: LoopRun): void {
    const policy = run.toolPolicy;
    if (!policy) return;
    run.toolPolicy = undefined;
    run.policyCleanup = (async () => {
      try {
        await policy.dispose();
      } catch (error) {
        this.#reportFailure(run, "tool policy disposal", error);
      }
    })();
  }

  async #closeOwnedExecution(
    run: LoopRun,
    outcome: "completed" | "failed" | "cancelled",
  ): Promise<void> {
    if (!run.ownsExecution || !run.execution) {
      return;
    }
    // A rejected completion close enters the failure path. Never issue a
    // second, conflicting close against an indeterminate durable outcome.
    run.ownsExecution = false;
    if (this.#stopped) {
      this.#reportFailure(run, "execution close", new Error("Shutdown deadline expired"));
      return;
    }
    try {
      await run.execution.close({
        outcome,
        reason: `Loop ${run.snapshot.id} ${outcome}`,
      });
    } catch (error) {
      this.#reportFailure(run, "execution close", error);
      if (outcome === "completed") throw new Error("Loop execution close failed", { cause: error });
    }
  }

  /** Apply a host projection, including late usage for terminal runs. */
  reportUsage(event: Omit<Extract<LoopEvent, { type: "usage" }>, "timestamp" | "type">): void {
    const { runId, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, costsByCurrency } = event;
    const pending = this.#runs.get(runId);
    const run = pending ?? this.#retention.get(runId);
    if (!run || pending?.forgetOnFinalize) return;
    const patch = { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, costsByCurrency };
    const snapshot = deepFreeze(loopRunSnapshotSchema.parse({
      ...run.snapshot, ...patch, updatedAt: new Date().toISOString(),
    }));
    if (pending) pending.snapshot = snapshot;
    this.#publish(snapshot);
    this.#emit({ type: "usage", runId, ...patch });
    if (!pending) this.#retention.retain(run.ownerPluginId, snapshot);
  }

  #belongsToActiveTool(
    run: LoopRun,
    interaction: {
      readonly kind: string;
      readonly source: {
        readonly pluginId: string;
        readonly toolCallId?: string | undefined;
      };
    },
  ): boolean {
    if (
      !run.activeToolCallId ||
      interaction.source.toolCallId !== run.activeToolCallId
    ) {
      return false;
    }
    return interaction.kind === "human_input"
      ? interaction.source.pluginId === run.activeToolPluginId
      : interaction.source.pluginId === run.ownerPluginId;
  }

  async #waitAtSafePoint(run: LoopRun): Promise<void> {
    run.controller.signal.throwIfAborted();
    if (!run.pauseRequested) {
      return;
    }
    this.#update(run, { status: "paused" });
    await new Promise<void>((resolve) => {
      const resume = (): void => {
        run.controller.signal.removeEventListener("abort", resume);
        if (run.resumeFromPause === resume) {
          run.resumeFromPause = undefined;
        }
        resolve();
      };
      run.resumeFromPause = resume;
      run.controller.signal.addEventListener("abort", resume, { once: true });
      if (!run.pauseRequested || run.controller.signal.aborted) {
        resume();
      }
    });
    run.controller.signal.throwIfAborted();
    this.#update(run, { status: "running" });
  }

  #update(
    run: LoopRun,
    patch: Partial<LoopRunSnapshot>,
  ): void {
    if (["completed", "failed", "cancelled"].includes(run.snapshot.status)) {
      return;
    }
    const previousStatus = run.snapshot.status;
    run.snapshot = deepFreeze(loopRunSnapshotSchema.parse({
      ...run.snapshot,
      ...patch,
      updatedAt: new Date().toISOString(),
    }));
    if (["completed", "failed", "cancelled"].includes(run.snapshot.status)) {
      if (run.ownerSignal && run.onOwnerAbort) {
        run.ownerSignal.removeEventListener("abort", run.onOwnerAbort);
      }
      this.#releasePolicy(run);
    }
    this.#publish(run.snapshot);
    if (run.snapshot.status !== previousStatus) {
      this.#emit({
        type: "state",
        runId: run.snapshot.id,
        status: run.snapshot.status,
      });
    }
  }

  #publish(snapshot: LoopRunSnapshot): void {
    for (const subscriber of this.#subscribers.values()) {
      Promise.resolve()
        .then(async () => subscriber(snapshot))
        .catch((error: unknown) =>
          console.error("[kernel] loop subscriber failed", error),
        );
    }
  }

  #emit(
    candidate: LoopEventCandidate,
  ): void {
    const event = deepFreeze(
      loopEventSchema.parse({
        ...candidate,
        timestamp: new Date().toISOString(),
      }),
    );
    if (this.#runs.get(event.runId)?.forgetOnFinalize) return;
    this.#retention.append(event);
    for (const subscription of this.#eventSubscribers.values()) {
      this.#deliverEvent(subscription, event);
    }
  }

  #deliverEvent(
    subscription: LoopEventSubscription,
    event: LoopEvent,
  ): void {
    if (subscription.runId !== event.runId) {
      return;
    }
    subscription.tail = subscription.tail
      .then(async () => {
        if (subscription.active) {
          await subscription.subscriber(event);
        }
      })
      .catch((error: unknown) =>
        console.error("[kernel] loop event subscriber failed", error),
      );
  }
}
