import { executionIdSchema, modelOperationPrefixSchema } from "@borg-agent/contracts";
import { z, type JsonValue, type PluginStore, type StoreTransactionOperation } from "@borg-agent/plugin-sdk";
import type { PluginWorkspace } from "@borg-agent/plugin-sdk/capabilities";
import { chatDocumentSchema, chatSessionSchema, type ChatSession } from "./contract";

export const chatSecurityStateSchema = z
  .object({
    headExecutionId: executionIdSchema,
    active: z
      .object({
        turnId: z.string().uuid(),
        executionId: executionIdSchema,
        operationPrefix: modelOperationPrefixSchema,
        runId: z.string().uuid().optional(),
      })
      .strict()
      .optional(),
    pendingClose: z
      .object({
        executionId: executionIdSchema,
        outcome: z.enum(["completed", "failed", "cancelled"]),
        reason: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.active && value.pendingClose) {
      context.addIssue({
        code: "custom",
        message:
          "Chat security cannot be active and pending close together",
      });
    }
  });

export type ChatSecurityState = z.infer<typeof chatSecurityStateSchema>;

const persistedChatRecordSchema = z
  .object({
    version: z.literal(2),
    document: chatDocumentSchema,
    security: chatSecurityStateSchema,
  })
  .strict();

export type ChatRecord = Pick<z.infer<typeof persistedChatRecordSchema>, "document" | "security">;

function asJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

const CACHE_SIZE = 24;
const all = "history/all/";
const active = "history/active/";
const group = (parentId?: string) => parentId ? `history/children/${parentId}/` : "history/roots/";

// Creation time and the UUID are immutable even if activity changes mid-page.
function order(session: ChatSession): string {
  const time = String(Number.MAX_SAFE_INTEGER - Date.parse(session.createdAt)).padStart(16, "0");
  return `${time}_${session.id}`;
}

export function recordWrites(record: ChatRecord, detachedFrom?: string): StoreTransactionOperation[] {
  const { document, security } = record;
  const { session } = document;
  const suffix = order(session);
  const value = asJsonValue(session);
  const operations: StoreTransactionOperation[] = [
    {
      type: "set", key: `sessions/${session.id}`,
      value: asJsonValue({ version: 2, document, security }),
    },
    { type: "set", key: all + suffix, value },
    { type: "set", key: group(session.parentSessionId) + suffix, value },
    security.active
      ? { type: "set", key: active + suffix, value }
      : { type: "delete", key: active + suffix },
    security.active || security.pendingClose
      ? { type: "set", key: `recovery/${session.id}`, value: true }
      : { type: "delete", key: `recovery/${session.id}` },
  ];
  if (detachedFrom) operations.push({ type: "delete", key: group(detachedFrom) + suffix });
  return operations;
}

export function removeRecord(session: ChatSession): StoreTransactionOperation[] {
  const suffix = order(session);
  return [
    `sessions/${session.id}`, `recovery/${session.id}`,
    all + suffix, group(session.parentSessionId) + suffix, active + suffix,
  ].map((key) => ({ type: "delete", key }));
}

export class ChatHistory {
  readonly #cache = new Map<string, ChatRecord>();
  readonly #idle = new Set<string>();
  readonly #unreadable = new Set<string>();

  constructor(
    private readonly store: PluginStore,
    private readonly workspace: PluginWorkspace,
    private readonly warn: (key: string) => void,
  ) {}

  report(key: string): void {
    if (!this.#unreadable.has(key)) this.warn(key);
    this.#unreadable.add(key);
  }

  async get(id: string): Promise<ChatRecord | undefined> {
    const cached = this.#cache.get(id);
    if (cached) {
      this.set(id, cached);
      return cached;
    }
    const key = `sessions/${id}`;
    const value = await this.store.get(key);
    if (value === undefined) return;
    const decoded = persistedChatRecordSchema.safeParse(value);
    if (!decoded.success || decoded.data.document.session.id !== id) {
      this.report(key);
      throw new Error(`Chat ${id} is unreadable. The saved record was left unchanged.`);
    }
    const { document, security } = decoded.data;
    const record = { document, security };
    this.set(id, record);
    return record;
  }

  set(id: string, record: ChatRecord): void {
    this.#cache.set(id, record);
    this.#idle.delete(id);
    // Pin active workspaces and pending closes, which may hold a terminal
    // result that has not yet been durably saved after a transient failure.
    if (!record.security.active && !record.security.pendingClose) this.#idle.add(id);
    if (this.#idle.size > CACHE_SIZE) {
      const oldest = this.#idle.values().next().value!;
      this.workspace.unload(oldest);
      this.delete(oldest);
    }
  }

  delete(id: string): void {
    this.#idle.delete(id);
    this.#cache.delete(id);
  }

  async children(parentSessionId: string): Promise<string[]> {
    return (await this.store.list(group(parentSessionId))).map(({ value }) => {
      const session = chatSessionSchema.parse(value);
      if (session.parentSessionId !== parentSessionId || session.id === parentSessionId) {
        throw new Error("Invalid chat parent index");
      }
      return session.id;
    });
  }

  async list(input: {
    parentSessionId?: string | undefined;
    includeChildren?: boolean | undefined;
    activeOnly?: boolean | undefined;
    limit?: number | undefined;
    cursor?: string | undefined;
  }) {
    const prefix = input.activeOnly ? active :
      input.parentSessionId || input.includeChildren === false ? group(input.parentSessionId) : all;
    const limit = input.limit ?? 40;
    const rows = await this.store.list(prefix, {
      limit: limit + 1,
      ...(input.cursor ? { after: prefix + input.cursor } : {}),
    });
    const sessions: ChatSession[] = [];
    for (const { key, value } of rows.slice(0, limit)) {
      const decoded = chatSessionSchema.safeParse(value);
      if (!decoded.success || key !== prefix + order(decoded.data)) {
        this.report(key);
        continue;
      }
      const session = decoded.data;
      if (input.parentSessionId && session.parentSessionId !== input.parentSessionId) continue;
      if (!input.parentSessionId && input.includeChildren === false && session.parentSessionId) continue;
      if (!this.#unreadable.has(`sessions/${session.id}`)) sessions.push(session);
    }
    return {
      sessions,
      ...(rows.length > limit ? { nextCursor: rows[limit - 1]!.key.slice(prefix.length) } : {}),
      ...(this.#unreadable.size ? { unreadable: [...this.#unreadable] } : {}),
    };
  }
}
