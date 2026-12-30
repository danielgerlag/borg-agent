import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandEventBus, InteractionService, PluginManager, ToolService } from "@borg-agent/kernel";
import { z } from "@borg-agent/plugin-sdk";
// Exercise the compiled package so fork resolves the same trusted runner as production.
import { isolatedPlugin, type IsolatedPluginOptions } from "../dist";

const manifest = {
  id: "test.isolated",
  version: "0.1.0",
  engines: { borg: "^0.2.0" },
  main: "echo.js",
  permissions: ["tools.register", "secrets.read"],
  contributes: { kinds: ["tool"] },
};
const policy = {
  id: "test.echo",
  input: z.string(),
  output: z.string(),
  description: "Echo a string",
  approval: "auto",
  sideEffect: false,
} as const;
function source(execute: string, overrides: Partial<IsolatedPluginOptions> = {}) {
  return isolatedPlugin({
    manifest,
    tools: [policy],
    grantedPermissions: ["tools.register"],
    code: `({
      async activate(ctx) {
        ctx.tools.register({
          id: "test.echo",
          async execute(input, context) { ${execute} }
        });
      }
    })`,
    ...overrides,
  });
}

describe("isolated tool plugins", () => {
  const managers: PluginManager[] = [];
  function setup() {
    const tools = new ToolService(new InteractionService());
    const manager = new PluginManager(new CommandEventBus(), "0.2.0", { tools });
    managers.push(manager);
    const invoke = (input: unknown, signal?: AbortSignal) =>
      tools.invoke(policy.id, input, { callerPluginId: "test.caller", signal });
    return { tools, manager, invoke };
  }
  afterEach(async () => {
    for (const manager of managers.splice(0)) await manager.deactivateAll();
  });

  it("shows effective permissions before enabling and exposes no ambient host APIs", async () => {
    const { manager, tools, invoke } = setup();
    await manager.activateAll([source(`
      if (typeof process !== "undefined" || typeof require !== "undefined" ||
          typeof fetch !== "undefined" || ctx.secrets || ctx.capability ||
          context.workspaceRoot || context.parentExecutionGrant) throw Error("unexpected access");
      return ctx.pluginId + "-" + input;
    `)]);
    expect(manager.listCatalog()).toMatchObject([{
      enabled: false, status: "disabled",
      isolation: {
        declaredPermissions: ["tools.register", "secrets.read"],
        grantedPermissions: ["tools.register"],
      },
    }]);
    expect(tools.has(policy.id)).toBe(false);
    await manager.setEnabled(manifest.id, true);
    expect(manager.hasPermission(manifest.id, "secrets.read")).toBe(false);
    expect(manager.getActivePluginMetadata()[0]?.permissions).toEqual(["tools.register"]);
    expect(tools.describeSecurity(policy.id)?.outputProvenance).toBe("external");
    await expect(invoke(42)).rejects.toMatchObject({ code: "invalid" });
    await expect(Promise.all([invoke("a"), invoke("b")])).resolves.toEqual([
      "test.isolated-a", "test.isolated-b",
    ]);
    await manager.setEnabled(manifest.id, false);
    expect(tools.has(policy.id)).toBe(false);
  });

  it("refuses registration in the kernel even when the manifest declares it", async () => {
    const { manager, tools } = setup();
    await expect(manager.activate(source("return input", { grantedPermissions: [] })))
      .rejects.toThrow(/was not granted permission tools.register/);
    expect(tools.has(policy.id)).toBe(false);
    expect(() => source("", { manifest: { ...manifest, permissions: [] } })).toThrow(/undeclared/);
    expect(() => source("", { manifest: { ...manifest, ui: "guest.js" } })).toThrow(/only main-side/);
  });

  it("applies the host's approval and output schema", async () => {
    const { manager, invoke } = setup();
    await manager.activate(source("return input", { tools: [{ ...policy, approval: "deny" }] }));
    await expect(invoke("test")).rejects.toMatchObject({ code: "denied" });
    await manager.deactivateAll();
    await manager.activate(source("return 13"));
    await expect(invoke("test")).rejects.toMatchObject({ code: "invalid" });
  });

  it("revokes tools on a child crash and leaves other plugins operational", async () => {
    const { manager, invoke, tools } = setup();
    await manager.activate({
      manifest: { ...manifest, id: "test.other" },
      async loadMain() {
        return { ...manifest, id: "test.other", activate(ctx) {
          ctx.tools.register({ ...policy, id: "test.other", execute: (input) => input });
        } };
      },
    });
    // Uncaught guest errors cause the runner to exit nonzero.
    await manager.activate(source("throw Error('guest failure')"));
    await expect(invoke("test")).rejects.toMatchObject({ code: "failed" });
    await vi.waitFor(() => expect(manager.isActive(manifest.id)).toBe(false));
    expect(manager.getRecords()).toContainEqual(expect.objectContaining({
      id: manifest.id, status: "failed", error: "Isolated plugin process exited",
    }));
    expect(tools.has(policy.id)).toBe(false);
    await expect(tools.invoke("test.other", "ok", { callerPluginId: "test.caller" })).resolves.toBe("ok");
  });

  it("terminates a running guest on cancellation", async () => {
    const { manager, invoke, tools } = setup();
    await manager.activate(source("while (true) {}"));
    const controller = new AbortController();
    const call = invoke("blocked", controller.signal);
    setTimeout(() => controller.abort(), 50);
    await expect(call).rejects.toBeDefined();
    await vi.waitFor(() => expect(tools.has(policy.id)).toBe(false));
  });
});
