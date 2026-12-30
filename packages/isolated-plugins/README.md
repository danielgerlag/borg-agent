# Isolated tool plugins

This optional workspace adapter runs a self-contained JavaScript expression in a
QuickJS WebAssembly VM inside a dedicated Node child process. Use the adapter for
code you do not want to import into the host. The host owns the runner, tool
schemas, classification and approval policy. Never import a guest module to
obtain these fields. Read its source as text.

```ts
import { isolatedPlugin } from "@borg/isolated-plugins";
import { z } from "@borg-agent/plugin-sdk";

const source = isolatedPlugin({
  manifest: {
    id: "example.reverse",
    version: "0.1.0",
    engines: { borg: "^0.2.0" },
    main: "reverse.js",
    permissions: ["tools.register"],
    contributes: { kinds: ["tool"] },
  },
  grantedPermissions: ["tools.register"],
  tools: [{
    id: "example.reverse",
    description: "Reverse the supplied text",
    input: z.object({ text: z.string() }).strict(),
    output: z.string(),
    approval: "ask",
    sideEffect: false,
  }],
  code: `({
    activate(context) {
      context.tools.register({
        id: "example.reverse",
        execute({ text }) { return Array.from(text).reverse().join(""); }
      });
    }
  })`,
});
```

Add `source` to the host's `createKernel({ plugins, ... })` inputs and include its
ID in the distribution if one is selected. After `kernel.start()`, inspect
`kernel.plugins.listCatalog()` for declared and granted permissions. Ask for
consent, then call `await kernel.plugins.setEnabled("example.reverse", true)`.
This approval lasts one kernel session. Replacing a previously trusted source
with an isolated source ignores the old persisted enablement choice.

The guest receives only `pluginId` and `tools.register({ id, execute })` during
activation. Each registered ID needs a tool policy supplied by the host. Guest
`execute(input, { toolCallId })` returns JSON or a promise of JSON. No Node
objects, module imports, host API references, credentials or execution grants
are passed to the guest. The normal tool pipeline validates input and output,
enforces approvals and treats results as external. Review the data you allow
a tool to receive and return. The VM keeps state across calls until termination.

The parent enforces a five-second budget per activation or call, 16 outstanding
calls, and a 256 KiB limit on each request and result. QuickJS has a 16 MiB
heap and 512 KiB stack budget. An uncaught guest error, timeout or cancellation
of a running guest call terminates the process and revokes all of that plugin's
tools. Re-enable the plugin to start a new instance. The VM and its runner
remain trusted software. A defect in either may allow the child to access the
host OS with the same user privileges. Deploy with OS-level containment when
stronger isolation is required.
