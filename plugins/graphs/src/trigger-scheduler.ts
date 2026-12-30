import { z, type Disposable, type PluginContext, type StoreTransactionOperation } from "@borg-agent/plugin-sdk";
import { graphValueMapSchema, type GraphDefinition } from "./contract";

const cursorSchema = z.object({
  version: z.literal(1),
  definitionVersion: z.string().min(1),
  everyMs: z.number().int().min(1_000),
  nextRunAt: z.string().datetime(),
}).strict();

function cursorKey(graphId: string): string {
  return `trigger-schedules/${graphId}`;
}

export interface TriggerScheduler extends Disposable {
  arm(definition: GraphDefinition): Promise<void>;
  cancel(graphId: string): Promise<void>;
  forgetCursor(graphId: string): StoreTransactionOperation;
}

interface Delivery {
  graphId: string;
  trigger: string;
  input: z.infer<typeof graphValueMapSchema>;
  signal: AbortSignal;
  checkpoint?: StoreTransactionOperation;
}

interface Registration {
  controller: AbortController;
  disposable?: Disposable;
}

export class GraphTriggerScheduler implements TriggerScheduler {
  readonly #registrations = new Map<string, Registration>();
  #disposed = false;

  constructor(
    private readonly context: Pick<PluginContext, "store" | "capability" | "signal" | "logger">,
    private readonly deliver: (request: Delivery) => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {}

  forgetCursor(graphId: string): StoreTransactionOperation {
    return { type: "delete", key: cursorKey(graphId) };
  }

  async cancel(graphId: string): Promise<void> {
    const registration = this.#registrations.get(graphId);
    if (!registration) return;
    this.#registrations.delete(graphId);
    registration.controller.abort();
    this.context.capability("borg.scheduler", "^1").cancel(`trigger:${graphId}`);
    await registration.disposable?.dispose();
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await Promise.allSettled([...this.#registrations.keys()].map((id) => this.cancel(id)));
  }

  async arm(definition: GraphDefinition): Promise<void> {
    const graphId = definition.id;
    if (this.#disposed || this.context.signal.aborted) return;
    const previous = this.cancel(graphId);
    // Claim this generation before yielding. A concurrent rearm or shutdown
    // can now retire it even while the old subscription is being disposed.
    const registration: Registration = { controller: new AbortController() };
    this.#registrations.set(graphId, registration);
    const signal = AbortSignal.any([this.context.signal, registration.controller.signal]);
    await previous;
    if (signal.aborted) return;
    const trigger = definition.nodes.find(({ type }) => type === "trigger")!;

    if (trigger.kind !== "schedule") {
      await this.context.store.delete(cursorKey(graphId));
      const contribution = this.context.capability("borg.graphs", "^1")
        .listTriggers().find(({ kind }) => kind === trigger.kind);
      if (!contribution || signal.aborted) return;
      const subscription = await contribution.subscribe(
        z.json().parse(contribution.configSchema.parse(trigger.config)),
        async (input = {}) => {
          if (signal.aborted) return;
          await this.deliver({
            graphId, trigger: trigger.kind, input: graphValueMapSchema.parse(input), signal,
          });
        },
        signal,
      );
      if (signal.aborted) await subscription.dispose();
      else registration.disposable = subscription;
      return;
    }

    const everyMs = cursorSchema.shape.everyMs.parse(trigger.config.everyMs);
    const key = cursorKey(graphId);
    const persisted = await this.context.store.get(key);
    if (signal.aborted) return;
    const cursor = persisted === undefined ? undefined : cursorSchema.parse(persisted);
    const now = this.now();
    const due = cursor?.definitionVersion === definition.version && cursor.everyMs === everyMs
      ? Math.max(now, Date.parse(cursor.nextRunAt))
      : now + everyMs;
    const nextRunAt = new Date(due).toISOString();
    const checkpoint = (at: string) => ({
      version: 1, definitionVersion: definition.version, everyMs, nextRunAt: at,
    });
    await this.context.store.set(key, checkpoint(nextRunAt));

    const schedule = (at: string): void => {
      if (signal.aborted) return;
      const timer = this.context.capability("borg.scheduler", "^1").schedule(
        `trigger:${graphId}`, at, async (timerSignal) => {
          if (registration.disposable !== timer || signal.aborted || timerSignal.aborted) return;
          delete registration.disposable;
          const deliverySignal = AbortSignal.any([signal, timerSignal]);
          const next = new Date(this.now() + everyMs).toISOString();
          const value = checkpoint(next);
          try {
            // The executor commits this cursor and the new run atomically.
            // A crash after that commit must not repeat the same occurrence.
            await this.deliver({
              graphId, trigger: "schedule", input: { scheduledAt: at },
              signal: deliverySignal, checkpoint: { type: "set", key, value },
            });
          } catch (error) {
            if (deliverySignal.aborted) return;
            this.context.logger.error(`Scheduled graph ${graphId} could not launch`, {
              error: error instanceof Error ? error.message : String(error),
            });
            await this.context.store.set(key, value);
          }
          if (!deliverySignal.aborted) schedule(next);
        },
      );
      registration.disposable = timer;
    };
    schedule(nextRunAt);
  }
}
