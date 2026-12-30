import type { LoopStrategyContribution, PluginSandbox } from "@borg-agent/plugin-sdk/capabilities";

export const react: LoopStrategyContribution = {
  id: "react",
  useTools: true,
  decide(_turn, { toolCallCount }) {
    return toolCallCount ? "tools" : "finish";
  },
};

const CODEACT_INSTRUCTION =
  "Act by emitting one fenced javascript or python block. When the task is done, reply with the final answer and no code fence.";

function parseCodeFence(
  content: string,
): { language: "javascript" | "python"; source: string } | undefined {
  const match = content.match(
    /```(javascript|js|python|py)[ \t]*\n([\s\S]*?)```/i,
  );
  if (!match) {
    return undefined;
  }
  const tag = match[1]!.toLowerCase();
  return {
    language: tag === "python" || tag === "py" ? "python" : "javascript",
    source: match[2] ?? "",
  };
}

/** The host supplies the sandbox. A run can only use its own session root. */
export function codeAct(sandbox: PluginSandbox) {
  return {
    id: "code-act",
    create({ profileStrategy, workspaceRoot }: {
      profileStrategy: string | undefined;
      workspaceRoot: string | undefined;
    }) {
      if (profileStrategy !== "code-act") throw new Error("Code execution requires a matching persona");
      if (!workspaceRoot) throw new Error("CodeAct requires a session workspace");
      return {
        id: "code-act",
        useTools: false,
        instruction: CODEACT_INSTRUCTION,
        async decide({ signal }, { content, toolCallCount }) {
          if (toolCallCount) throw new Error("CodeAct does not accept tool calls");
          const fence = parseCodeFence(content ?? "");
          if (!fence) return "finish";
          signal.throwIfAborted();
          const result = await sandbox.run({
            kind: fence.language === "python" ? "uv" : "node",
            source: fence.source,
            root: workspaceRoot,
            signal,
          });
          return {
            observation: `Sandbox exit ${result.exitCode}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
          };
        },
      } satisfies LoopStrategyContribution & { instruction: string };
    },
  };
}
