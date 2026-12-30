import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { createCodeKernel, runTask } from "./index";

async function allowOnce(title: string, prompt: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    process.stderr.write(`${title}\n${prompt}\nAllow once? [y/N] `);
    for await (const answer of terminal) return answer === "y";
    return false; // EOF
  } finally {
    terminal.close();
  }
}

async function main() {
  const prompt = process.argv.slice(2).join(" ").trim();
  if (!prompt) throw new Error("Usage: borg-code <prompt>");
  const kernel = createCodeKernel(process.env.BORG_CODE_HOME ?? path.join(homedir(), ".borg-code"));
  const approval = kernel.interactions.subscribe(async (pending) => {
    for (const request of pending) {
      if (request.form !== "approval") continue;
      const allow = await allowOnce(request.title, request.prompt).catch(() => false);
      kernel.interactions.respond(request.id, {
        kind: "approval", decision: allow ? "allow" : "deny", duration: "once",
      });
    }
  });
  try {
    await kernel.start();
    const { result, directory } = await runTask(kernel, prompt, process.env.BORG_OLLAMA_MODEL);
    console.log(result.output);
    console.log(`Workspace: ${directory}`);
  } finally {
    await approval.dispose();
    await kernel.stop();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
