# Plugin host APIs

The product is plugins. This file is the catalog of host APIs a plugin may call through `@borg-agent/plugin-sdk`.

The root SDK exports the main context and core types. Import optional service interfaces from `@borg-agent/plugin-sdk/capabilities`. The kernel checks capability lookup in `packages/kernel/src/plugin-manager.ts` and host adapters enforce method permissions in `packages/host-services/src/capabilities.ts`. Renderer checks live in `apps/desktop/src/renderer/plugin-ui-manager.ts`. Command and event payloads live in `packages/contracts`.

This document describes the host as implemented. It is not a tutorial. It is not the place to put chat, graphs, or OpenAI logic. Those are plugins.

Related: `docs/architecture.md`. That file is the why. This file is the catalog.

## Two contexts

A plugin has two entry points. They do not share an object.

| Entry | Define with | Context | Runs in |
| --- | --- | --- | --- |
| `main` | `definePlugin` | `PluginContext` | Electron main (Node) |
| `ui` (optional) | `defineUiPlugin` | `PluginUiContext` | Renderer (Solid). No Node. No Electron. No `ipcRenderer`. |

Main activates first. The renderer loads UI only for plugins whose main activation committed.

A plugin cannot import another plugin package. Collaboration is host APIs, contributions, and typed commands or events from `@borg-agent/contracts`.

Installed plugin main code is trusted local JavaScript. Host permission checks wrap SDK calls. They do not stop a malicious main module from importing Node APIs directly.

## Manifest

`borg.plugin.json` is validated before either entry imports. `definePlugin({...})` must agree with it (`id`, `version`, `engines.borg`, `permissions`, `contributes`).

```ts
interface BorgPluginManifest {
  id: string;                 // e.g. borg.chat
  version: string;            // semver
  engines: { borg: string };  // semver range vs kernel host version
  main: string;
  ui?: string;
  permissions: string[];
  contributes: {
    commands?: string[];
    events?: string[];
    extensionPoints?: string[];
    kinds?: string[];
  };
}
```

`contributes.kinds` is an index. Runtime payloads are registered during `activate`. The kernel also requires the matching kind on several `register*` calls.

`contributes.commands` lists command IDs this plugin may `bus.handle`. Duplicate command ownership across plugins fails activation.

`contributes.events` lists event IDs this plugin may `bus.emit`.

`engines.borg` is checked before import. An unsatisfied range leaves the plugin discoverable and inactive.

## Namespacing

| Resource | Scope |
| --- | --- |
| `ctx.config` | this plugin id |
| `ctx.store` | this plugin id |
| `ctx.secrets` | this plugin id |
| `ctx.capability("borg.dataDir", "^1")` | this plugin id, and only if `fs:pluginData` is declared |
| workspaces | this plugin id plus the session id you pass |
| prompt slot ids | must start with `{pluginId}.` |
| OAuth sessions | this plugin id |

A plugin cannot read another plugin's config, store, or secrets through the SDK.

## Main context (`PluginContext`)

The core includes identity, cancellation, logging, host metadata, the bus, config, store, secrets, tools, models, loops, prompts and interactions. Request additional services by ID and version during activation. For example, a plugin with `channels.send` can use `const channels = ctx.capability("borg.channels", "^1")`. Each capability currently provides version `1.0.0`. The host checks the requested range and manifest before returning the service. Each method still checks its own permissions and contribution kinds. `CapabilityError.code` distinguishes `permission`, `version` and `unavailable`. A failed required lookup aborts activation.

Import `defineUiPlugin`, `PluginUiContext` and UI contribution types from `@borg-agent/plugin-sdk/desktop`. The renderer has a separate context.


Always present, no extra permission:

| Member | Notes |
| --- | --- |
| `pluginId` | Manifest id |
| `signal` | Aborted on deactivate |
| `host.version` | Kernel host version string |
| `host.platform` | `process.platform` |
| `logger` | `debug` `info` `warn` `error` |
| `config` | `get` `update` `watch`. Schema from `definePlugin.configSchema` |
| `store` | `get` `set` `delete` `list` `transaction`. JSON only |
| `bus` | See [Command and event bus](#command-and-event-bus) |


### `ctx.capability("borg.a2a", "^1")`

`snapshot()` requires `a2a.read`.

### `ctx.secrets`

| Method | Permission |
| --- | --- |
| `get` `has` | `secrets:read` |
| `set` `delete` | `secrets:write` |

### `ctx.capability("borg.persistence", "^1")`

| Method | Kind |
| --- | --- |
| `registerConfigStore` | `configStore` |
| `registerSecretStore` | `secretStore` |

Bootstrap config-store plugins may register a store. They cannot use ordinary host services.

### `ctx.capability("borg.executions", "^1")`

Permission `executions.manage`.

| Method | Role |
| --- | --- |
| `bind(intent)` | Start or resume an execution. Returns `observe` `importDetachedResult` `summary` `close` |
| `grant(executionId)` | Single-use parent grant for a child plugin call while the parent is open |

For a later chat turn or bot attempt, use `bind({ mode: "continuation", previousExecutionId, subject })`. The previous execution must belong to the calling plugin. Both subjects must use detached results. The new execution inherits the previous classification and root identity without changing the previous execution. This works while a close is pending and after it completes, except for deleted executions.

### `ctx.tools`

| Method | Permission | Kind |
| --- | --- | --- |
| `register` | `tools.register` | `tool` |
| `registerProvider` | `tools.provide` | `toolProvider` |
| `registerExecutionScope` | `tools.invoke` |  |
| `invoke` | `tools.invoke` |  |
| `listCatalog` | `tools.invoke` |  |

`register` also records whether the plugin declared `fs:sessionWorkspace`. That flag is tool-pipeline access to the session workspace, not a separate method.

`invoke` may also require `personas.read` when the call resolves a persona.

### `ctx.models`

| Method | Permission | Kind |
| --- | --- | --- |
| `registerProvider` | `models.register` | `llmProvider` |
| `complete` | `models.complete` |  |

`complete` runs auxiliary generation through `ModelGateway`. Existing messages with string content still work. Version 2 (`MODEL_CONTRACT_VERSION` from `@borg-agent/contracts`) adds inline parts and options.

```ts
const response = await ctx.models.complete({
  executionId, operationKey, providerId: "borg.anthropic", version: 2,
  messages: [{ role: "user", content: [
    { type: "text", text: "Summarize these notes." },
    { type: "file", filename: "notes.txt", mediaType: "text/plain", text: notes },
  ] }],
  generation: { maxTokens: 4096 },
  providerOptions: { "borg.anthropic": { thinking: { type: "enabled", budget_tokens: 1024 } } },
});
```

`version` is optional. `generation` accepts `maxTokens`, `temperature` and `topP`. The gateway forwards only the selected provider’s key in `providerOptions` and preserves its JSON values. Never put credentials there. Chat Completions adapters accept an integer `seed` and Anthropic accepts the thinking budget shown above. The mock provider supports text parts and rejects generation controls. Providers must reject unsupported options and parts before committing their dispatch permit.

User messages can include `{ type: "image", mediaType: "image/png", data: base64 }` (PNG, JPEG, WebP or GIF). Anthropic also accepts inline plain-text files. All media inherits the execution classification. The scanner checks text parts, file names and text, reasoning and provider options. It does not decode images or perform OCR. The inline protocol accepts no local paths or URLs.

Assistant messages and completion results can carry `reasoning`, an array of `{ text, signature? }` or `{ type: "redacted_thinking", data }` blocks. Forward approved blocks unchanged with the assistant message when continuing a conversation. Anthropic preserves signed and redacted blocks in order before text and tools. Both count towards size limits and replay identity. The scanner checks text and signatures. Treat opaque data as private provider state and keep it out of scans, diagnostics and logs. Reasoning stays out of visible token events.

#### Model limits

Hosts can supply positive integer limits in `createKernel({ modelLimits, ... })` or in the gateway's `options`.

| Option | Default | Applies to |
| --- | --- | --- |
| `maxRequestBytes` | 16 MiB | Compact UTF-8 JSON of the provider request, including tools and the selected provider’s options |
| `maxRequestParts` | 4,096 | Array entries across the request, including messages, content parts, reasoning blocks, tools and nested JSON arrays |
| `maxHeldOutputBytes` | 1 MiB | Buffered response data and the compact UTF-8 JSON of content, reasoning and tool calls |
| `maxHeldOutputParts` | 4,096 | Streamed blocks and array entries in the result |

The gateway rejects requests over the limit before formatting, preparing a journal record or dispatching. JSON nesting is limited to 128 levels. A failure after dispatch leaves a terminal journal record and retains reported usage.

Provider authors should check `permit.maxOutputBytes` and `permit.maxOutputParts` as data arrives. Count tool names, IDs, arguments, thinking, signatures and opaque values along with visible text. Bound unfinished stream frames separately and cancel the reader on failure. The bundled adapters allow 16 KiB beyond the output byte limit for framing and metadata in any single wire event.

### `ctx.loops`

All methods require `loops.start`: `start` `get` `list` `pause` `resume` `cancel` `subscribe`.

### `ctx.capability("borg.loopStrategies", "^1")`

`register` needs permission `loops.strategy` and contribution kind `loopStrategy`. The strategy id starts with the plugin id followed by a dot. Only the selected strategy receives hooks. Implement `decide(turn, result)` to return `"tools"` for the original tool calls, `{ observation }` for a new turn or `"finish"` for the approved model output. See [loop strategies and context](../packages/kernel/README.md#loop-strategies-and-context).

### `ctx.interactions`

| Method | Permission |
| --- | --- |
| `requestHumanInput` | `interactions.request:human_input` |

Only usable while this plugin's command handler is the active operation. The kernel creates safety interactions (`tool_approval`, classification) itself.

### `ctx.capability("borg.cost", "^1")`

Permission `cost.read`: `summary` `subscribe`.

### `ctx.capability("borg.personas", "^1")`

| Method | Permission |
| --- | --- |
| `get` `list` `getDefault` | `personas.read` |
| `setDefault` `create` `update` `archive` | `personas.write` |

The persona plugin owns these records. Tool providers receive a read-only `AgentProfile` in `scope.persona`. To access product settings such as MCP servers, declare `personas.read` and fetch the persona by ID.

### `ctx.capability("borg.skills", "^1")`

Same permissions as personas (`personas.read` / `personas.write`).

| Method | Permission |
| --- | --- |
| `get` `list` | `personas.read` |
| `create` `update` `archive` | `personas.write` |

There is no `skills.*` permission. Catalog identity stays in the kernel (`system.skills`).

### `ctx.capability("borg.workspace", "^1")`

Permission `workspace.manage`: `allocate` `get` `listFiles` `readFile` `importNativePaths` `release`.

Session ids are namespaced to the calling plugin. Reusing another plugin's session id does not grant access.

### `ctx.prompts`

| Method | Permission | Kind |
| --- | --- | --- |
| `registerSlot` | `prompts.register` | `promptSlot` |

### `ctx.capability("borg.memory", "^1")`

| Method | Permission | Kind |
| --- | --- | --- |
| `registerProvider` | `memory.provide` | `memoryProvider` |
| `write` | `memory.write` |  |
| `retrieve` | `memory.read` |  |

The kernel selects one memory provider.

### `ctx.capability("borg.sandbox", "^1")`

Permission `sandbox.run`. `run({ kind: "os" \| "uv" \| "node", root, ... })`.

### `ctx.capability("borg.scanners", "^1")`

| Method | Permission | Kind |
| --- | --- | --- |
| `register` | `scanners.register` | `promptScanner` |

Findings are advisory. The kernel combines them with classification and permission policy.

### `ctx.capability("borg.graphs", "^1")`

| Method | Permission | Kind |
| --- | --- | --- |
| `registerStep` | `graphs.contribute` | `graphStep` |
| `registerTrigger` | `graphs.contribute` | `graphTrigger` |
| `listSteps` `listTriggers` | `graphs.readContributions` |  |

`borg.graphs` is the graph engine. There is no `ctx` method to register a replacement engine. `graphEngine` appears in that plugin's `kinds` index only.

### `ctx.capability("borg.scheduler", "^1")`

Permission `scheduler.manage`: `schedule` `scheduleCron` `cancel`.

### `ctx.capability("borg.runtime", "^1")`

Permission `runtime.background`. `spawn(task)` runs until dispose or deactivate.

### `ctx.capability("borg.process", "^1")`

Permission `subprocess:mcp`. `spawn(command, args, options)` returns pid, stdio streams, `exit`, `close`, `kill`.

Architecture text still mentions `subprocess:uv` and `subprocess:node`. The spawn wrapper checks `subprocess:mcp` only.

### `ctx.capability("borg.http", "^1")`

Permission `network:dynamic`. `fetch` is the standard Fetch API, audited by `NetworkService`.

Several bundled LLM plugins also declare `network:api.openai.com` and similar host tokens. `ctx.capability("borg.http", "^1").fetch` does not read those tokens. Declaring a host does not grant fetch, and `network:dynamic` is not limited to a host list.

### `ctx.capability("borg.channels", "^1")`

| Method | Permission | Kind |
| --- | --- | --- |
| `register` | `channels.register` | `channel` |
| `send` | `channels.send` |  |

Adapters receive inbound drafts through the `ingest` callback supplied at `start`. They must not emit inbound events themselves.

### `ctx.capability("borg.webSockets", "^1")`

Permission `network:websocket`. `connect(url, options)`.

### `ctx.capability("borg.tls", "^1")`

Permission `network:tls`. `connect({ host, port, ... })`.

### `ctx.capability("borg.oauth", "^1")`

Permission `oauth.connect`: `connect` `snapshot` `accessToken` `disconnect`.

### `ctx.capability("borg.window", "^1")`

Permission `window.show`. `show()` focuses the desktop window.

### `ctx.capability("borg.notify", "^1")`

Permission `notifications:send`. Toast, optional OS notification.

### `ctx.capability("borg.dataDir", "^1")`

The host returns a path string when the plugin declares `fs:pluginData`.

## Renderer context (`PluginUiContext`)

No `store`, `http`, `tools`, `workspace.allocate`, `process`, or secret `get`.

Always present:

| Member | Notes |
| --- | --- |
| `pluginId` |  |
| `config.get` `config.update` | Same namespaced config as main |
| `bus.invoke` `bus.provides` `bus.on` | See bus. `invoke` can call any registered command, not only this plugin's |
| `ui` | Shell slots. Each `register*` needs a UI permission and a kind |

### `ctx.ui`

| Method | Permission | Kind |
| --- | --- | --- |
| `registerWorkspaceView` | `ui.workspace` | `workspaceView` |
| `registerSettingsPage` | `ui.settings` | `settingsPage` |
| `registerWizardStep` | `ui.wizard` | `wizardStep` |
| `registerFlightDeckWidget` | `ui.flightDeck` | `flightDeckWidget` |
| `registerInteractionRenderer` | `ui.interactions` | `interactionRenderer` |
| `registerEmbeddedContentRenderer` | `ui.embeddedContent.render` | `embeddedContentRenderer` |
| `getEmbeddedContentRenderer` | `ui.embeddedContent.consume` |  |

Settings `group` is optional. The shell maps known ids in `apps/desktop/src/renderer/settings-groups.ts`.

### Other UI host methods

| Member | Permission |
| --- | --- |
| `secrets.has` | `secrets:read` |
| `secrets.set` `secrets.delete` | `secrets:write` |
| `loops.*` | `loops.start` |
| `interactions.list` | `interactions.read` |
| `personas.get` `list` `getDefault` | `personas.read` |
| `personas.setDefault` `create` `update` | `personas.write` |
| `skills.get` `list` | `personas.read` |
| `skills.create` `update` `archive` | `personas.write` |
| `models.list` | `models.read` |
| `cost.summary` `cost.subscribe` | `cost.read` |
| `files.*` | `workspace.manage` |
| `notify` | `notifications:send` |

`PluginUiPersonas` has no `archive`. `PluginUiSecrets` has no `get`. `PluginUiModels` has no `complete`.

`files` covers drag, clipboard paths, reveal, and copy for workspace files the plugin already owns on main.

## Command and event bus

One bus, in main. Definitions use `defineCommand` / `defineEvent` in `@borg-agent/contracts`.

| Call | Who | Rule |
| --- | --- | --- |
| `handle` | main | Command id must be in this plugin's `contributes.commands`. One handler worldwide |
| `invoke` | main and UI | Any registered command |
| `provides` | main and UI | Whether a handler exists |
| `emit` | main | Event id must be in this plugin's `contributes.events` |
| `on` | main and UI | UI may subscribe only to an event an active plugin declared |

Handler timeout comes from `command.timeoutMs` when set.

`borg.remote` is the only handler for:

| Command | Role |
| --- | --- |
| `borg.remote.listWorkers` | Workers the plugin has provisioned |
| `borg.remote.provision` | Create a `local`, `azure-vm`, or `kubernetes` worker |
| `borg.remote.destroy` | Forget the worker. Azure also DELETEs the VM |
| `borg.remote.submitRun` | Write the spec. Local spawns detached `borg-runtime` with `ELECTRON_RUN_AS_NODE=1`. Azure PUTs spec and status blobs on a user storage account. Kubernetes POSTs a Job that mounts the spec ConfigMap |
| `borg.remote.getRun` | Read `status.json` (local file, Azure blob, Kubernetes ConfigMap, or Job conditions) |

`submitRun` calls `assertUnattendedAllowlist` before the provider. Local spawn uses detached `node:child_process` with `ELECTRON_RUN_AS_NODE` so the Electron binary runs the CLI as Node. Azure blob writes omit `openai-compat` API keys and require an ARM token. Kubernetes apiserver calls send the kubeconfig token. There is no `ctx.runtimes` field and no `agentRuntime` kind.

Plugins do not add IPC channels. Renderer traffic for kernel objects uses the fixed `borg:kernel:call` map. Product commands use `borg:command:invoke` with the command id.

## Contribution kinds the kernel checks

These `kinds` values are required at the matching `register*` call:

| Kind | Register on |
| --- | --- |
| `tool` | `ctx.tools.register` |
| `toolProvider` | `ctx.tools.registerProvider` |
| `llmProvider` | `ctx.models.registerProvider` |
| `promptSlot` | `ctx.prompts.registerSlot` |
| `memoryProvider` | `ctx.capability("borg.memory", "^1").registerProvider` |
| `promptScanner` | `ctx.capability("borg.scanners", "^1").register` |
| `graphStep` | `ctx.capability("borg.graphs", "^1").registerStep` |
| `graphTrigger` | `ctx.capability("borg.graphs", "^1").registerTrigger` |
| `channel` | `ctx.capability("borg.channels", "^1").register` |
| `configStore` | `ctx.capability("borg.persistence", "^1").registerConfigStore` |
| `secretStore` | `ctx.capability("borg.persistence", "^1").registerSecretStore` |

UI kinds are listed under `ctx.ui`.

Declared in a bundled manifest and not wired to a `ctx.register*` method:

| Kind | Meaning today |
| --- | --- |
| `graphEngine` | `borg.graphs` owns the engine. Index only |

## Permissions the wrappers check

Exact strings `assertPermission` / the renderer equivalent currently test.

```
channels.register
channels.send
cost.read
executions.manage
graphs.contribute
graphs.readContributions
interactions.read
interactions.request:human_input
loops.start
memory.provide
memory.read
memory.write
models.complete
models.read
models.register
network:dynamic
network:tls
network:websocket
notifications:send
oauth.connect
personas.read
personas.write
prompts.register
runtime.background
sandbox.run
scanners.register
scheduler.manage
secrets:read
secrets:write
subprocess:mcp
tools.invoke
tools.provide
tools.register
ui.embeddedContent.consume
ui.embeddedContent.render
ui.flightDeck
ui.interactions
ui.settings
ui.wizard
ui.workspace
window.show
workspace.manage
```

Used as flags, not as the permission on a dedicated method:

| Token | Effect |
| --- | --- |
| `fs:pluginData` | Non-empty `ctx.capability("borg.dataDir", "^1")` |
| `fs:sessionWorkspace` | Tools registered by this plugin may use the session workspace |

Appears in some manifests and in architecture examples, not as the check on `ctx.capability("borg.http", "^1").fetch` or `ctx.capability("borg.process", "^1").spawn`:

| Token | Actual check |
| --- | --- |
| `network:<hostname>` | Unused by `ctx.capability("borg.http", "^1").fetch`. Fetch needs `network:dynamic` |
| `subprocess:uv` `subprocess:node` | Unused. Spawn needs `subprocess:mcp` |

## Helpers on the SDK

| Export | Role |
| --- | --- |
| `z` | Zod, re-exported |
| `definePlugin` | Main descriptor |
| `defineUiPlugin` from `@borg-agent/plugin-sdk/desktop` | UI descriptor |
| `defineTool` | Tool contribution |
| `defineToolProvider` | Dynamic tool catalog |
| `createTestHarness` and `createFakePluginContext` from `@borg-agent/plugin-sdk/testing` | Activate against a fake `PluginContext` |

Shared UI widgets are `@borg/ui-kit`, not the plugin SDK.

## Not available through the SDK

- Importing another plugin's package
- Adding Electron IPC channels
- Node or Electron APIs from the UI entry
- Reading another plugin's store, config, or secrets
- Secret plaintext `get` from the renderer
- Registering a second graph engine
- A `skills.*` permission separate from personas

## Source of truth

Reread these files if this catalog and the code disagree. Trust the code.

- `packages/plugin-sdk/src/index.ts`
- `packages/kernel/src/plugin-manager.ts`
- `apps/desktop/src/renderer/plugin-ui-manager.ts`
- `packages/contracts/src/index.ts` (command and event payloads)
- `plugins/*/borg.plugin.json` (what bundled plugins declare)
