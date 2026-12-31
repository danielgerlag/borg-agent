# @borg-agent/kernel

Borg's kernel is a small core that can be embedded. The desktop app is one host of it. Any plain Node process can build the same services, supply its own host adapters, activate plugins, and run agent loops. `@borg-agent/kernel` never imports Electron, and `scripts/check-plugin-boundaries.mjs` enforces that during `pnpm typecheck`.

## Embedding

```ts
export const KERNEL_VERSION: string;      // kernel release, equal to package.json "version"
export const KERNEL_API_VERSION: string;  // what plugin `engines.borg` ranges are checked against

export function createKernel(options: CreateKernelOptions): Kernel;

interface CreateKernelOptions {
  plugins: readonly PluginSource[];
  distribution?: Distribution; // when set, only these plugins activate
  host: KernelHost;
  modules?: (context: HostServiceContext) => HostModules;
  /** Returns the id of the secretStore plugin to activate; called once the config store is active. */
  resolveSecretStore(config: ConfigFacade): Promise<string>;
}

interface KernelHost {
  dataDirectory: string;                        // workspaces/sessions and plugins/<id> live under it
  showOsNotification?: OsNotificationHandler;
  openExternal?: (url: string) => Promise<void>; // used by OAuth
  showWindow?: () => void;                      // backs the `window.show` permission
  logError?: (message: string, error: unknown) => void; // defaults to console.error
}

interface Kernel {
  version: string;
  bus; plugins; config; secrets; notifications; interactions;
  loops; profiles; models; workspaces;
  start(): Promise<void>; // config store, then secret store, then every other plugin
  stop(): Promise<void>;  // deactivate plugins and shut services down; safe to call twice
}
```

A headless kernel can run loops without optional services. The desktop app uses `createDesktopKernel` from the private workspace entry point `@borg/distribution-desktop/host`. It adds persona management and cost queries for desktop IPC. The kernel sees only the optional read-only `profiles` interface and emits usage events through `models.subscribeUsage`.

A host can install a subset of providers. In this workspace, `modules: () => ({ capabilities: hostCapabilities({ sandbox: mySandbox }) })` installs only a sandbox provider. For a custom adapter, implement `CapabilityProvider.bind(scope)`. Check each method's permission through `scope.assertPermission`, use the supplied plugin ID for ownership and cancel work on `scope.signal`. The kernel checks permissions and versions at lookup. Missing services raise `CapabilityError` with code `unavailable`. The host can release resources by plugin ID on activation failure or deactivation.

The modules factory runs once per kernel. Use `connect` for subscriptions, `initialize` once the config store is ready and `start` for configuration that depends on active plugins. Register independent cleanup callbacks in `beforeLoopShutdown` and `afterLoopShutdown`. They run in order even if a previous callback fails or bootstrap never completed.

A kernel requires exactly one compatible `configStore` plugin and the `secretStore` plugin named by `resolveSecretStore`.

`test/create-kernel.test.ts` is a complete embed that runs as written. It uses in-memory config and secret stores, a scripted model provider, and one tool. It boots the kernel in plain Node, runs a single loop that calls the tool, and stops the kernel.

## Distributions

Import `defineDistribution` from `@borg-agent/kernel/distribution` to avoid loading runtime services. Each bundled plugin exports its static manifest at `./borg.plugin.json`.

A distribution names the plugins, defaults, and policy a host runs on the kernel. The desktop app is the `borg.desktop` distribution. `@borg-agent/kernel` checks the distribution against `KERNEL_API_VERSION` and activates only the listed plugins. `@borg-agent/plugin-sdk` stays the contract for plugin authors.

```ts
export interface DistributionPluginEntry {
  readonly id: string;
  readonly enabled?: boolean; // defaults to true
}

export interface DistributionDefinition {
  readonly id: string;            // same id syntax as plugin ids, such as "borg.desktop"
  readonly name: string;          // non-empty display name
  readonly version: string;       // semver
  readonly kernel: string;        // range checked against KERNEL_API_VERSION, same syntax as plugin engines.borg
  readonly branding?: { readonly appName: string; readonly bundleId: string; readonly icon?: string };
  readonly plugins: readonly (string | DistributionPluginEntry)[];
  readonly defaults?: {
    /** Model preferences ("providerId:modelId") for model requests that name no provider or model. Persona preferences are unaffected. */
    readonly models?: readonly string[];
  };
  readonly policy?: {
    /** Execution subjects whose results are detached from the parent execution instead of merged into it. */
    readonly detachedResults?: readonly { readonly pluginId: string; readonly subjectKinds: readonly string[] }[];
  };
}

export interface Distribution {  // normalized, deeply frozen
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly kernel: string;
  readonly branding?: { readonly appName: string; readonly bundleId: string; readonly icon?: string };
  readonly plugins: readonly { readonly id: string; readonly enabled: boolean }[];
  readonly defaults: { readonly models?: readonly string[] };
  readonly policy: {
    readonly detachedResults?: readonly { readonly pluginId: string; readonly subjectKinds: readonly string[] }[];
  };
}

export function defineDistribution(definition: DistributionDefinition): Distribution;
```

`defineDistribution` returns a deeply frozen `Distribution`. A string in `plugins` becomes `{ id, enabled: true }`. An invalid definition throws one `Error`. The message starts with `Invalid distribution <id>:` and lists every problem. The checks cover id syntax (the same rule as plugin ids), a non-empty name, a semver `version`, a `kernel` range in the same syntax as `engines.borg`, at least one plugin, unique plugin ids, `defaults.models` entries shaped as `provider:model`, and `policy.detachedResults` entries with plugin ids and non-empty subject kinds.

The optional `branding` field supplies a filename-safe app name, reverse-DNS bundle ID and optional package-relative icon path for packaging. The kernel validates these fields and leaves their use to build tools.

Plugins are named by manifest id, for example `borg.chat`. The kernel uses that id for activation, locks, the `system.plugins` enablement document, and `engines.borg` checks. The npm package that supplies an id is chosen at build time. `scripts/generate-bundled-plugins.mjs` reads every `@borg/distribution-*` dependency of the desktop app and emits the union of those packages.

`createKernel` accepts an optional `distribution`. Callers that omit it keep today's activation behavior. When a distribution is set, `createKernel` checks it before constructing any service. `Distribution` is a plain structural type, so `createKernel` first reruns every `defineDistribution` check on the object it receives; a hand-built object gets no shortcut. It then checks the distribution against the kernel and the sources. A failed check throws one `Error` whose message starts with `Distribution <id>@<version> cannot run on this kernel:` and lists every problem. The kernel range has to include `KERNEL_API_VERSION`. Each declared id needs exactly one matching source in `plugins`, so two sources that share a declared id fail the check. Sources the distribution does not name are ignored. Declared plugins activate in the order of their sources in `plugins`, not the order of the distribution's list.

Each explicit choice in `system.plugins` overrides the current distribution default for that plugin ID. Untouched IDs follow the distribution on each boot. A distribution cannot disable a config store. The selected secret store stays locked on regardless of its default.

The gateway uses `defaults.models` for requests with no explicit target. With no preferences it can select an available model. A subject is detached only when an entry in `policy.detachedResults` names its plugin and includes its kind. Other subjects merge into the parent execution.

```ts
import { defineDistribution } from "@borg-agent/kernel";

export const minimalDistribution = defineDistribution({
  id: "example.minimal",
  name: "Minimal",
  version: "0.1.0",
  kernel: "^0.2.0",
  plugins: [
    "example.config",
    "example.secrets",
    "example.decoy",
    "example.llm",
    { id: "example.optional", enabled: false },
  ],
  defaults: {
    models: ["example.llm:scripted"],
  },
});
```

## Usage events

`models.subscribeUsage(listener)` receives an immutable record per billable dispatch. A replay emits no new record. The usage plugin accumulates amounts by currency and forwards run totals to `loops.reportUsage`. This keeps late charges visible after cancellation without reopening a run. Hosts can omit both subscriptions or supply their own accounting.

## Loop strategies and context

A run accepts `maxTurns` from 1 to 128 and defaults to 8. Each model round counts once, including any resulting tool calls. The optional `maxHistoryMessages` (1 to 10,000) is a soft window for previous messages. The system instructions, current request and latest complete action survive compaction. A group of tool results stays with its assistant call. Unset the window to retain all history.

The desktop host supplies ReAct and CodeAct from `@borg/plugin-loop-strategies/service`. The first installed host strategy is the default. With no providers or selected strategy the kernel runs a single guarded model completion. To run a tool loop, install a strategy or select a plugin contribution by id. Only a trusted host strategy and a matching persona can select sandbox execution. An explicit persona fixes the strategy for its runs.

To contribute a strategy, declare the `loops.strategy` permission and `loopStrategy` contribution kind. Register during activation using an id under the plugin's namespace.

```ts
context.capability("borg.loopStrategies", "^1").register({
  id: "example.writer.short",
  useTools: true,
  decide: (_turn, completion) => completion.toolCallCount ? "tools" : "finish",
  beforeModel: () => "Answer in one paragraph.",
  async wrapModelCall({ signal }, next) {
    signal.throwIfAborted()
    await next()
  },
  onCompact: (_turn, discarded) => summarizeLocally(discarded),
})
```

The kernel passes approved content and a tool call count to `decide`. Return `"finish"` to release that answer, `"tools"` to dispatch the model's original calls under the run policy, or `{ observation }` to supply user-level feedback for another round. The kernel enforces the turn budget for all three paths.

Select it using `strategyId` on a headless run or `loopStrategy` on a persona. The selected strategy can read discarded history, so install only trusted providers. Summary text and model hints are user content subject to normal scanning. Both `wrapModelCall` and `wrapToolCall` must await `next()` exactly once. The kernel keeps the original result or error, including scanner and approval denials. `afterTurn` runs after a completed round. Deactivation unregisters the strategy and cancels its live runs.

## Loop retention and shutdown

Active runs and runs awaiting execution close or tool cleanup remain available. By default each manager retains up to 128 finalized snapshots and 8 MiB of snapshot JSON, in finalization order. Event replay keeps the newest 256 events per run under shared limits of 4,096 events and 8 MiB. Set `LoopManagerOptions.retention` to change the host-wide limits. Sizes use UTF-8 JSON bytes. A zero limit disables that cache.

A new subscriber replays the retained suffix and receives subsequent live events. An event larger than the entire budget reaches live subscribers and clears the previous replay suffix for that run. Snapshot eviction drops replay and subscriptions after already queued deliveries. An oversized snapshot is evicted immediately. After eviction, `get` returns `undefined`, `list` omits the run and `subscribeRun` rejects it. Late usage updates never recreate an evicted snapshot.

Successful plugin workspace release drops that owner's retained session content and cancels queued deliveries. Runs still finalizing stay accessible until cleanup finishes, then leave without entering the cache. This policy concerns in-memory loop data. Durable execution and model journals have separate lifetimes.

Kernel shutdown stops producers, cancels loops and waits for cleanup before deactivating persistence plugins. Standalone hosts must await `loops.shutdown()`. The default drain deadline is three seconds. On timeout shutdown reports a failure and skips subsequent durable close attempts once the manager has stopped. Inspect the kernel log for the affected run IDs.
