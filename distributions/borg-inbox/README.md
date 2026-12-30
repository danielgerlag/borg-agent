# Borg Inbox

A headless Node reference for messaging and classification controls. Each outbound channel request is checked against the adapter's ceiling using the higher of the payload and run classifications. Exceeding the ceiling denies the send before interactive approval. Public adapters only accept public data. A message with no classification defaults to internal.

From the repository root, use Node 24 and pnpm 12.

```sh
pnpm --filter @borg/distribution-borg-inbox... build
pnpm exec vitest run distributions/borg-inbox/test
```

The offline test uses a temporary profile, an in-memory stand-in for the OS vault and the mock channel. It verifies that a confidential send is denied, a public send succeeds, and no approval prompt can override the ceiling.

## Embedding

```ts
import { createInboxKernel } from "@borg/distribution-borg-inbox/host";
import { mockChannelSend } from "@borg/plugin-channel-mock/contract";

const kernel = createInboxKernel({ dataDirectory, openExternal }, osVault);
try {
  await kernel.start();
  const receipt = await kernel.bus.invoke(mockChannelSend, {
    text: "Public bulletin", classification: "public", idempotencyKey: "bulletin-1",
  });
  console.log(receipt.status);
} finally {
  await kernel.stop();
}
```

Supply a private writable `dataDirectory` and an OS-backed `SecretStoreProvider` with `kind: "os"` from `@borg-agent/plugin-sdk/capabilities`. The host registers this vault as `borg.secrets.os` so plain Node can run without Electron safeStorage. There is no plaintext fallback. The embedder owns the vault's protection and lifecycle.

Configure live connectors only when needed. For Google or Microsoft 365, supply an `openExternal` callback to open OAuth authorization URLs, configure the connector client ID and authorize an account. Slack requires its app and bot tokens. Tavily requires an API key. Use the plugins' account and connection commands to save credentials. Handle approval and feedback requests through `kernel.interactions` before launching unattended work. The default model is offline. For local models connect Ollama using `borg.ollama.connect` and select an installed model explicitly.

## Plugins

- Channels use `borg.channel.m365`, `borg.channel.google`, `borg.channel.slack` and `borg.channel.mock`.
- Governance and background work use `borg.security.prompt-injection`, `borg.feedback` and `borg.bots`.
- Research and memory use `borg.search.tavily` and `borg.memory.knowledge`.
- Models use `borg.mock-llm` and `borg.ollama`.
- Storage uses `borg.config.sqlite` and the host's `borg.secrets.os` adapter.

The host supplies ReAct, persona profiles, channel routing, OAuth, HTTP, WebSocket and scheduler services.
