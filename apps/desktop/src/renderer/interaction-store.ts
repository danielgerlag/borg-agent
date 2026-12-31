import type {
  InteractionResponse,
  PendingInteraction,
} from "@borg-agent/contracts";
import { createSignal, type Accessor, type Setter } from "solid-js";

export class InteractionStore {
  readonly pending: Accessor<readonly PendingInteraction[]>;
  readonly #setPending: Setter<readonly PendingInteraction[]>;
  #revision = 0;
  readonly #responding = new Set<string>();
  readonly #unsubscribe: () => void;

  constructor(
    readonly shellCapability: string,
    initial: readonly PendingInteraction[],
  ) {

    const [pending, setPending] =
      createSignal<readonly PendingInteraction[]>(initial);
    this.pending = pending;
    this.#setPending = setPending;
    this.#unsubscribe = window.borg.interactions.subscribe(
      shellCapability,
      (snapshot) => {
        this.#revision += 1;
        setPending(snapshot);
      },
    );
    const refreshRevision = this.#revision;
    void window.borg.interactions
      .list(shellCapability)
      .then((snapshot) => {
        if (this.#revision === refreshRevision) {
          setPending(snapshot);
        }
      })
      .catch((error: unknown) =>
        console.error("[renderer] failed to refresh interactions", error),
      );
  }

  async respond(
    interactionId: string,
    response: InteractionResponse,
  ): Promise<void> {
    if (this.#responding.has(interactionId)) throw new Error("Decision already pending");
    this.#responding.add(interactionId);
    try {
      const accepted = await window.borg.interactions.respond(
        this.shellCapability,
        interactionId,
        response,
      );
      this.#revision += 1;
      this.#setPending((current) => current.filter(({ id }) => id !== interactionId));
      if (!accepted) throw new Error("Interaction was already resolved");
    } finally {
      this.#responding.delete(interactionId);
    }
  }

  dispose(): void {
    this.#unsubscribe();
  }
}
