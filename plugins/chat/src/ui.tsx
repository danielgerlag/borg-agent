import {
  embeddedContentSnapshotSchema,
  type EmbeddedContentSnapshot,
  type Persona,
  type WorkspaceFile,
  type WorkspacePreview,
} from "@borg-agent/contracts";
import {
  chatCreateSession,
  chatDeleteSession,
  chatDocumentSchema,
  chatGetSession,
  chatImportWorkspaceFiles,
  chatListSessions,
  chatListWorkspace,
  chatMessageAppended,
  chatPreviewWorkspaceFile,
  chatSendMessage,
  chatSessionDeleted,
  chatSessionUpdated,
  chatSpawnSubAgent,
  chatTurnCompleted,
  chatWorkspaceUpdated,
  emptyChatUsage,
  type ChatEntry,
  type ChatSession,
  type ChatUsage,
} from "./contract";
import { type Disposable, z } from "@borg-agent/plugin-sdk";
import { defineUiPlugin, type EmbeddedContentRendererProps } from "@borg-agent/plugin-sdk/desktop";
import { Button, Collapsible, Panel, TextField } from "@borg/ui-kit";
import {
  Bot,
  CircleAlert,
  FileText,
  FolderOpen,
  LoaderCircle,
  MessageSquarePlus,
  Send,
  Trash2,
} from "lucide-solid";
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  type Component,
} from "solid-js";
import { Dynamic, Portal } from "solid-js/web";
import { adoptChatDocument } from "./adopt-document";
import {
  activityCopy,
  describeTurnFailure,
  isFailureEntry,
  isToolEntry,
  toolLabel,
  type ChatLiveActivity,
} from "./chat-activity";
import { PersonaMark } from "./persona-mark";
import { createSkillsSettings } from "./skills-settings";

type ChatDocument = z.infer<typeof chatDocumentSchema>;

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/\bChat sessions\b/g, "Chats")
    .replace(/\bChat session\b/g, "Chat")
    .replace(/\bSessions\b/g, "Chats")
    .replace(/\bSession\b/g, "Chat")
    .replace(/\bchat sessions\b/gi, "chats")
    .replace(/\bchat session\b/gi, "chat")
    .replace(/\bsessions\b/gi, "chats")
    .replace(/\bsession\b/gi, "chat");
}

function displayTitle(title: string): string {
  return title === "New session" ? "New chat" : title;
}

function displayStatus(status: ChatSession["status"]): string {
  switch (status) {
    case "running":
      return "Thinking";
    case "waiting":
      return "Needs your input";
    case "error":
      return "Error";
    default:
      return "Ready";
  }
}

function formatChatUsage(usage: ChatUsage): string {
  const costs = Object.entries(usage.costsByCurrency)
    .map(([currency, amount]) => `${currency} ${amount.toFixed(4)}`)
    .join(" + ");
  const cache =
    usage.cachedInputTokens + usage.cacheWriteTokens > 0
      ? ` · cache ${usage.cachedInputTokens}/${usage.cacheWriteTokens}`
      : "";
  return `${usage.inputTokens} in · ${usage.outputTokens} out${cache} · ${costs || "no cost"}`;
}

function addChatUsage(base: ChatUsage, extra: ChatUsage): ChatUsage {
  const costsByCurrency: Record<string, number> = { ...base.costsByCurrency };
  for (const [currency, amount] of Object.entries(extra.costsByCurrency)) {
    costsByCurrency[currency] = (costsByCurrency[currency] ?? 0) + amount;
  }
  return {
    inputTokens: base.inputTokens + extra.inputTokens,
    outputTokens: base.outputTokens + extra.outputTokens,
    cachedInputTokens: base.cachedInputTokens + extra.cachedInputTokens,
    cacheWriteTokens: base.cacheWriteTokens + extra.cacheWriteTokens,
    costsByCurrency,
  };
}

function activityLabel(entry: ChatEntry): string {
  if (entry.role === "tool") {
    const toolId = entry.metadata?.toolId;
    return typeof toolId === "string"
      ? `Used ${toolLabel(toolId)}`
      : "Tool activity";
  }

  const kind = entry.metadata?.kind;
  const status = entry.metadata?.status;
  if (kind === "human_input" && entry.content.startsWith("Waiting for input")) {
    return "Requested your input";
  }
  if (status === "failed" || status === "failed_to_start") {
    return "An error occurred";
  }
  if (status === "cancelled") {
    return "Turn cancelled";
  }
  if (status === "interrupted") {
    return "Previous turn interrupted";
  }
  return "Conversation update";
}

function embeddedContent(
  entry: ChatEntry,
): EmbeddedContentSnapshot | undefined {
  const parsed = embeddedContentSnapshotSchema.safeParse(
    entry.metadata?.embeddedContent,
  );
  return parsed.success ? parsed.data : undefined;
}

export default defineUiPlugin<Component>({
  id: "borg.chat",
  activate(context) {
    const EmbeddedContent: Component<{
      readonly content: EmbeddedContentSnapshot;
    }> = (props) => {
      const renderer = context.ui.getEmbeddedContentRenderer(
        props.content.rendererId,
      );
      return (
        <Show
          when={renderer}
          fallback={
            <div
              class="mx-auto w-full max-w-[92%] rounded-xl border border-[var(--border)] bg-[var(--panel-muted)]/45 p-3 text-sm text-[var(--text-muted)]"
              data-testid="chat-embedded-content-unavailable"
            >
              Interactive content is unavailable.
            </div>
          }
        >
          {(match) => (
            <div
              class="mx-auto w-full max-w-[92%]"
              data-testid="chat-embedded-content"
              data-content-instance-id={props.content.instanceId}
            >
              <Dynamic
                component={
                  match().component as Component<EmbeddedContentRendererProps>
                }
                content={props.content}
              />
            </div>
          )}
        </Show>
      );
    };

    const ChatWorkspace: Component = () => {
      const [sessions, setSessions] = createSignal<readonly ChatSession[]>([]);
      const [nextCursor, setNextCursor] = createSignal<string>();
      const [unreadable, setUnreadable] = createSignal<readonly string[]>([]);
      const [loadingMore, setLoadingMore] = createSignal(false);
      const [document, setDocument] = createSignal<ChatDocument>();
      const [files, setFiles] = createSignal<readonly WorkspaceFile[]>([]);
      const [selectedPath, setSelectedPath] = createSignal<string>();
      const [preview, setPreview] = createSignal<WorkspacePreview>();
      const [personas, setPersonas] = createSignal<readonly Persona[]>([]);
      const [defaultPersonaId, setDefaultPersonaId] = createSignal("");
      const [draft, setDraft] = createSignal("");
      const [subAgentTask, setSubAgentTask] = createSignal("");
      const [streaming, setStreaming] = createSignal("");
      const [liveUsage, setLiveUsage] = createSignal<ChatUsage>();
      const [sending, setSending] = createSignal(false);
      const [spawningSubAgent, setSpawningSubAgent] = createSignal(false);
      const [composingNew, setComposingNew] = createSignal(false);
      const [workspaceOpen, setWorkspaceOpen] = createSignal(false);
      const [pendingCleanup, setPendingCleanup] = createSignal<string[]>([]);
      const [deleting, setDeleting] = createSignal(false);
      const [deleteCandidate, setDeleteCandidate] = createSignal<ChatSession>();
      const [initialLoadComplete, setInitialLoadComplete] = createSignal(false);
      const [error, setError] = createSignal<string>();
      const [liveActivity, setLiveActivity] = createSignal<ChatLiveActivity>();
      const [activeToolId, setActiveToolId] = createSignal<string>();
      const disposables: Disposable[] = [];
      let loopSubscription: Disposable | undefined;
      let subscribedRunId: string | undefined;
      let active = true;
      let selectionGeneration = 0;
      let refreshGeneration = 0;
      let loopGeneration = 0;
      let composerInput: HTMLInputElement | HTMLTextAreaElement | undefined;
      let conversationHeading: HTMLHeadingElement | undefined;
      let deleteTrigger: HTMLButtonElement | undefined;
      let deleteCancelButton: HTMLButtonElement | undefined;
      let deleteConfirmButton: HTMLButtonElement | undefined;

      const orderedSessions = createMemo(
        (): readonly {
          readonly session: ChatSession;
          readonly depth: number;
        }[] => {
          const available = sessions();
          const ids = new Set(available.map(({ id }) => id));
          const visited = new Set<string>();
          const ordered: { session: ChatSession; depth: number }[] = [];

          const visit = (session: ChatSession, depth: number): void => {
            if (visited.has(session.id)) {
              return;
            }
            visited.add(session.id);
            ordered.push({ session, depth });
            for (const child of available) {
              if (child.parentSessionId === session.id) {
                visit(child, depth + 1);
              }
            }
          };

          for (const session of available) {
            if (!session.parentSessionId || !ids.has(session.parentSessionId)) {
              visit(session, 0);
            }
          }
          for (const session of available) {
            visit(session, 0);
          }
          return ordered;
        },
      );

      const activePersona = createMemo((): Persona | undefined => {
        const personaId =
          document()?.session.personaId ?? defaultPersonaId();
        return personas().find(({ id }) => id === personaId);
      });

      const personaName = createMemo(
        () => activePersona()?.name ?? "Assistant",
      );

      const starterPrompts = createMemo(() => {
        const templates = activePersona()?.promptTemplates ?? [];
        if (templates.length > 0) {
          return templates.map((template) => ({
            id: template.id,
            label: template.name,
            prompt: template.prompt,
          }));
        }
        return [
          {
            id: "plan",
            label: "Plan a feature",
            prompt: "Help me plan a new feature",
          },
          {
            id: "review",
            label: "Review an approach",
            prompt: "Review an approach for bugs",
          },
          {
            id: "explain",
            label: "Explain the codebase",
            prompt: "Explain this codebase to me",
          },
        ];
      });

      const emptyConversation = createMemo(
        () =>
          initialLoadComplete() &&
          (document()?.entries.length ?? 0) === 0 &&
          !streaming() &&
          !liveActivity() &&
          !sending(),
      );

      const visibleActivity = createMemo((): ChatLiveActivity | undefined => {
        if (streaming()) {
          return undefined;
        }
        const live = liveActivity();
        if (live) {
          return live;
        }
        if (sending()) {
          return { kind: "thinking" };
        }
        const status = document()?.session.status;
        if (status === "running") {
          return { kind: "thinking" };
        }
        if (status === "waiting") {
          return {
            kind: "waiting",
            wait: "tool_approval",
            toolId: activeToolId(),
          };
        }
        return undefined;
      });

      const focusComposer = (): void => {
        queueMicrotask(() => composerInput?.focus());
      };

      const closeDeleteConfirmation = (restoreFocus = true): void => {
        setDeleteCandidate(undefined);
        if (restoreFocus) {
          queueMicrotask(() => deleteTrigger?.focus());
        }
      };

      createEffect(() => {
        if (deleteCandidate()) {
          const applicationRoot = globalThis.document.getElementById("root");
          applicationRoot?.setAttribute("inert", "");
          queueMicrotask(() => deleteCancelButton?.focus());
          onCleanup(() => applicationRoot?.removeAttribute("inert"));
        }
      });

      const abandonLoopSubscription = (): void => {
        loopGeneration += 1;
        const subscription = loopSubscription;
        loopSubscription = undefined;
        subscribedRunId = undefined;
        setStreaming("");
        setLiveUsage(undefined);
        setLiveActivity(undefined);
        setActiveToolId(undefined);
        if (subscription) {
          void subscription.dispose();
        }
      };

      const beginNewChat = (): void => {
        selectionGeneration += 1;
        refreshGeneration += 1;
        abandonLoopSubscription();
        setDocument(undefined);
        setFiles([]);
        setSelectedPath(undefined);
        setPreview(undefined);
        setDraft("");
        setSubAgentTask("");
        setError(undefined);
        setComposingNew(true);
        setWorkspaceOpen(false);
        setDeleteCandidate(undefined);
        focusComposer();
      };

      const refreshSessions = async (
        preferredSessionId?: string,
      ): Promise<void> => {
        const result = await context.bus.invoke(chatListSessions, {});
        if (!active) {
          return;
        }
        const currentSession = document()?.session;
        const keepSelected = currentSession && result.nextCursor &&
          !result.sessions.some(({ id }) => id === currentSession.id);
        setSessions(keepSelected ? [...result.sessions, currentSession] : result.sessions);
        setNextCursor(result.nextCursor);
        setUnreadable(result.unreadable ?? []);
        setPendingCleanup(result.pendingCleanup ?? []);

        const preferred = preferredSessionId
          ? result.sessions.find(({ id }) => id === preferredSessionId)
          : undefined;
        const currentId = document()?.session.id;
        const currentExists = result.sessions.some(({ id }) => id === currentId);

        if (preferred && preferred.id !== currentId) {
          await selectSession(preferred.id);
          return;
        }
        if (currentId && (currentExists || keepSelected)) {
          return;
        }
        if (composingNew()) {
          return;
        }
        for (const next of result.sessions) {
          try {
            await selectSession(next.id);
            return;
          } catch (error) {
            // An unreadable transcript should not hide the next healthy chat.
            if (!active || document() || composingNew()) return;
            if (!describeError(error).includes("is unreadable")) throw error;
            setUnreadable((keys) => [...keys, `sessions/${next.id}`]);
            setSessions((items) => items.filter(({ id }) => id !== next.id));
          }
        }
        beginNewChat();
      };

      const loadOlder = async (): Promise<void> => {
        const cursor = nextCursor();
        if (!cursor || loadingMore()) return;
        setLoadingMore(true);
        try {
          const result = await context.bus.invoke(chatListSessions, { cursor });
          if (!active || nextCursor() !== cursor) return;
          setSessions((current) => {
            const known = new Set(current.map(({ id }) => id));
            return [...current, ...result.sessions.filter(({ id }) => !known.has(id))];
          });
          setNextCursor(result.nextCursor);
          setUnreadable(result.unreadable ?? []);
        } catch (failure) {
          setError(describeError(failure));
        } finally {
          setLoadingMore(false);
        }
      };

      const subscribeRun = async (runId: string): Promise<void> => {
        if (loopSubscription && subscribedRunId === runId) {
          return;
        }
        const generation = ++loopGeneration;
        const previousSubscription = loopSubscription;
        loopSubscription = undefined;
        subscribedRunId = undefined;
        await previousSubscription?.dispose();
        setStreaming("");
        setLiveUsage(undefined);
        setLiveActivity({ kind: "thinking" });
        const subscription = await context.loops.subscribe(runId, (event) => {
          if (
            !active ||
            generation !== loopGeneration ||
            document()?.session.activeRunId !== runId
          ) {
            return;
          }
          if (event.type === "model_start") {
            setStreaming("");
            setLiveActivity({ kind: "thinking" });
          }
          if (event.type === "tool_start") {
            setActiveToolId(event.toolId);
            setLiveActivity({ kind: "tool", toolId: event.toolId });
          }
          if (event.type === "interaction_wait") {
            setLiveActivity({
              kind: "waiting",
              wait: event.kind,
              toolId: activeToolId(),
            });
          }
          if (event.type === "tool_result") {
            setActiveToolId(undefined);
            setLiveActivity({ kind: "thinking" });
          }
          if (event.type === "model_token") {
            setStreaming((current) => `${current}${event.token}`);
          }
          if (event.type === "usage") {
            setLiveUsage({
              inputTokens: event.inputTokens,
              outputTokens: event.outputTokens,
              cachedInputTokens: event.cachedInputTokens,
              cacheWriteTokens: event.cacheWriteTokens,
              costsByCurrency: event.costsByCurrency,
            });
          }
          if (event.type === "final" || event.type === "failed") {
            setStreaming("");
            setLiveActivity(undefined);
            setActiveToolId(undefined);
            void refreshSelected();
          }
        });
        if (
          !active ||
          generation !== loopGeneration ||
          document()?.session.activeRunId !== runId
        ) {
          subscription.dispose();
          return;
        }
        loopSubscription = subscription;
        subscribedRunId = runId;
      };

      const refreshSelected = async (): Promise<void> => {
        const sessionId = document()?.session.id;
        const selection = selectionGeneration;
        const refresh = ++refreshGeneration;
        if (!sessionId) {
          return;
        }
        const [next, workspace] = await Promise.all([
          context.bus.invoke(chatGetSession, { sessionId }),
          context.bus.invoke(chatListWorkspace, { sessionId }),
        ]);
        if (
          !active ||
          selection !== selectionGeneration ||
          refresh !== refreshGeneration ||
          document()?.session.id !== sessionId
        ) {
          return;
        }
        setDocument((current) => adoptChatDocument({ current, next }));
        setFiles(workspace.files);
        const selected = selectedPath();
        if (
          selected &&
          !workspace.files.some((file) => file.path === selected)
        ) {
          setSelectedPath(undefined);
          setPreview(undefined);
        }
        if (next.session.activeRunId) {
          await subscribeRun(next.session.activeRunId);
        } else if (loopSubscription) {
          abandonLoopSubscription();
        }
      };

      const selectSession = async (sessionId: string): Promise<void> => {
        setDeleteCandidate(undefined);
        const generation = ++selectionGeneration;
        refreshGeneration += 1;
        const [next, workspace] = await Promise.all([
          context.bus.invoke(chatGetSession, { sessionId }),
          context.bus.invoke(chatListWorkspace, { sessionId }),
        ]);
        if (!active || generation !== selectionGeneration) {
          return;
        }
        ++loopGeneration;
        const previousSubscription = loopSubscription;
        loopSubscription = undefined;
        subscribedRunId = undefined;
        await previousSubscription?.dispose();
        if (!active || generation !== selectionGeneration) {
          return;
        }
        setStreaming("");
        setDocument((current) => adoptChatDocument({ current, next }));
        setFiles(workspace.files);
        setSelectedPath(undefined);
        setPreview(undefined);
        setSubAgentTask("");
        setComposingNew(false);
        setError(undefined);
        if (next.entries.length === 0) {
          focusComposer();
        }
        if (next.session.activeRunId) {
          await subscribeRun(next.session.activeRunId);
        }
      };

      const loadPersonas = async (): Promise<void> => {
        const [available, defaultPersona] = await Promise.all([
          context.personas.list(true),
          context.personas.getDefault(),
        ]);
        if (!active) {
          return;
        }
        setPersonas(available);
        setDefaultPersonaId(defaultPersona.id);
      };

      const addEventSubscription = async (
        subscription: Promise<Disposable>,
      ): Promise<void> => {
        const disposable = await subscription;
        if (active) {
          disposables.push(disposable);
        } else {
          await disposable.dispose();
        }
      };

      onMount(() => {
        void addEventSubscription(
          context.bus.on(chatMessageAppended, ({ sessionId }) => {
            if (document()?.session.id === sessionId) {
              void refreshSelected();
            }
            void refreshSessions();
          }),
        );
        void addEventSubscription(
          context.bus.on(chatSessionUpdated, ({ session }) => {
            setSessions((current) => {
              const remaining = current.filter(({ id }) => id !== session.id);
              return [session, ...remaining].sort((left, right) =>
                right.updatedAt.localeCompare(left.updatedAt),
              );
            });
            if (document()?.session.id === session.id) {
              refreshGeneration += 1;
              setDocument((current) =>
                current ? { ...current, session } : current,
              );
              if (session.activeRunId) {
                void subscribeRun(session.activeRunId);
              } else {
                abandonLoopSubscription();
              }
              void refreshSelected();
            }
          }),
        );
        void addEventSubscription(
          context.bus.on(chatSessionDeleted, ({ sessionId }) => {
            if (deleteCandidate()?.id === sessionId) {
              setDeleteCandidate(undefined);
            }
            setSessions((current) =>
              current.filter(({ id }) => id !== sessionId),
            );
            if (document()?.session.id === sessionId) {
              selectionGeneration += 1;
              refreshGeneration += 1;
              abandonLoopSubscription();
              setDocument(undefined);
              setFiles([]);
              setSelectedPath(undefined);
              setPreview(undefined);
              setDraft("");
              setComposingNew(false);
              setWorkspaceOpen(false);
              void refreshSessions();
            }
          }),
        );
        void addEventSubscription(
          context.bus.on(chatTurnCompleted, ({ sessionId }) => {
            if (document()?.session.id === sessionId) {
              setStreaming("");
              void refreshSelected();
            }
            void refreshSessions();
          }),
        );
        void addEventSubscription(
          context.bus.on(chatWorkspaceUpdated, ({ sessionId }) => {
            if (document()?.session.id === sessionId) {
              void refreshSelected();
            }
          }),
        );
        void refreshSessions()
          .catch((failure: unknown) => setError(describeError(failure)))
          .finally(() => {
            if (active) {
              setInitialLoadComplete(true);
            }
          });
        void loadPersonas().catch((failure: unknown) =>
          setError(describeError(failure)),
        );
      });

      onCleanup(() => {
        active = false;
        selectionGeneration += 1;
        refreshGeneration += 1;
        loopGeneration += 1;
        loopSubscription?.dispose();
        for (const disposable of disposables) {
          void disposable.dispose();
        }
      });

      const deleteSession = async (sessionId: string): Promise<void> => {
        if (deleting()) return;
        setDeleting(true);
        setError(undefined);
        try {
          const result = await context.bus.invoke(chatDeleteSession, { sessionId });
          if (document()?.session.id === sessionId) {
            selectionGeneration += 1;
            refreshGeneration += 1;
            abandonLoopSubscription();
            setDocument(undefined);
            setFiles([]);
            setSelectedPath(undefined);
            setPreview(undefined);
            setDraft("");
            setComposingNew(false);
            setWorkspaceOpen(false);
          }
          await refreshSessions();
          if (result.cleanupPending) {
            setPendingCleanup((ids) => [...new Set([...ids, sessionId])]);
          }
          queueMicrotask(() => {
            if (document()) {
              conversationHeading?.focus();
            } else {
              composerInput?.focus();
            }
          });
        } catch (failure) {
          setError(describeError(failure));
          queueMicrotask(() => deleteTrigger?.focus());
        } finally {
          setDeleting(false);
        }
      };

      const send = async (): Promise<void> => {
        const text = draft().trim();
        const selectedSessionId = document()?.session.id;
        const startsNewChat = !selectedSessionId && composingNew();
        const generation = selectionGeneration;
        if (
          (!selectedSessionId && !startsNewChat) ||
          !text ||
          sending()
        ) {
          return;
        }
        setSending(true);
        setError(undefined);
        setLiveActivity({ kind: "thinking" });
        setDraft("");
        let sessionId = selectedSessionId;
        let createdSession = false;
        let initialStartError: string | undefined;
        try {
          if (!sessionId) {
            const created = await context.bus.invoke(chatCreateSession, {
              initialMessage: text,
            });
            sessionId = created.sessionId;
            createdSession = true;
            initialStartError = created.startError;
          } else {
            await context.bus.invoke(chatSendMessage, {
              sessionId,
              text,
            });
          }

          if (!active) {
            return;
          }
          if (
            startsNewChat &&
            generation === selectionGeneration &&
            composingNew()
          ) {
            await refreshSessions(sessionId);
          } else if (
            generation === selectionGeneration &&
            document()?.session.id === sessionId
          ) {
            await refreshSelected();
            await refreshSessions();
          } else {
            await refreshSessions();
          }
          if (
            initialStartError &&
            document()?.session.id === sessionId
          ) {
            setLiveActivity(undefined);
            setError(describeError(initialStartError));
          }
        } catch (failure) {
          if (!active) {
            return;
          }

          let accepted = false;
          let inspected = false;
          let rolledBack = false;
          if (sessionId) {
            try {
              const persisted = await context.bus.invoke(chatGetSession, {
                sessionId,
              });
              inspected = true;
              accepted = persisted.entries.some(
                (entry) => entry.role === "user" && entry.content === text,
              );
            } catch {
              // The chat may already have been rolled back by the main plugin.
            }
          }
          if (createdSession && sessionId && inspected && !accepted) {
            try {
              await context.bus.invoke(chatDeleteSession, { sessionId });
              rolledBack = true;
            } catch {
              // Keep the empty chat visible if durable rollback also fails.
            }
          }

          const stillCurrent =
            generation === selectionGeneration &&
            (startsNewChat
              ? composingNew()
              : document()?.session.id === sessionId);
          if (sessionId && stillCurrent) {
            if (createdSession && !accepted && rolledBack) {
              beginNewChat();
              await refreshSessions().catch(() => undefined);
            } else if (startsNewChat) {
              await refreshSessions(sessionId).catch(() => undefined);
            } else {
              await refreshSelected().catch(() => undefined);
            }
          }
          if (!accepted && stillCurrent) {
            setDraft((current) => current.trim() || text);
            focusComposer();
          }
          if (stillCurrent) {
            setLiveActivity(undefined);
            setError(describeError(failure));
          }
        } finally {
          if (active) {
            setSending(false);
          }
        }
      };

      const spawnSubAgent = async (): Promise<void> => {
        const parentSessionId = document()?.session.id;
        const task = subAgentTask().trim();
        const generation = selectionGeneration;
        if (!parentSessionId || !task || spawningSubAgent()) {
          return;
        }
        setError(undefined);
        setSpawningSubAgent(true);
        try {
          const result = await context.bus.invoke(chatSpawnSubAgent, {
            parentSessionId,
            task,
          });
          setSubAgentTask("");
          if (
            active &&
            generation === selectionGeneration &&
            document()?.session.id === parentSessionId
          ) {
            await refreshSessions(result.childSessionId);
          } else {
            await refreshSessions();
          }
        } catch (failure) {
          setError(describeError(failure));
        } finally {
          if (active) {
            setSpawningSubAgent(false);
          }
        }
      };

      const textPreview = createMemo(() => {
        const value = preview();
        return value?.kind === "text" ? value : undefined;
      });
      const imagePreview = createMemo(() => {
        const value = preview();
        return value?.kind === "image" ? value : undefined;
      });
      const binaryPreview = createMemo(() => {
        const value = preview();
        return value?.kind === "binary" ? value : undefined;
      });

      const isComposerTarget = (event: Event): boolean => {
        const target = event.target;
        return target instanceof Node && composerInput?.contains(target) === true;
      };

      const hasOsFiles = (event: DragEvent): boolean =>
        event.dataTransfer?.types.includes("Files") === true;

      const importNativePaths = async (
        nativePaths: readonly string[],
      ): Promise<void> => {
        const sessionId = document()?.session.id;
        if (!sessionId || nativePaths.length === 0) {
          return;
        }
        setError(undefined);
        try {
          const result = await context.bus.invoke(chatImportWorkspaceFiles, {
            sessionId,
            nativePaths: nativePaths.slice(0, 50),
          });
          if (!active || document()?.session.id !== sessionId) {
            return;
          }
          setFiles(result.files);
          setWorkspaceOpen(true);
        } catch (failure) {
          if (active) {
            setError(describeError(failure));
          }
        }
      };

      const previewFile = async (relativePath: string): Promise<void> => {
        const sessionId = document()?.session.id;
        if (!sessionId) {
          return;
        }
        setSelectedPath(relativePath);
        try {
          const next = await context.bus.invoke(chatPreviewWorkspaceFile, {
            sessionId,
            path: relativePath,
          });
          if (
            !active ||
            document()?.session.id !== sessionId ||
            selectedPath() !== relativePath
          ) {
            return;
          }
          setPreview(next);
        } catch (failure) {
          if (
            active &&
            document()?.session.id === sessionId &&
            selectedPath() === relativePath
          ) {
            setPreview(undefined);
            setError(describeError(failure));
          }
        }
      };

      const importDropped = (event: DragEvent): void => {
        const transferred = event.dataTransfer?.files;
        if (!transferred || transferred.length === 0) {
          return;
        }
        const nativePaths: string[] = [];
        for (const file of transferred) {
          const nativePath = context.files.getPathForFile(file);
          if (nativePath.length > 0) {
            nativePaths.push(nativePath);
          }
        }
        void importNativePaths(nativePaths);
      };

      const onWorkspaceDragOver = (event: DragEvent): void => {
        if (!document() || !hasOsFiles(event) || isComposerTarget(event)) {
          return;
        }
        event.preventDefault();
        if (event.dataTransfer) {
          event.dataTransfer.dropEffect = "copy";
        }
      };

      const onWorkspaceDrop = (event: DragEvent): void => {
        if (!document() || isComposerTarget(event) || !hasOsFiles(event)) {
          return;
        }
        event.preventDefault();
        importDropped(event);
      };

      const onFilesKeyDown = (event: KeyboardEvent): void => {
        const meta = event.metaKey || event.ctrlKey;
        if (!meta) {
          return;
        }
        const sessionId = document()?.session.id;
        if (!sessionId) {
          return;
        }
        if (event.key === "c" || event.key === "C") {
          const path = selectedPath();
          if (!path) {
            return;
          }
          event.preventDefault();
          void context.files
            .copyWorkspaceFiles(sessionId, [path])
            .catch((failure: unknown) => setError(describeError(failure)));
          return;
        }
        if (event.key === "v" || event.key === "V") {
          event.preventDefault();
          void context.files
            .readClipboardPaths()
            .then((nativePaths) => importNativePaths(nativePaths))
            .catch((failure: unknown) => setError(describeError(failure)));
        }
      };

      return (
        <section
          class="relative h-full min-h-0 overflow-hidden bg-[var(--panel)]"
          data-testid="chat-workspace"
          onDragOver={onWorkspaceDragOver}
          onDrop={onWorkspaceDrop}
        >
          <div
            class="grid h-full min-h-0 grid-cols-[13rem_minmax(20rem,1fr)] grid-rows-[minmax(0,1fr)]"
            inert={deleteCandidate() !== undefined}
          >
            <aside class="flex min-h-0 flex-col border-r border-[var(--border)] bg-[var(--panel-muted)]/45 p-3">
              <button
                type="button"
                class="flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)] px-3 py-2.5 text-sm font-semibold text-[var(--background)]"
                disabled={sending()}
                onClick={beginNewChat}
                data-testid="chat-new-session"
              >
                <MessageSquarePlus aria-hidden="true" size={16} />
                New chat
              </button>
              <div
                class="mt-3 grid min-h-0 flex-1 gap-1 overflow-y-auto"
                data-testid="chat-session-list"
              >
                <For
                  each={orderedSessions()}
                  fallback={
                    <p class="px-3 py-4 text-center text-xs text-[var(--text-subtle)]">
                      No saved chats yet.
                    </p>
                  }
                >
                  {({ session, depth }) => (
                    <div
                      classList={{
                        "border-l border-[var(--border)] pl-2": depth > 0,
                      }}
                      style={{
                        "margin-left": `${Math.min(depth, 4) * 0.625}rem`,
                      }}
                      data-chat-depth={depth}
                    >
                      <button
                        type="button"
                        class="w-full rounded-xl px-3 py-2.5 text-left text-sm transition hover:bg-[var(--panel)]"
                        classList={{
                          "bg-[var(--panel)] text-[var(--accent)]":
                            document()?.session.id === session.id,
                        }}
                        onClick={() => void selectSession(session.id).catch((error: unknown) =>
                          setError(describeError(error)),
                        )}
                        data-testid={`chat-session-item-${session.id}`}
                      >
                        <span class="block truncate font-medium">
                          {displayTitle(session.title)}
                        </span>
                        <span class="mt-1 block text-[10px] uppercase tracking-wider text-[var(--text-subtle)]">
                          {session.parentSessionId ? "Child chat · " : ""}
                          {displayStatus(session.status)}
                        </span>
                      </button>
                    </div>
                  )}
                </For>
                <Show when={nextCursor()}>
                  <Button variant="secondary" size="sm" disabled={loadingMore()} onClick={() => void loadOlder()}
                    data-testid="chat-load-older">
                    Load older chats
                  </Button>
                </Show>
              </div>
              <Show when={unreadable().length > 0}>
                <p role="alert" class="mt-2 text-xs text-[var(--text-muted)]">
                  Some saved chat records could not be read. Their data was left unchanged.
                </p>
              </Show>
            </aside>

            <div class="flex min-h-0 min-w-0 flex-col">
              <header class="flex items-center justify-between border-b border-[var(--border)] px-5 py-3">
                <div class="min-w-0">
                  <h2
                    ref={(element) => {
                      conversationHeading = element;
                    }}
                    class="truncate font-semibold outline-none"
                    tabIndex={-1}
                  >
                    {displayTitle(document()?.session.title ?? "New chat")}
                  </h2>
                  <p
                    class="text-xs"
                    classList={{
                      "text-[var(--accent)]":
                        document()?.session.status === "running" ||
                        document()?.session.status === "waiting",
                      "text-[var(--danger)]":
                        document()?.session.status === "error",
                      "text-[var(--text-muted)]":
                        document()?.session.status === "idle" ||
                        document()?.session.status === undefined,
                    }}
                    data-testid="chat-session-status"
                  >
                    {displayStatus(document()?.session.status ?? "idle")}
                  </p>
                  <p
                    class="flex items-center gap-2 text-xs text-[var(--text-subtle)]"
                    data-testid="chat-session-persona"
                  >
                    <Show when={activePersona()}>
                      {(persona) => <PersonaMark persona={persona()} class="size-5 text-[9px]" />}
                    </Show>
                    Talking with {personaName()}
                  </p>
                  <Show when={document()}>
                    {(current) => (
                      <p
                        class="text-xs text-[var(--text-subtle)]"
                        data-testid="chat-session-usage"
                      >
                        {formatChatUsage(
                          current().session.activeRunId && liveUsage()
                            ? addChatUsage(
                                current().session.usage ?? emptyChatUsage,
                                liveUsage()!,
                              )
                            : (current().session.usage ?? emptyChatUsage),
                        )}
                      </p>
                    )}
                  </Show>
                </div>
                <Show when={document()}>
                  <div class="ml-3 flex items-center gap-1">
                    <button
                      type="button"
                      class="flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs text-[var(--text-muted)] hover:bg-[var(--panel-muted)] hover:text-[var(--text)]"
                      aria-controls="chat-workspace-browser"
                      aria-expanded={workspaceOpen()}
                      onClick={() => setWorkspaceOpen((open) => !open)}
                      data-testid="chat-workspace-toggle"
                    >
                      <FolderOpen aria-hidden="true" size={15} />
                      Files
                    </button>
                    <button
                      ref={(element) => {
                        deleteTrigger = element;
                      }}
                      type="button"
                      disabled={deleting()}
                      aria-label="Delete conversation"
                      class="rounded-lg p-2 text-[var(--text-subtle)] hover:bg-[var(--danger)]/10 hover:text-[var(--danger)]"
                      onClick={() => {
                        const selected = document()?.session;
                        if (selected) {
                          setDeleteCandidate(selected);
                        }
                      }}
                      data-testid="chat-delete-session"
                    >
                      <Trash2 aria-hidden="true" size={16} />
                    </button>
                  </div>
                </Show>
              </header>

              <div class="flex min-h-0 flex-1">
                <main class="flex min-h-0 min-w-0 flex-1 flex-col">
                  <div
                    class="min-h-0 flex-1 space-y-4 overflow-y-auto p-5"
                    data-testid="chat-transcript"
                  >
                    <Show when={emptyConversation()}>
                      <div
                        class="mx-auto flex min-h-[360px] max-w-xl flex-col items-center justify-center text-center"
                        data-testid="chat-empty-state"
                      >
                        <div class="flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--accent)]/10 text-[var(--accent)]">
                          <Bot aria-hidden="true" size={24} />
                        </div>
                        <h3 class="mt-4 text-lg font-semibold">
                          What can we work on?
                        </h3>
                        <p class="mt-2 max-w-md text-sm text-[var(--text-muted)]">
                          Start a conversation with {personaName()}, or choose a
                          prompt to get moving.
                        </p>
                        <div class="mt-6 grid w-full gap-2 sm:grid-cols-3">
                          <For each={starterPrompts()}>
                            {(item, index) => (
                              <button
                                type="button"
                                class="rounded-xl border border-[var(--border)] bg-[var(--panel-muted)]/45 px-3 py-3 text-left text-xs leading-relaxed transition hover:border-[var(--accent)] hover:bg-[var(--accent)]/5"
                                onClick={() => {
                                  setDraft(item.prompt);
                                  focusComposer();
                                }}
                                data-testid="chat-prompt-suggestion"
                                data-prompt-index={index()}
                              >
                                {item.label}
                              </button>
                            )}
                          </For>
                        </div>
                      </div>
                    </Show>

                    <For each={document()?.entries ?? []}>
                      {(entry) => {
                        const content = embeddedContent(entry);
                        const failure = isFailureEntry(entry)
                          ? describeTurnFailure(entry.content)
                          : undefined;
                        return (
                          <Show
                            when={content}
                            fallback={
                              <Show
                                when={failure}
                                fallback={
                                  <Show
                                    when={
                                      isToolEntry(entry) ||
                                      entry.role === "event"
                                    }
                                    fallback={
                                      <div
                                        class="max-w-[85%] rounded-2xl border border-[var(--border)] px-4 py-3 text-sm"
                                        classList={{
                                          "ml-auto bg-[var(--accent)]/10":
                                            entry.role === "user",
                                          "bg-[var(--panel-muted)]":
                                            entry.role === "assistant",
                                          "mx-auto border-transparent bg-transparent text-xs text-[var(--text-muted)]":
                                            entry.role === "system",
                                        }}
                                        data-testid="chat-message"
                                        data-message-id={entry.id}
                                        data-role={entry.role}
                                      >
                                        <p class="whitespace-pre-wrap">
                                          {entry.content}
                                        </p>
                                      </div>
                                    }
                                  >
                                    <div
                                      class="mx-auto w-full max-w-[92%] rounded-xl border border-[var(--border)] bg-[var(--panel-muted)]/35 px-3 py-2 text-sm"
                                      data-testid="chat-message"
                                      data-message-id={entry.id}
                                      data-role={entry.role}
                                    >
                                      <Collapsible
                                        class="mt-1 rounded-none border-0 bg-transparent p-0"
                                        triggerClass="text-xs font-normal text-[var(--text-subtle)]"
                                        trigger={activityLabel(entry)}
                                      >
                                        <p class="whitespace-pre-wrap text-xs text-[var(--text-muted)]">
                                          {entry.content}
                                        </p>
                                      </Collapsible>
                                    </div>
                                  </Show>
                                }
                              >
                                {(failed) => (
                                  <div
                                    class="mx-auto w-full max-w-[92%] rounded-xl border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-4 py-3 text-sm"
                                    data-testid="chat-message"
                                    data-message-id={entry.id}
                                    data-role={entry.role}
                                    data-status="failed"
                                  >
                                    <div class="flex items-start gap-2 text-[var(--danger)]">
                                      <CircleAlert
                                        aria-hidden="true"
                                        size={16}
                                        class="mt-0.5 shrink-0"
                                      />
                                      <div>
                                        <p class="font-medium">
                                          {failed().title}
                                        </p>
                                        <p
                                          class="mt-1 whitespace-pre-wrap text-xs text-[var(--text-muted)]"
                                          data-testid="chat-turn-error"
                                        >
                                          {failed().detail}
                                        </p>
                                      </div>
                                    </div>
                                  </div>
                                )}
                              </Show>
                            }
                          >
                            {(snapshot) => (
                              <EmbeddedContent content={snapshot()} />
                            )}
                          </Show>
                        );
                      }}
                    </For>
                    <Show when={streaming()}>
                      {(content) => (
                        <div
                          class="max-w-[85%] rounded-2xl border border-[var(--accent)]/30 bg-[var(--panel-muted)] px-4 py-3 text-sm whitespace-pre-wrap"
                          data-testid="chat-streaming-message"
                        >
                          {content()}
                        </div>
                      )}
                    </Show>
                  </div>

                  <Show when={visibleActivity()}>
                    {(activity) => (
                      <div
                        class="flex items-center gap-2 border-t border-[var(--border)] px-5 py-3 text-sm"
                        classList={{
                          "text-[var(--accent)]":
                            activity().kind !== "waiting",
                          "text-[var(--accent)] bg-[var(--accent)]/8":
                            activity().kind === "waiting",
                        }}
                        data-testid="chat-live-activity"
                        data-activity={activity().kind}
                      >
                        <Show
                          when={activity().kind === "waiting"}
                          fallback={
                            <LoaderCircle
                              aria-hidden="true"
                              size={16}
                              class="shrink-0 animate-spin"
                            />
                          }
                        >
                          <CircleAlert
                            aria-hidden="true"
                            size={16}
                            class="shrink-0"
                          />
                        </Show>
                        <p>{activityCopy(activity())}</p>
                      </div>
                    )}
                  </Show>

                  <Show when={pendingCleanup()[0]}>
                    {(sessionId) => (
                      <div role="alert" class="flex items-center justify-between gap-2 px-5 py-3 text-sm">
                        <p>Chat removed. Cleanup is pending and will retry on restart.</p>
                        <Button size="sm" disabled={deleting()} onClick={() => void deleteSession(sessionId())}
                          data-testid="chat-retry-cleanup">
                          Retry cleanup
                        </Button>
                      </div>
                    )}
                  </Show>
                  <Show when={error()}>
                    {(message) => (
                      <div
                        class="flex items-start gap-2 border-t border-[var(--danger)]/40 bg-[var(--danger)]/10 px-5 py-3 text-sm text-[var(--danger)]"
                        role="alert"
                        data-testid="chat-composer-error"
                      >
                        <CircleAlert
                          aria-hidden="true"
                          size={16}
                          class="mt-0.5 shrink-0"
                        />
                        <p class="whitespace-pre-wrap">{message()}</p>
                      </div>
                    )}
                  </Show>

                  <Show when={document()}>
                    <Collapsible
                      class="rounded-none border-x-0 border-b-0 bg-[var(--panel-muted)]/20 p-0"
                      triggerClass="px-5 py-2.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text)]"
                      trigger="Advanced conversation"
                      data-testid="chat-advanced-conversation"
                    >
                      <div class="grid gap-2 border-t border-[var(--border)] px-5 py-3 sm:grid-cols-[minmax(0,1fr)_auto]">
                        <TextField
                          id="chat-subagent-task"
                          value={subAgentTask()}
                          onChange={setSubAgentTask}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              void spawnSubAgent();
                            }
                          }}
                          size="sm"
                          placeholder="Delegate a task to a child chat"
                          aria-label="Task for child chat"
                          data-testid="chat-subagent-task"
                        />
                        <button
                          type="button"
                          class="rounded-lg border border-[var(--border)] px-3 py-2 text-xs hover:border-[var(--accent)] disabled:opacity-40"
                          disabled={
                            !subAgentTask().trim() || spawningSubAgent()
                          }
                          onClick={() => void spawnSubAgent()}
                          data-testid="chat-spawn-subagent"
                        >
                          {spawningSubAgent()
                            ? "Creating child chat…"
                            : "Create child chat"}
                        </button>
                      </div>
                    </Collapsible>
                  </Show>

                  <Show
                    when={
                      (activePersona()?.promptTemplates.length ?? 0) > 0
                    }
                  >
                    <div class="flex flex-wrap gap-2 border-t border-[var(--border)] px-4 pt-3">
                      <For each={activePersona()?.promptTemplates ?? []}>
                        {(template) => (
                          <button
                            type="button"
                            class="rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--text-muted)] hover:border-[var(--accent)] hover:text-[var(--text)]"
                            data-testid={`chat-template-${template.id}`}
                            onClick={() => {
                              setDraft(template.prompt);
                              focusComposer();
                            }}
                          >
                            {template.name}
                          </button>
                        )}
                      </For>
                    </div>
                  </Show>
                  <div class="flex gap-3 border-t border-[var(--border)] p-4">
                    <TextField
                      class="min-w-0 flex-1"
                      inputClass="resize-none py-2.5 transition focus:ring-2 focus:ring-[var(--accent)]/15"
                      rows={2}
                      value={draft()}
                      onChange={setDraft}
                      ref={(element) => {
                        composerInput = element;
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.shiftKey) {
                          event.preventDefault();
                          void send();
                        }
                      }}
                      placeholder={
                        document()
                          ? "Reply to this conversation"
                          : "What would you like to work on?"
                      }
                      aria-label="Message"
                      data-testid="chat-composer-input"
                    />
                    <button
                      type="button"
                      class="self-end rounded-xl bg-[var(--accent)] p-3 text-[var(--background)] disabled:opacity-40"
                      disabled={
                        !draft().trim() ||
                        sending() ||
                        (!document() && !composingNew())
                      }
                      onClick={() => void send()}
                      data-testid="chat-send"
                      aria-label={sending() ? "Sending message" : "Send message"}
                    >
                      <Send aria-hidden="true" size={17} />
                    </button>
                  </div>
                </main>

                <Show when={workspaceOpen() && document()}>
                  <aside
                    id="chat-workspace-browser"
                    class="flex w-72 shrink-0 flex-col overflow-y-auto border-l border-[var(--border)] bg-[var(--panel-muted)]/30 p-4 outline-none"
                    data-testid="chat-workspace-browser"
                    tabIndex={0}
                    onKeyDown={onFilesKeyDown}
                    onDragOver={onWorkspaceDragOver}
                    onDrop={onWorkspaceDrop}
                  >
                    <div class="flex items-center justify-between gap-2">
                      <div class="flex items-center gap-2">
                        <FolderOpen
                          aria-hidden="true"
                          size={17}
                          class="text-[var(--accent)]"
                        />
                        <h3 class="text-sm font-semibold">Workspace files</h3>
                      </div>
                      <button
                        type="button"
                        class="rounded-md px-2 py-1 text-[10px] text-[var(--text-subtle)] hover:bg-[var(--panel)] hover:text-[var(--text)]"
                        onClick={() => setWorkspaceOpen(false)}
                        data-testid="chat-workspace-close"
                      >
                        Close
                      </button>
                    </div>
                    <div class="mt-4 grid gap-2">
                      <For
                        each={files()}
                        fallback={
                          <p class="text-xs text-[var(--text-subtle)]">
                            Drop files here, or paste from Finder, Explorer, or
                            Files.
                          </p>
                        }
                      >
                        {(file) => (
                          <button
                            type="button"
                            class="flex items-start gap-2 rounded-lg border border-[var(--border)] px-2.5 py-2 text-left hover:bg-[var(--panel)]"
                            classList={{
                              "border-[var(--accent)] bg-[var(--panel)] text-[var(--accent)]":
                                selectedPath() === file.path,
                            }}
                            data-testid="chat-workspace-file"
                            data-path={file.path}
                            draggable="true"
                            onClick={() => void previewFile(file.path)}
                            onDragStart={(event) => {
                              event.preventDefault();
                              const sessionId = document()?.session.id;
                              if (!sessionId) {
                                return;
                              }
                              setSelectedPath(file.path);
                              context.files.startDrag(sessionId, [file.path]);
                            }}
                          >
                            <FileText
                              aria-hidden="true"
                              size={14}
                              class="mt-0.5 shrink-0 text-[var(--text-muted)]"
                            />
                            <div class="min-w-0">
                              <p class="break-all text-xs">{file.path}</p>
                              <p class="mt-1 text-[10px] text-[var(--text-subtle)]">
                                {file.size} bytes
                              </p>
                            </div>
                          </button>
                        )}
                      </For>
                    </div>
                    <Show when={preview()}>
                      <div
                        class="mt-4 border-t border-[var(--border)] pt-4"
                        data-testid="chat-workspace-preview"
                      >
                        <Show when={textPreview()}>
                          {(current) => (
                            <pre class="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--border)] bg-[var(--background)] p-2 text-[11px] leading-5">
                              {current().content}
                            </pre>
                          )}
                        </Show>
                        <Show when={imagePreview()}>
                          {(current) => (
                            <img
                              class="max-h-48 w-full rounded-lg object-contain"
                              src={`data:${current().mimeType};base64,${current().content}`}
                              alt={current().path}
                            />
                          )}
                        </Show>
                        <Show when={binaryPreview()}>
                          {(current) => (
                            <div>
                              <p class="text-xs text-[var(--text-muted)]">
                                This file can't be previewed.
                              </p>
                              <div class="mt-2 flex gap-2">
                                <button
                                  type="button"
                                  class="rounded-md px-2 py-1 text-[10px] text-[var(--text)] hover:bg-[var(--panel)]"
                                  data-testid="chat-workspace-open"
                                  onClick={() => {
                                    const sessionId = document()?.session.id;
                                    if (!sessionId) {
                                      return;
                                    }
                                    void context.files
                                      .openWorkspaceFile(
                                        sessionId,
                                        current().path,
                                      )
                                      .catch((failure: unknown) =>
                                        setError(describeError(failure)),
                                      );
                                  }}
                                >
                                  Open
                                </button>
                                <button
                                  type="button"
                                  class="rounded-md px-2 py-1 text-[10px] text-[var(--text)] hover:bg-[var(--panel)]"
                                  data-testid="chat-workspace-reveal"
                                  onClick={() => {
                                    const sessionId = document()?.session.id;
                                    if (!sessionId) {
                                      return;
                                    }
                                    void context.files
                                      .revealWorkspaceFile(
                                        sessionId,
                                        current().path,
                                      )
                                      .catch((failure: unknown) =>
                                        setError(describeError(failure)),
                                      );
                                  }}
                                >
                                  Reveal in folder
                                </button>
                              </div>
                            </div>
                          )}
                        </Show>
                      </div>
                    </Show>
                  </aside>
                </Show>
              </div>
            </div>
          </div>
          <Portal>
            <Show keyed when={deleteCandidate()}>
              {(candidate) => (
                <div
                class="fixed inset-0 z-50 grid place-items-center bg-black/65 p-5 backdrop-blur-sm"
                role="alertdialog"
                aria-modal="true"
                aria-labelledby="chat-delete-title"
                aria-describedby="chat-delete-description"
                data-testid="chat-delete-confirm"
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    closeDeleteConfirmation();
                    return;
                  }
                  if (event.key !== "Tab") {
                    return;
                  }
                  if (
                    event.shiftKey &&
                    globalThis.document.activeElement === deleteCancelButton
                  ) {
                    event.preventDefault();
                    deleteConfirmButton?.focus();
                  } else if (
                    !event.shiftKey &&
                    globalThis.document.activeElement === deleteConfirmButton
                  ) {
                    event.preventDefault();
                    deleteCancelButton?.focus();
                  }
                }}
              >
                <Panel class="w-full max-w-md">
                  <p class="text-xs font-semibold uppercase tracking-[0.2em] text-[var(--danger)]">
                    Delete conversation
                  </p>
                  <h3 id="chat-delete-title" class="mt-2 text-xl font-semibold">
                    Delete “{displayTitle(candidate.title)}”?
                  </h3>
                  <p
                    id="chat-delete-description"
                    class="mt-3 text-sm leading-6 text-[var(--text-muted)]"
                  >
                    This removes the conversation and schedules deletion of its workspace files and saved model replies.
                    Child chats, separate memories and usage records are kept. Failed cleanup retries on restart.
                  </p>
                  <div class="mt-6 flex justify-end gap-3">
                    <Button
                      ref={(element) => {
                        deleteCancelButton = element;
                      }}
                      type="button"
                      variant="secondary"
                      onClick={() => closeDeleteConfirmation()}
                      data-testid="chat-delete-cancel"
                    >
                      Keep chat
                    </Button>
                    <Button
                      ref={(element) => {
                        deleteConfirmButton = element;
                      }}
                      type="button"
                      variant="danger"
                      onClick={() => {
                        closeDeleteConfirmation(false);
                        void deleteSession(candidate.id);
                      }}
                      data-testid="chat-delete-confirm-action"
                    >
                      Delete chat
                    </Button>
                  </div>
                </Panel>
                </div>
              )}
            </Show>
          </Portal>
        </section>
      );
    };

    const ActiveSessions: Component = () => {
      const [sessions, setSessions] = createSignal<readonly ChatSession[]>([]);
      const activeSessions = createMemo(() =>
        sessions().filter(({ status }) =>
          ["running", "waiting"].includes(status),
        ),
      );
      let active = true;
      const subscriptions: Disposable[] = [];

      const refresh = async (): Promise<void> => {
        const running: ChatSession[] = [];
        let cursor: string | undefined;
        do {
          const result = await context.bus.invoke(chatListSessions, {
            activeOnly: true, ...(cursor ? { cursor } : {}),
          });
          running.push(...result.sessions);
          cursor = result.nextCursor;
        } while (active && cursor);
        if (active) setSessions(running);
      };

      const subscribe = async (): Promise<void> => {
        for (const event of [
          chatSessionUpdated,
          chatSessionDeleted,
          chatTurnCompleted,
        ] as const) {
          const disposable = await context.bus.on(event, () => refresh());
          if (active) {
            subscriptions.push(disposable);
          } else {
            await disposable.dispose();
          }
        }
      };

      onMount(() => {
        void subscribe().then(refresh);
      });
      onCleanup(() => {
        active = false;
        for (const subscription of subscriptions) {
          void subscription.dispose();
        }
      });

      return (
        <Panel data-testid="flightdeck-chat-sessions">
          <div class="flex items-center gap-3">
            <Bot aria-hidden="true" size={20} class="text-[var(--accent)]" />
            <div>
              <p class="text-sm font-semibold">Active chats</p>
              <p class="text-xs text-[var(--text-muted)]">
                <span data-testid="flightdeck-active-session-count">
                  {activeSessions().length}
                </span>{" "}
                thinking or waiting for input
              </p>
            </div>
          </div>
          <For each={activeSessions()}>
            {(session) => (
              <p class="mt-3 truncate text-xs text-[var(--text-muted)]">
                {displayTitle(session.title)}
              </p>
            )}
          </For>
        </Panel>
      );
    };

    const workspace = context.ui.registerWorkspaceView({
      id: "borg.chat.workspace",
      label: "Chat",
      order: 0,
      placement: "primary",
      component: ChatWorkspace,
    });
    const skillsSettings = context.ui.registerSettingsPage({
      id: "borg.chat.skills",
      label: "Skills",
      order: 15,
      component: createSkillsSettings(context),
    });
    const widget = context.ui.registerFlightDeckWidget({
      id: "borg.chat.active-sessions",
      label: "Active chats",
      order: 10,
      component: ActiveSessions,
    });
    return {
      dispose: async () => {
        await widget.dispose();
        await skillsSettings.dispose();
        await workspace.dispose();
      },
    };
  },
});
