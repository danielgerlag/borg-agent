import type { LoopEvent, LoopRunSnapshot } from "@borg-agent/contracts";

interface CompletedRun {
  readonly ownerPluginId: string;
  readonly snapshot: LoopRunSnapshot;
  readonly bytes: number;
}

function bound(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("Loop retention limits must be nonnegative integers");
  }
  return value;
}

/** Only finalized runs enter the snapshot FIFO. The event budget spans all runs. */
export class LoopRetention {
  readonly #completed = new Map<string, CompletedRun>();
  readonly #events = new Map<LoopEvent, number>();
  readonly #byRun = new Map<string, Set<LoopEvent>>();
  readonly #maxRuns: number;
  readonly #maxSnapshotBytes: number;
  readonly #maxEvents: number;
  readonly #maxEventBytes: number;
  #snapshotBytes = 0;
  #eventBytes = 0;

  constructor(
    limits: {
      readonly maxCompletedRuns?: number;
      readonly maxCompletedBytes?: number;
      readonly maxEvents?: number;
      readonly maxEventBytes?: number;
    },
    private readonly onEvict: (id: string) => void,
  ) {
    this.#maxRuns = bound(limits.maxCompletedRuns ?? 128);
    this.#maxSnapshotBytes = bound(limits.maxCompletedBytes ?? 8 * 1024 * 1024);
    this.#maxEvents = bound(limits.maxEvents ?? 4096);
    this.#maxEventBytes = bound(limits.maxEventBytes ?? 8 * 1024 * 1024);
  }

  get(id: string): CompletedRun | undefined {
    return this.#completed.get(id);
  }

  completed(): Iterable<CompletedRun> {
    return this.#completed.values();
  }

  retain(ownerPluginId: string, snapshot: LoopRunSnapshot): void {
    const bytes = Buffer.byteLength(JSON.stringify(snapshot));
    if (!this.#maxRuns || bytes > this.#maxSnapshotBytes) {
      this.forget(snapshot.id);
      return;
    }
    // Updating an existing run with late usage never changes FIFO order.
    this.#snapshotBytes += bytes - (this.#completed.get(snapshot.id)?.bytes ?? 0);
    this.#completed.set(snapshot.id, { snapshot, ownerPluginId, bytes });
    while (this.#completed.size > this.#maxRuns || this.#snapshotBytes > this.#maxSnapshotBytes) {
      this.forget(this.#completed.keys().next().value!);
    }
  }

  forget(id: string): void {
    this.#snapshotBytes -= this.#completed.get(id)?.bytes ?? 0;
    this.#completed.delete(id);
    this.#clearHistory(id);
    this.onEvict(id);
  }

  history(id: string): Iterable<LoopEvent> {
    return this.#byRun.get(id) ?? [];
  }

  append(event: LoopEvent): void {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (bytes > this.#maxEventBytes || !this.#maxEvents) {
      // Replay is a contiguous suffix. Never replay around a missing event.
      this.#clearHistory(event.runId);
      return;
    }
    const history = this.#byRun.get(event.runId) ?? new Set<LoopEvent>();
    this.#byRun.set(event.runId, history);
    history.add(event);
    this.#events.set(event, bytes);
    this.#eventBytes += bytes;
    if (history.size > 256) this.#remove(history.values().next().value!);
    while (this.#events.size > this.#maxEvents || this.#eventBytes > this.#maxEventBytes) {
      this.#remove(this.#events.keys().next().value!);
    }
  }

  #clearHistory(id: string): void {
    for (const event of this.history(id)) this.#remove(event);
  }

  #remove(event: LoopEvent): void {
    this.#eventBytes -= this.#events.get(event)!;
    this.#events.delete(event);
    const history = this.#byRun.get(event.runId)!;
    history.delete(event);
    if (!history.size) this.#byRun.delete(event.runId);
  }
}
