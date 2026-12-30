import { compactHistory, wrapCall } from "./loop-hooks";
import type { HostLoopStrategy, HostServices } from "./host-services";
import {
  loopEventSchema,
  loopRunSnapshotSchema,
  loopStartInputSchema,
  modelOperationKeySchema,
  type LoopEvent,
  type LoopRunSnapshot,
  type LoopStartInput,
} from "@borg-agent/contracts";
import type { Disposable, JsonValue, LoopStrategyContribution, ModelMessage } from "@borg-agent/plugin-sdk";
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
type ResolvedLoopStartInput = ParsedLoopStartInput & {
  readonly strategy: HostLoopStrategy;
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

export class LoopManager {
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
  readonly #eventHistory = new Map<string, LoopEvent[]>();
  readonly #announcedInteractionIds = new Set<string>();

  constructor(
    readonly models: ModelGateway,
    readonly executions: ExecutionSecurityService,
    readonly tools: ToolService,
    readonly costs: HostServices["costs"],
    readonly canInvokeTools: (pluginId: string) => boolean = (pluginId) =>
      pluginId === "kernel.loop",
    readonly personas?: HostServices["personas"],
    readonly prompts?: PromptAssembler,
    readonly workspaces?: WorkspaceService,
    readonly sandboxes?: HostServices["sandbox"],
    strategies: readonly HostLoopStrategy[] = [],
  ) {
    for (const strategy of strategies) {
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
    const { id, useTools, beforeModel, wrapModelCall, wrapToolCall, afterTurn, onCompact } = contribution;
    if (!id.startsWith(`${pluginId}.`) || !/^[a-z][a-z0-9.-]{1,159}$/.test(id)) {
      throw new Error(`Strategy id must be namespaced under ${pluginId}`);
    }
    if (this.#strategies.has(id)) throw new Error(`Duplicate strategy ${id}`);
    const controller = new AbortController();
    // Copy only public hooks. Plugin objects cannot supply a host code parser.
    const strategy: LoopStrategyContribution = {
      id,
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
    toolInvocationAllowed = this.canInvokeTools(ownerPluginId),
  ): Promise<LoopRunSnapshot> {
    ownerSignal?.throwIfAborted();
    const parsedInput = loopStartInputSchema.parse(candidate);
    const persona = this.personas
      ? parsedInput.personaId
        ? this.personas.get(parsedInput.personaId)
        : this.personas.getDefault()
      : undefined;
    if (this.personas && (!persona || persona.archived)) {
      throw new Error(`Persona ${parsedInput.personaId} is unavailable`);
    }
    if (persona && parsedInput.strategyId && parsedInput.strategyId !== persona.loopStrategy) {
      throw new Error("The selected persona fixes the loop strategy");
    }
    const strategyId = parsedInput.strategyId ?? persona?.loopStrategy ?? "react";
    const entry = this.#strategies.get(strategyId);
    const strategy = entry?.strategy ?? (strategyId === "react" ? { id: strategyId } : undefined);
    if (!strategy) throw new Error(`Loop strategy ${strategyId} is unavailable`);
    if (strategy.parseCode && persona?.loopStrategy !== strategyId) {
      throw new Error("Code execution requires a matching persona");
    }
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
    const workspaces = this.workspaces;
    const workspace = sessionId
      ? workspaces?.get(ownerPluginId, sessionId)
      : undefined;
    if (sessionId && !workspace) {
      throw new Error(`Workspace for session ${sessionId} is unavailable`);
    }
    const assembled =
      persona && this.prompts
        ? await this.prompts.assemble({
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
    const now = new Date().toISOString();
    const controller = new AbortController();
    let run: LoopRun;
    const onOwnerAbort = (): void => {
      this.cancel(run.snapshot.id, ownerPluginId);
    };
    run = {
      controller,
      ownerPluginId,
      toolInvocationAllowed,
      ownerSignal,
      onOwnerAbort: ownerSignal ? onOwnerAbort : undefined,
      ownsExecution: input.security.kind === "root",
      pauseRequested: false,
      snapshot: Object.freeze(loopRunSnapshotSchema.parse({
        id: randomUUID(),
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
    if (ownerSignal?.aborted) {
      this.cancel(run.snapshot.id, ownerPluginId);
      return run.snapshot;
    }
    this.#publish(run.snapshot);
    this.#emit({
      type: "state",
      runId: run.snapshot.id,
      status: "running",
    });
    void this.#execute(run, input);
    return run.snapshot;
  }

  get(
    runId: string,
    requesterPluginId?: string,
  ): LoopRunSnapshot | undefined {
    const run = this.#runs.get(runId);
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
    return [...this.#runs.values()]
      .filter(
        (run) =>
          requesterPluginId === undefined ||
          requesterPluginId === run.ownerPluginId,
      )
      .map(({ snapshot }) => snapshot)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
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
    const runIds = new Set(
      [...this.#runs.values()]
        .filter(({ ownerPluginId }) => ownerPluginId === pluginId)
        .map(({ snapshot }) => snapshot.id),
    );
    for (const runId of runIds) {
      this.cancel(runId, pluginId);
    }
    await Promise.allSettled(
      [...this.#eventSubscribers.values()]
        .filter(({ runId }) => runIds.has(runId))
        .map(({ tail }) => tail),
    );
  }

  shutdown(): void {
    for (const run of this.#runs.values()) {
      if (["running", "waiting", "paused"].includes(run.snapshot.status)) {
        this.cancel(run.snapshot.id);
      }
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
    if (!this.get(runId, requesterPluginId)) {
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
    for (const event of this.#eventHistory.get(runId) ?? []) {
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
        ? this.workspaces?.get(run.ownerPluginId, input.sessionId)
        : undefined;
      const persona = input.personaId
        ? this.personas?.get(input.personaId)
        : undefined;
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
      if (strategy.parseCode && !workspace) throw new Error("CodeAct requires a session workspace");
      if (strategy.parseCode && !this.sandboxes) throw new Error("Sandbox factory is unavailable");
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
              tools: strategy.useTools !== false && run.toolInvocationAllowed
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
        this.#refreshUsage(run, completion.providerId, completion.modelId);

        const fence = strategy.parseCode?.(completion.content ?? "");
        if (fence && this.sandboxes && workspace) {
          const result = await this.sandboxes.run({
            kind: fence.language === "python" ? "uv" : "node",
            root: workspace.rootPath,
            source: fence.source,
            signal: context.signal,
          });
          messages.push(
            { role: "assistant", content: completion.content ?? "" },
            { role: "user", content: `Sandbox exit ${result.exitCode}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}` },
          );
          await strategy.afterTurn?.(context);
          continue;
        }
        if (completion.toolCalls?.length) {
          messages.push({
            role: "assistant",
            content: completion.content ?? "",
            toolCalls: completion.toolCalls,
          });
          for (const toolCall of completion.toolCalls) {
            await this.#waitAtSafePoint(run);
            if (strategy.useTools === false || !run.toolInvocationAllowed) {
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
          await strategy.afterTurn?.(context);
          continue;
        }

        if (completion.content !== undefined) {
          await strategy.afterTurn?.(context);
          run.controller.signal.throwIfAborted();
          await this.#closeOwnedExecution(run, "completed");
          this.#update(run, {
            status: "completed",
            output: completion.content,
          });
          this.#emit({
            type: "final",
            runId: run.snapshot.id,
            output: completion.content,
          });
          return;
        }
        throw new Error("Model returned neither content nor tool calls");
      }
      throw new Error(`${strategy.id} loop exceeded its ${maxTurns}-turn budget`);
    } catch (error) {
      this.#refreshUsage(run, providerId, modelId);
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
      if (
        ["completed", "failed", "cancelled"].includes(
          run.snapshot.status,
        ) &&
        run.toolPolicy
      ) {
        await run.toolPolicy.dispose();
        run.toolPolicy = undefined;
      }
    }
  }

  async #closeOwnedExecution(
    run: LoopRun,
    outcome: "completed" | "failed" | "cancelled",
  ): Promise<void> {
    if (!run.ownsExecution || !run.execution) {
      return;
    }
    await run.execution.close({
      outcome,
      reason: `Loop ${run.snapshot.id} ${outcome}`,
    });
  }

  #refreshUsage(
    run: LoopRun,
    providerId?: string,
    modelId?: string,
  ): void {
    if (!this.costs) return;
    const totals = this.costs.totalForRun(run.snapshot.id);
    const records = this.costs.list(run.snapshot.id);
    if (records.length === 0) {
      return;
    }
    const latest = records.at(-1);
    const resolvedProviderId = providerId ?? latest?.providerId;
    const resolvedModelId = modelId ?? latest?.modelId;
    if (
      run.snapshot.inputTokens === totals.inputTokens &&
      run.snapshot.outputTokens === totals.outputTokens &&
      run.snapshot.cachedInputTokens === totals.cachedInputTokens &&
      run.snapshot.cacheWriteTokens === totals.cacheWriteTokens &&
      JSON.stringify(run.snapshot.costsByCurrency) ===
        JSON.stringify(totals.amountsByCurrency) &&
      run.snapshot.providerId === resolvedProviderId &&
      run.snapshot.modelId === resolvedModelId
    ) {
      return;
    }
    const usagePatch = {
      providerId: resolvedProviderId,
      modelId: resolvedModelId,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cachedInputTokens: totals.cachedInputTokens,
      cacheWriteTokens: totals.cacheWriteTokens,
      costsByCurrency: totals.amountsByCurrency,
    };
    if (["completed", "failed", "cancelled"].includes(run.snapshot.status)) {
      run.snapshot = Object.freeze(
        loopRunSnapshotSchema.parse({
          ...run.snapshot,
          ...usagePatch,
          updatedAt: new Date().toISOString(),
        }),
      );
      this.#publish(run.snapshot);
    } else {
      this.#update(run, usagePatch);
    }
    this.#emit({
      type: "usage",
      runId: run.snapshot.id,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cachedInputTokens: totals.cachedInputTokens,
      cacheWriteTokens: totals.cacheWriteTokens,
      costsByCurrency: totals.amountsByCurrency,
    });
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
    run.snapshot = Object.freeze(loopRunSnapshotSchema.parse({
      ...run.snapshot,
      ...patch,
      updatedAt: new Date().toISOString(),
    }));
    if (["completed", "failed", "cancelled"].includes(run.snapshot.status)) {
      if (run.ownerSignal && run.onOwnerAbort) {
        run.ownerSignal.removeEventListener("abort", run.onOwnerAbort);
      }
      void run.toolPolicy?.dispose();
      run.toolPolicy = undefined;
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
    const history = this.#eventHistory.get(event.runId) ?? [];
    history.push(event);
    if (history.length > 256) {
      history.shift();
    }
    this.#eventHistory.set(event.runId, history);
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
