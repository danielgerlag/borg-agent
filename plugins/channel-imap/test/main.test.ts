import { createFakePluginContext } from "@borg-agent/plugin-sdk/testing";
import { readFile } from "node:fs/promises";
import { type CommandDefinition } from "@borg-agent/contracts";
import { imapChannelInject } from "../src/contract";
import type { ChannelAdapter, ChannelInboundDraft, PluginRuntime, PluginTls } from "@borg-agent/plugin-sdk/capabilities";
import type { PluginBus, PluginContext, PluginLogger } from "@borg-agent/plugin-sdk";
import { createTestHarness } from "@borg-agent/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import {
  describeImapConfigError,
  parseImapChannelConfig,
} from "../src/config";
import plugin, {
  IMAP_CHANNEL_ADAPTER_ID,
  IMAP_DEFAULT_MAILBOX,
  IMAP_PASSWORD_SECRET_KEY,
  ImapFakeTransport,
} from "../src/main";
import {
  createBackgroundRuntime,
  FakeTls,
  ScriptedImapServer,
} from "./harness";

type CommandHandler = (
  input: unknown,
  signal: AbortSignal,
) => unknown | Promise<unknown>;

function createImapFixture(options?: {
  readonly enabled?: boolean;
  readonly host?: string;
  readonly username?: string;
  readonly password?: string;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly config?: Record<string, unknown>;
  readonly tls?: PluginTls;
  readonly runtime?: PluginRuntime;
  readonly logger?: PluginLogger;
}) {
  const handlers = new Map<string, CommandHandler>();
  const adapters: ChannelAdapter[] = [];
  const secrets = new Map<string, string>(
    Object.entries(options?.secrets ?? {}),
  );
  if (options?.password) {
    secrets.set(IMAP_PASSWORD_SECRET_KEY, options.password);
  }
  const silentLogger: PluginLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  let config: Record<string, unknown> = options?.config ?? {
    enabled: options?.enabled === true,
    host: options?.host ?? "",
    username: options?.username ?? "",
    mailbox: IMAP_DEFAULT_MAILBOX,
  };
  const listeners = new Set<(document: Record<string, unknown>) => void>();
  const bus = {
    handle: (command: { readonly id: string }, handler: CommandHandler) => {
      handlers.set(command.id, handler);
      return {
        dispose: () => {
          if (handlers.get(command.id) === handler) {
            handlers.delete(command.id);
          }
        },
      };
    },
    invoke: async (
      command: { readonly id: string },
      input: unknown,
      invokeOptions?: { readonly signal?: AbortSignal | undefined },
    ) => {
      const handler = handlers.get(command.id);
      if (!handler) {
        throw new Error(`Command ${command.id} is unavailable`);
      }
      return handler(
        input,
        invokeOptions?.signal ?? new AbortController().signal,
      );
    },
    provides: (command: { readonly id: string }) => handlers.has(command.id),
    emit: async () => undefined,
    on: () => ({ dispose: () => undefined }),
  } as unknown as PluginBus;
  const context = createFakePluginContext({
    pluginId: "borg.channel.imap",
    signal: new AbortController().signal,
    bus,
    config: {
      get: async () => config,
      update: async (patch: Readonly<Record<string, unknown>>) => {
        config = { ...config, ...patch };
        for (const listener of [...listeners]) {
          await listener(config);
        }
        return config;
      },
      watch: (handler: (document: Record<string, unknown>) => void) => {
        listeners.add(handler);
        return {
          dispose: () => {
            listeners.delete(handler);
          },
        };
      },
    },
    secrets: {
      get: async (key: string) => secrets.get(key),
      has: async (key: string) => secrets.has(key),
      set: async (key: string, value: string) => {
        secrets.set(key, value);
      },
      delete: async (key: string) => {
        secrets.delete(key);
      },
    },
    channels: {
      register: (registered: ChannelAdapter) => {
        adapters.push(registered);
        return {
          dispose: () => {
            const index = adapters.indexOf(registered);
            if (index >= 0) {
              adapters.splice(index, 1);
            }
          },
        };
      },
    },
    sandbox: {
      run: async () => {
        throw new Error("Sandbox runs are unused");
      },
    },
    logger: options?.logger ?? silentLogger,
    tls: options?.tls ?? { connect: async () => { throw new Error("Unexpected TLS connection"); } },
    runtime: options?.runtime ?? { spawn: () => ({ dispose() {} }) },
  } as unknown as PluginContext);
  return {
    context,
    adapter: () => adapters.at(-1),
    adapters: () => [...adapters],
    invoke: <T>(
      command: CommandDefinition,
      input: unknown,
      signal?: AbortSignal,
    ): Promise<T> =>
      bus.invoke(command, input, signal ? { signal } : undefined) as Promise<T>,
  };
}

describe("ImapFakeTransport", () => {
  it("injects inbound drafts into the active ingest", async () => {
    const runtime = new ImapFakeTransport({
      id: IMAP_CHANNEL_ADAPTER_ID,
      readPassword: async () => undefined,
    });
    const drafts: ChannelInboundDraft[] = [];
    runtime.start({
      ingest: (draft) => {
        drafts.push(draft);
      },
      signal: new AbortController().signal,
    });
    const accepted = await runtime.inject({
      text: "hello mailbox",
      sender: "alice@example.com",
    });
    expect(accepted.accepted).toBe(true);
    expect(drafts).toEqual([
      expect.objectContaining({
        text: "hello mailbox",
        destinationId: IMAP_DEFAULT_MAILBOX,
        externalId: accepted.externalId,
        sender: "alice@example.com",
      }),
    ]);
    runtime.dispose();
  });
});

describe("borg.channel.imap", () => {
  it("agrees with its static manifest", async () => {
    const manifest = JSON.parse(
      await readFile(new URL("../borg.plugin.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    expect(plugin).toMatchObject({
      id: manifest.id,
      version: manifest.version,
      permissions: manifest.permissions,
      contributes: manifest.contributes,
    });
    expect(manifest.permissions).toEqual([
      "channels.register",
      "network:tls",
      "runtime.background",
      "secrets:read",
      "secrets:write",
      "ui.settings",
    ]);
    expect(manifest).toMatchObject({
      ui: "@borg/plugin-channel-imap/ui",
    });
  });

  it("fills IMAP config defaults", () => {
    expect(parseImapChannelConfig({})).toEqual({ accounts: [] });
  });

  it("lifts a stored singleton into the default account", () => {
    expect(
      parseImapChannelConfig({
        enabled: true,
        host: "imap.example.com",
        username: "borg@example.com",
      }),
    ).toEqual({
      accounts: [
        {
          id: "default",
          name: "IMAP",
          enabled: true,
          host: "imap.example.com",
          port: 993,
          username: "borg@example.com",
          mailbox: IMAP_DEFAULT_MAILBOX,
        },
      ],
    });
  });

  it("refuses unknown keys", () => {
    expect(() =>
      parseImapChannelConfig({ enabled: false, password: "leak" }),
    ).toThrow();
  });

  it("requires unique ids and at most eight accounts", () => {
    expect(() =>
      parseImapChannelConfig({
        accounts: [
          { id: "work", name: "Work" },
          { id: "work", name: "Also work" },
        ],
      }),
    ).toThrow();
    expect(
      parseImapChannelConfig({
        accounts: Array.from({ length: 8 }, (_value, index) => ({
          id: `acct-${index}`,
          name: `Account ${index}`,
        })),
      }).accounts,
    ).toHaveLength(8);
    expect(() =>
      parseImapChannelConfig({
        accounts: Array.from({ length: 9 }, (_value, index) => ({
          id: `acct-${index}`,
          name: `Account ${index}`,
        })),
      }),
    ).toThrow();
  });

  it("describes config errors without exposing secrets", () => {
    expect(describeImapConfigError(new Error("boom"))).toBe("boom");
    expect(describeImapConfigError("nope")).toBe("IMAP settings are invalid");
    try {
      parseImapChannelConfig({ port: 0 });
      throw new Error("expected parse to fail");
    } catch (error) {
      expect(describeImapConfigError(error).length).toBeGreaterThan(0);
    }
  });

  it("registers a second account without disposing the default adapter", async () => {
    const fixture = createImapFixture({
      secrets: {
        [IMAP_PASSWORD_SECRET_KEY]: "secret",
        [`work.${IMAP_PASSWORD_SECRET_KEY}`]: "work-secret",
      },
      config: {
        accounts: [
          {
            id: "default",
            name: "IMAP",
            enabled: true,
            host: "imap.example.com",
            port: 993,
            username: "borg@example.com",
            mailbox: IMAP_DEFAULT_MAILBOX,
          },
          {
            id: "work",
            name: "Work",
            enabled: true,
            host: "imap.work.example.com",
            port: 993,
            username: "work@example.com",
            mailbox: "Archive",
          },
        ],
      },
    });
    const harness = await createTestHarness(plugin, fixture.context);
    expect(fixture.adapters().map((adapter) => adapter.id).sort()).toEqual([
      IMAP_CHANNEL_ADAPTER_ID,
      `${IMAP_CHANNEL_ADAPTER_ID}.work`,
    ]);
    const defaultAdapter = fixture
      .adapters()
      .find((adapter) => adapter.id === IMAP_CHANNEL_ADAPTER_ID);
    expect(defaultAdapter?.destinations).toEqual([IMAP_DEFAULT_MAILBOX]);
    expect(
      fixture
        .adapters()
        .find((adapter) => adapter.id === `${IMAP_CHANNEL_ADAPTER_ID}.work`)
        ?.destinations,
    ).toEqual(["Archive"]);

    await fixture.context.config.update({
      accounts: [
        {
          id: "default",
          name: "IMAP",
          enabled: true,
          host: "imap.example.com",
          port: 993,
          username: "borg@example.com",
          mailbox: IMAP_DEFAULT_MAILBOX,
        },
        {
          id: "work",
          name: "Work",
          enabled: true,
          host: "imap.work.example.com",
          port: 993,
          username: "work@example.com",
          mailbox: "Sent",
        },
      ],
    });
    expect(defaultAdapter).toBe(
      fixture
        .adapters()
        .find((adapter) => adapter.id === IMAP_CHANNEL_ADAPTER_ID),
    );
    expect(
      fixture
        .adapters()
        .find((adapter) => adapter.id === `${IMAP_CHANNEL_ADAPTER_ID}.work`)
        ?.destinations,
    ).toEqual(["Sent"]);
    await harness.deactivate();
  });

  it("stays unregistered until enabled with host, username, and password", async () => {
    const fixture = createImapFixture();
    const harness = await createTestHarness(plugin, fixture.context);
    expect(fixture.adapter()).toBeUndefined();
    await fixture.context.config.update({
      enabled: true,
      host: "imap.example.com",
      username: "borg@example.com",
    });
    expect(fixture.adapter()).toBeUndefined();
    await fixture.context.secrets.set(IMAP_PASSWORD_SECRET_KEY, "secret");
    await fixture.context.config.update({ enabled: true });
    expect(fixture.adapter()?.id).toBe(IMAP_CHANNEL_ADAPTER_ID);
    expect(fixture.adapter()?.capacity).toBe("private");
    await harness.deactivate();
  });

  it("injects a typed inbound draft through the registered adapter", async () => {
    const fixture = createImapFixture({
      enabled: true,
      host: "imap.example.com",
      username: "borg@example.com",
      password: "secret",
    });
    const harness = await createTestHarness(plugin, fixture.context);
    const adapter = fixture.adapter();
    expect(adapter?.id).toBe(IMAP_CHANNEL_ADAPTER_ID);
    const drafts: ChannelInboundDraft[] = [];
    await adapter?.start?.({
      ingest: (draft) => {
        drafts.push(draft);
      },
      signal: new AbortController().signal,
    });
    const result = await fixture.invoke<{
      accepted: true;
      externalId: string;
    }>(imapChannelInject, {
      text: "from imap",
      externalId: "imap-ext-1",
      sender: "bob@example.com",
      classification: "internal",
    });
    expect(result).toEqual({
      accepted: true,
      externalId: "imap-ext-1",
    });
    expect(drafts).toEqual([
      expect.objectContaining({
        text: "from imap",
        destinationId: IMAP_DEFAULT_MAILBOX,
        externalId: "imap-ext-1",
        sender: "bob@example.com",
        classification: "internal",
      }),
    ]);
    await harness.deactivate();
  });

  it("re-registers destinations when the mailbox changes", async () => {
    const fixture = createImapFixture({
      enabled: true,
      host: "imap.example.com",
      username: "borg@example.com",
      password: "secret",
    });
    const harness = await createTestHarness(plugin, fixture.context);
    await fixture.context.config.update({ mailbox: "Archive" });
    const adapter = fixture.adapter();
    expect(adapter?.destinations).toEqual(["Archive"]);
    const drafts: ChannelInboundDraft[] = [];
    await adapter?.start?.({
      ingest: (draft) => {
        drafts.push(draft);
      },
      signal: new AbortController().signal,
    });
    await fixture.invoke(imapChannelInject, { text: "archived" });
    expect(drafts[0]?.destinationId).toBe("Archive");
    await harness.deactivate();
  });

  it("unregisters when the password is deleted and config is saved", async () => {
    const fixture = createImapFixture({
      enabled: true,
      host: "imap.example.com",
      username: "borg@example.com",
      password: "secret",
    });
    const harness = await createTestHarness(plugin, fixture.context);
    expect(fixture.adapter()?.id).toBe(IMAP_CHANNEL_ADAPTER_ID);
    await fixture.context.secrets.delete(IMAP_PASSWORD_SECRET_KEY);
    await fixture.context.config.update({});
    expect(fixture.adapter()).toBeUndefined();
    await harness.deactivate();
  });

  it("keeps inject working while a live TLS session is connected", async () => {
    const fake = new FakeTls();
    fake.onPeer = async (peer) => {
      const server = new ScriptedImapServer(peer);
      await server.greet("* OK IMAP4rev1 ready");
      await server.expectLogin("borg@example.com", "secret");
      await server.expectSelect("INBOX");
      await server.idleUntilAbort();
    };
    const fixture = createImapFixture({
      enabled: true,
      host: "imap.example.com",
      username: "borg@example.com",
      password: "secret",
      tls: fake,
      runtime: createBackgroundRuntime(),
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
    });
    const harness = await createTestHarness(plugin, fixture.context);
    const adapter = fixture.adapter();
    expect(adapter?.id).toBe(IMAP_CHANNEL_ADAPTER_ID);
    const drafts: ChannelInboundDraft[] = [];
    await adapter?.start?.({
      ingest: (draft) => {
        drafts.push(draft);
      },
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(fake.connections).toHaveLength(1));
    expect(fake.connections[0]).toMatchObject({
      host: "imap.example.com",
      port: 993,
    });
    expect(JSON.stringify(fake.connections)).not.toContain("secret");
    const result = await fixture.invoke<{
      accepted: true;
      externalId: string;
    }>(imapChannelInject, { text: "from inject while live" });
    expect(result.accepted).toBe(true);
    expect(drafts).toEqual([
      expect.objectContaining({
        text: "from inject while live",
        destinationId: IMAP_DEFAULT_MAILBOX,
      }),
    ]);
    await harness.deactivate();
  });
});

