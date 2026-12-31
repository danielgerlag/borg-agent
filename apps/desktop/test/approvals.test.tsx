import type { PendingInteraction } from "@borg-agent/contracts";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App";
import { InteractionStore } from "../src/renderer/interaction-store";

const request: PendingInteraction = {
  id: "11111111-1111-4111-8111-111111111111", kind: "tool_approval", title: "Run tool?",
  prompt: "Review this action", form: "approval", createdAt: new Date().toISOString(),
  source: { pluginId: "test.provider", feature: "test" },
};

const respond = vi.fn<() => Promise<boolean>>();
let cleanup: () => void;
function mount() {
  const list = vi.fn().mockResolvedValue([request]);
  vi.stubGlobal("borg", { interactions: { subscribe: () => () => {}, list, respond } });
  const store = new InteractionStore("shell", [request]);
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <App
    kernelVersion="test" startedAt={request.createdAt} activePluginCount={0}
    workspaceViews={[]} settingsPages={[]} wizardSteps={[]} widgets={[]}
    interactionRenderers={[]} pendingInteractions={store.pending()} pluginErrors={[]}
    setupCompleted shellCapability="shell" toasts={[]} completeSetup={async () => {}}
    dismissToast={() => {}} respondToInteraction={(id, answer) => store.respond(id, answer)}
  />, root);
  cleanup = () => { dispose(); store.dispose(); root.remove(); };
  return root;
}

afterEach(() => {
  cleanup?.();
  respond.mockReset();
  vi.unstubAllGlobals();
});

it("submits one delayed approval and prevents a second decision", async () => {
  let finish!: (result: boolean) => void;
  respond.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const root = mount();
  const button = (name: string) => root.querySelector<HTMLButtonElement>(`[data-testid="interaction-${name}"]`)!;
  expect(root.querySelector('[role="dialog"]')?.textContent).toContain(request.title);
  expect(button("allow-session").disabled).toBe(true);
  button("allow").click();
  await Promise.resolve();
  expect(button("deny").disabled).toBe(true);
  button("allow").click();
  button("deny").click();
  expect(respond).toHaveBeenCalledExactlyOnceWith("shell", request.id,
    { kind: "approval", decision: "allow", duration: "once" });
  finish(true);
  await vi.waitFor(() => expect(root.querySelector('[role="dialog"]')).toBeNull());
});

it("reports a failed denial and dismisses an expired request on retry", async () => {
  respond.mockRejectedValueOnce(new Error("transport detail")).mockResolvedValueOnce(false);
  const root = mount();
  const deny = () => root.querySelector<HTMLButtonElement>('[data-testid="interaction-deny"]')!;
  await Promise.resolve();
  deny().click();
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain("Try again"));
  expect(root.textContent).not.toContain("transport detail");
  expect(deny().disabled).toBe(false);
  deny().click();
  await vi.waitFor(() => expect(root.querySelector('[role="dialog"]')).toBeNull());
  expect(respond).toHaveBeenCalledTimes(2);
  expect(respond).toHaveBeenLastCalledWith("shell", request.id, { kind: "approval", decision: "deny" });
});
