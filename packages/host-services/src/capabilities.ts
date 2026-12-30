import type { CapabilityProvider, CapabilityScope, HostCapabilities } from "@borg-agent/kernel";
import type { PluginCapabilities, PluginCost, PluginPersonas } from "@borg-agent/plugin-sdk/capabilities";

// Plugin identity is supplied by the kernel, never by the caller.
type Owned<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (owner: string, ...args: A) => R
    : never;
};
type Broker<K extends keyof PluginCapabilities> = Owned<PluginCapabilities[K]> & {
  abortOwned(owner: string): void | Promise<void>;
};
type Graphs = PluginCapabilities["graphs"];
export interface HostServices {
  readonly personas?: PluginPersonas;
  readonly costs?: PluginCost;
  readonly graphContributions?: Owned<Pick<Graphs, "registerStep" | "registerTrigger">> &
    Pick<Graphs, "listSteps" | "listTriggers"> & { removePlugin(id: string): void };
  readonly scheduler?: Owned<PluginCapabilities["scheduler"]> & { cancelOwned(id: string): void };
  readonly processes?: Broker<"process">;
  readonly sandbox?: PluginCapabilities["sandbox"];
  readonly channels?: Owned<PluginCapabilities["channels"]> & { removePlugin(id: string): void };
  readonly http?: Broker<"http">;
  readonly webSockets?: Broker<"webSockets">;
  readonly tls?: Broker<"tls">;
  readonly oauth?: Broker<"oauth">;
  readonly a2a?: PluginCapabilities["a2a"];
}

/** Select providers per host. Only the wrappers for installed services are created. */
export function hostCapabilities(services: HostServices): CapabilityProvider {
  return {
    bind: (scope) => bind(services, scope),
    async release(id) {
      const steps = [
        () => services.channels?.removePlugin(id),
        () => services.graphContributions?.removePlugin(id),
        () => services.scheduler?.cancelOwned(id),
        () => services.http?.abortOwned(id),
        () => services.webSockets?.abortOwned(id),
        () => services.tls?.abortOwned(id),
        () => services.oauth?.abortOwned(id),
        () => services.processes?.abortOwned(id),
      ];
      const results = await Promise.allSettled(steps.map(async (close) => close()));
      const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, "Plugin resource cleanup failed");
    },
  };
}

function bind(services: HostServices, scope: CapabilityScope): HostCapabilities {
  const { pluginId, assertPermission, assertContribution, track, trackOperation, stage } = scope;
  const {
    costs, personas, sandbox, graphContributions, scheduler, processes,
    http, channels, webSockets, tls, oauth, a2a,
  } = services;
  const bound: { -readonly [K in keyof HostCapabilities]: HostCapabilities[K] } = {};
  if (costs) bound.cost = {
    summary: () => {
      assertPermission("cost.read");
      return costs.summary();
    },
    subscribe: (handler) => {
      assertPermission("cost.read");
      return track(
        costs.subscribe((summary) =>
          trackOperation(Promise.resolve(handler(summary))),
        ),
      );
    },
  };

  if (personas) bound.personas = {
    get: (personaId) => {
      assertPermission("personas.read");
      return personas.get(personaId);
    },
    list: (includeArchived) => {
      assertPermission("personas.read");
      return personas.list(includeArchived);
    },
    getDefault: () => {
      assertPermission("personas.read");
      return personas.getDefault();
    },
    setDefault: (personaId) => {
      assertPermission("personas.write");
      return personas.setDefault(personaId);
    },
    create: (candidate) => {
      assertPermission("personas.write");
      return personas.create(candidate);
    },
    update: (personaId, patch) => {
      assertPermission("personas.write");
      return personas.update(personaId, patch);
    },
    archive: (personaId) => {
      assertPermission("personas.write");
      return personas.archive(personaId);
    },
  };

  if (sandbox) bound.sandbox = {
    run: (input) => {
      assertPermission("sandbox.run");
      const operation = scope.currentCommand();
      if (operation && !operation.active) {
        throw new Error(`Command ${operation.commandId} context is no longer active`);
      }
      return trackOperation(sandbox.run({
        ...input,
        signal: AbortSignal.any([
          ...(input.signal ? [input.signal] : []),
          ...(operation ? [operation.signal] : []),
          scope.signal,
        ]),
      }));
    },
  };

  if (graphContributions) bound.graphs = {
    registerStep: (contribution) => {
      assertPermission("graphs.contribute");
      assertContribution("graphStep");
      return stage(() =>
        graphContributions.registerStep(
          pluginId,
          {
            ...contribution,
            execute: (config, graphContext) => {
              const signal = AbortSignal.any([
                graphContext.signal,
                scope.signal,
              ]);
              return scope.outsideCommand(() =>
                trackOperation(
                  Promise.resolve().then(() =>
                    contribution.execute(config, {
                      ...graphContext,
                      signal,
                    }),
                  ),
                ),
              );
            },
          },
        ),
      );
    },
    registerTrigger: (contribution) => {
      assertPermission("graphs.contribute");
      assertContribution("graphTrigger");
      return stage(() =>
        graphContributions.registerTrigger(
          pluginId,
          {
            ...contribution,
            subscribe: (config, trigger, graphSignal) => {
              const signal = AbortSignal.any([
                graphSignal,
                scope.signal,
              ]);
              return scope.outsideCommand(() =>
                trackOperation(
                  Promise.resolve().then(() =>
                    contribution.subscribe(
                      config,
                      async (input) => {
                        signal.throwIfAborted();
                        await trigger(input);
                      },
                      signal,
                    ),
                  ),
                ),
              );
            },
          },
        ),
      );
    },
    listSteps: () => {
      assertPermission("graphs.readContributions");
      return graphContributions.listSteps();
    },
    listTriggers: () => {
      assertPermission("graphs.readContributions");
      return graphContributions.listTriggers();
    },
  };

  if (scheduler) bound.scheduler = {
    schedule: (id, runAt, callback) => {
      assertPermission("scheduler.manage");
      return stage(() =>
        scheduler.schedule(pluginId, id, runAt, (signal) =>
          scope.outsideCommand(() =>
            trackOperation(
              Promise.resolve(
                callback(
                  AbortSignal.any([signal, scope.signal]),
                ),
              ),
            ),
          ),
        ),
      );
    },
    scheduleCron: (id, expression, callback) => {
      assertPermission("scheduler.manage");
      return stage(() =>
        scheduler.scheduleCron(
          pluginId,
          id,
          expression,
          (signal) =>
            scope.outsideCommand(() =>
              trackOperation(
                Promise.resolve(
                  callback(
                    AbortSignal.any([signal, scope.signal]),
                  ),
                ),
              ),
            ),
        ),
      );
    },
    cancel: (id) => {
      assertPermission("scheduler.manage");
      return scheduler.cancel(pluginId, id);
    },
  };

  if (processes) bound.process = {
    spawn: (command, args, spawnOptions) => {
      assertPermission("subprocess:mcp");
      const operation = scope.currentCommand();
      if (operation && !operation.active) {
        throw new Error(
          `Command ${operation.commandId} context is no longer active`,
        );
      }
      return trackOperation(
        Promise.resolve().then(() =>
          processes.spawn(pluginId, command, args, {
            ...(spawnOptions?.cwd !== undefined
              ? { cwd: spawnOptions.cwd }
              : {}),
            ...(spawnOptions?.env !== undefined
              ? { env: spawnOptions.env }
              : {}),
            ...(spawnOptions?.graceTimeoutMs !== undefined
              ? { graceTimeoutMs: spawnOptions.graceTimeoutMs }
              : {}),
            signal: AbortSignal.any([
              ...(spawnOptions?.signal ? [spawnOptions.signal] : []),
              ...(operation ? [operation.signal] : []),
              scope.signal,
            ]),
          }),
        ),
      );
    },
  };

  if (http) bound.http = {
    fetch: (input, init) => {
      assertPermission("network:dynamic");
      const operation = scope.currentCommand();
      if (operation && !operation.active) {
        throw new Error(
          `Command ${operation.commandId} context is no longer active`,
        );
      }
      return trackOperation(
        Promise.resolve().then(() =>
          http.fetch(pluginId, input, {
            ...(init ?? {}),
            signal: AbortSignal.any([
              ...(init?.signal ? [init.signal] : []),
              ...(input instanceof Request && input.signal
                ? [input.signal]
                : []),
              ...(operation ? [operation.signal] : []),
              scope.signal,
            ]),
          }),
        ),
      );
    },
  };

  if (channels) bound.channels = {
    register: (adapter) => {
      assertPermission("channels.register");
      assertContribution("channel");
      return stage(() =>
        channels.register(pluginId, {
          ...adapter,
          ...(adapter.start
            ? {
                start: (startContext) =>
                  trackOperation(
                    Promise.resolve().then(() =>
                      adapter.start?.({
                        ...startContext,
                        signal: AbortSignal.any([
                          startContext.signal,
                          scope.signal,
                        ]),
                      }),
                    ),
                  ),
              }
            : {}),
          send: (request) =>
            trackOperation(
              Promise.resolve().then(() =>
                adapter.send({
                  ...request,
                  signal: AbortSignal.any([
                    ...(request.signal ? [request.signal] : []),
                    scope.signal,
                  ]),
                }),
              ),
            ),
        }),
      );
    },
    send: (request) => {
      assertPermission("channels.send");
      const operation = scope.currentCommand();
      return trackOperation(
        channels.send(pluginId, {
          ...request,
          signal: AbortSignal.any([
            ...(request.signal ? [request.signal] : []),
            ...(operation ? [operation.signal] : []),
            scope.signal,
          ]),
        }),
      );
    },
  };

  if (webSockets) bound.webSockets = {
    connect: (url, connectOptions) => {
      assertPermission("network:websocket");
      const operation = scope.currentCommand();
      return trackOperation(
        webSockets.connect(pluginId, url, {
          ...(connectOptions ?? {}),
          signal: AbortSignal.any([
            ...(connectOptions?.signal ? [connectOptions.signal] : []),
            ...(operation ? [operation.signal] : []),
            scope.signal,
          ]),
        }),
      );
    },
  };

  if (tls) bound.tls = {
    connect: (connectOptions) => {
      assertPermission("network:tls");
      const operation = scope.currentCommand();
      return trackOperation(
        tls.connect(pluginId, {
          ...connectOptions,
          signal: AbortSignal.any([
            ...(connectOptions?.signal ? [connectOptions.signal] : []),
            ...(operation ? [operation.signal] : []),
            scope.signal,
          ]),
        }),
      );
    },
  };

  if (oauth) bound.oauth = {
    connect: (request, signal, accountId) => {
      assertPermission("oauth.connect");
      const operation = scope.currentCommand();
      return trackOperation(
        oauth.connect(
          pluginId,
          request,
          AbortSignal.any([
            ...(signal ? [signal] : []),
            ...(operation ? [operation.signal] : []),
            scope.signal,
          ]),
          accountId,
        ),
      );
    },
    snapshot: (accountId) => {
      assertPermission("oauth.connect");
      return oauth.snapshot(pluginId, accountId);
    },
    accessToken: (signal, accountId) => {
      assertPermission("oauth.connect");
      const operation = scope.currentCommand();
      return trackOperation(
        oauth.accessToken(
          pluginId,
          AbortSignal.any([
            ...(signal ? [signal] : []),
            ...(operation ? [operation.signal] : []),
            scope.signal,
          ]),
          accountId,
        ),
      );
    },
    disconnect: (accountId) => {
      assertPermission("oauth.connect");
      return trackOperation(
        oauth.disconnect(pluginId, accountId),
      );
    },
  };

  if (a2a) bound.a2a = {
    snapshot: () => {
      assertPermission("a2a.read");
      return a2a.snapshot();
    },
  };
  return bound;
}
