import type { InteractionResponse, PendingInteraction } from "@borg-agent/contracts";
import { Button } from "@borg/ui-kit";
import { createSignal, Show, type Component } from "solid-js";

export const ApprovalActions: Component<{
  interaction: PendingInteraction;
  respond(id: string, response: InteractionResponse): Promise<void>;
}> = (props) => {
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const submit = async (response: InteractionResponse) => {
    if (busy()) return;
    setBusy(true);
    setFailed(false);
    try {
      await props.respond(props.interaction.id, response);
      // Keep the controls locked until the pending snapshot removes this request.
    } catch {
      setBusy(false);
      setFailed(true);
    }
  };

  return (
    <div aria-busy={busy()}>
      <Show when={failed()}>
        <p role="alert">Could not submit your decision. Try again.</p>
      </Show>
      <div class="mt-6 grid grid-cols-2 gap-3">
        <Button
          type="button"
          variant="danger"
          disabled={busy()}
          onClick={() =>
            void submit({
              kind: "approval",
              decision: "deny",
            })
          }
          data-testid="interaction-deny"
        >
          Not now
        </Button>
        <Button
          type="button"
          disabled={busy()}
          onClick={() =>
            void submit({
              kind: "approval",
              decision: "allow",
              duration: "once",
            })
          }
          data-testid="interaction-allow"
        >
          Approve once
        </Button>
      </div>
      <Show when={props.interaction.kind === "tool_approval"}>
        <div class="mt-3 grid grid-cols-2 gap-3">
          <Button
            type="button"
            variant="secondary"
            disabled={busy() || !props.interaction.source.sessionId}
            onClick={() =>
              void submit({
                kind: "approval",
                decision: "allow",
                duration: "session",
              })
            }
            data-testid="interaction-allow-session"
          >
            Allow for this chat
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={busy()}
            onClick={() =>
              void submit({
                kind: "approval",
                decision: "allow",
                duration: "always",
              })
            }
            data-testid="interaction-allow-always"
          >
            Always allow this tool
          </Button>
        </div>
      </Show>
    </div>
  );
};
