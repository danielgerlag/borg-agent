# Borg Code

This private Node CLI runs coding tasks in a fresh session workspace. From the repository root, install dependencies with pnpm 12 and use Node 24.

```sh
pnpm --filter @borg/distribution-borg-code... build
pnpm --filter @borg/distribution-borg-code start scenario:code
```

Type `y` to approve the single file write. The mock provider requests a new `sum.js` through the filesystem tool. The CLI prints the result and the workspace path. Without an interactive terminal, approval requests are denied. The offline test supplies an approval through the kernel and checks the resulting source file.

```sh
pnpm exec vitest run distributions/borg-code/test
```

## Configuration

- The default profile is `~/.borg-code`. Set `BORG_CODE_HOME` to a dedicated directory to change it. SQLite state, workspaces and development secrets are stored there. The development vault stores plaintext. Use only disposable credentials.
- No model credentials are required. The mock provider handles fixture prompts by default. For ordinary tasks, run Ollama locally with a tool-capable model installed and set `BORG_OLLAMA_MODEL` to that exact model ID. The CLI discovers models on the configured Ollama endpoint, defaulting to `http://localhost:11434/v1`.
- The host installs the ReAct and CodeAct strategies. The default profile uses ReAct. CodeAct requires a matching profile and a session workspace. Only use code execution with trusted inputs and an appropriate operating system sandbox.
- Import `createCodeKernel` and `runTask` from `@borg/distribution-borg-code/host` to supply your own interaction handler. Call `kernel.start()` before running tasks and `kernel.stop()` on shutdown.

## Plugins

- Storage and accounting use `borg.config.sqlite`, `borg.secrets.dev` and `borg.usage`.
- Models use `borg.mock-llm` and `borg.ollama`.
- Execution and context use `borg.tools.core`, `borg.mcp`, `borg.context-map` and `borg.memory.knowledge`.
- `borg.security.prompt-injection` scans prompts and results.

The host supplies persona profiles, network and process brokers, sandbox execution, loop strategies and usage aggregation. MCP starts with no configured servers.
