import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { PluginsSettings } from "../src/renderer/plugins-settings";

it("shows effective grants before consent and allows retry after activation fails", async () => {
  const setEnabled = vi.fn().mockRejectedValue(new Error("Activation failed"));
  const list = vi.fn().mockResolvedValue([{
    id: "test.tool", enabled: false, locked: false,
    isolation: {
      declaredPermissions: ["tools.register", "memory.read"],
      grantedPermissions: ["tools.register"],
    },
  }]);
  vi.stubGlobal("borg", { plugins: { list, setEnabled } });
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <PluginsSettings shellCapability="shell" />, root);
  try {
    await vi.waitFor(() => expect(root.textContent).toContain("Enable for this session only"));
    expect([...root.querySelectorAll("p")].map(p => p.textContent)).toEqual(expect.arrayContaining([
      "Requested permissions — tools.register, memory.read",
      "Granted permissions — tools.register",
    ]));
    expect(setEnabled).not.toHaveBeenCalled();
    const toggle = root.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    toggle.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Activation failed"));
    expect(setEnabled).toHaveBeenCalledWith("shell", "test.tool", true);
    expect(toggle.disabled).toBe(false);
    expect(toggle.checked).toBe(false);
  } finally {
    dispose();
    root.remove();
    vi.unstubAllGlobals();
  }
});
