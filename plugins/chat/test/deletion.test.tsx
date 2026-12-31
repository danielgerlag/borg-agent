import { render } from "solid-js/web";
import type { Component } from "solid-js";
import { expect, it, vi } from "vitest";
import { chatDeleteSession, chatGetSession, chatListSessions, chatListWorkspace, chatSessionSchema } from "../src/contract";
import chat from "../src/ui";

it("cancels, retries a failed deletion and keeps the detached child selected during cleanup", async () => {
  const now = new Date().toISOString();
  const parent = chatSessionSchema.parse({
    id: crypto.randomUUID(), title: "Project", personaId: "system/general",
    status: "idle", createdAt: now, updatedAt: now,
  });
  const child = { ...parent, id: crypto.randomUUID(), title: "Research", parentSessionId: parent.id };
  let deleted = false;
  let pending = false;
  const remove = vi.fn()
    .mockRejectedValueOnce(new Error("Unable to save deletion"))
    .mockImplementationOnce(() => {
      deleted = true;
      pending = true;
      return { deleted, cleanupPending: true };
    })
    .mockImplementationOnce(() => {
      pending = false;
      return { deleted };
    });
  const invoke = vi.fn(async ({ id }: { id: string }, input: { sessionId?: string }) => {
    const sessions = deleted ? [{ ...child, parentSessionId: undefined }] : [parent, child];
    if (id === chatListSessions.id) return { sessions, pendingCleanup: pending ? [parent.id] : [] };
    if (id === chatListWorkspace.id) return { files: [] };
    if (id === chatGetSession.id) return { session: sessions.find((s) => s.id === input.sessionId), entries: [] };
    if (id === chatDeleteSession.id) return remove(input);
    throw new Error(id);
  });
  const disposable = { dispose: () => undefined };
  let Workspace!: Component;
  const plugin = await chat.activate({
    ui: {
      registerWorkspaceView: ({ component }: { component: Component }) => {
        Workspace = component;
        return disposable;
      },
      registerSettingsPage: () => disposable,
      registerFlightDeckWidget: () => disposable,
    },
    personas: { list: async () => [], getDefault: async () => ({ id: parent.personaId }) },
    bus: { invoke, on: async () => disposable },
  } as unknown as Parameters<typeof chat.activate>[0]);
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <Workspace />, root);
  const button = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
  const open = () => button("chat-delete-session").click();
  const confirm = () => button("chat-delete-confirm-action").click();
  try {
    await vi.waitFor(() => expect(button("chat-delete-session")).toBeTruthy());
    open();
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Delete “Project”");
    expect(document.body.textContent).toContain("Child chats");
    button("chat-delete-cancel").click();
    expect(remove).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    open();
    confirm();
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("Unable to save deletion"));
    expect(document.querySelector("h2")?.textContent).toContain(parent.title);
    open();
    confirm();
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("Cleanup is pending"));
    expect(button(`chat-session-item-${parent.id}`)).toBeNull();
    expect(button(`chat-session-item-${child.id}`).parentElement?.dataset.chatDepth).toBe("0");
    expect(document.querySelector("h2")?.textContent).toContain(child.title);
    button("chat-retry-cleanup").click();
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeNull());
    expect(remove.mock.calls).toEqual(Array(3).fill([{ sessionId: parent.id }]));
    expect(document.querySelector("h2")?.textContent).toContain(child.title);
  } finally {
    dispose();
    root.remove();
    await plugin?.dispose();
  }
});
