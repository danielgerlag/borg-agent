import type { LoopStrategyContribution } from "@borg-agent/plugin-sdk";

export const react = { id: "react", useTools: true } as const satisfies LoopStrategyContribution;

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

export const codeAct = {
  id: "code-act",
  useTools: false,
  instruction: CODEACT_INSTRUCTION,
  parseCode: parseCodeFence,
} as const;
