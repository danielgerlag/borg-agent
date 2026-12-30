import { defineDistribution } from "@borg-agent/kernel/distribution";

export const codeDistribution = defineDistribution({
  id: "borg.code",
  name: "Borg Code",
  branding: { appName: "Borg Code", bundleId: "com.danielgerlag.borg.code" },
  version: "0.1.0",
  kernel: "^0.2.0",
  plugins: [
    "borg.config.sqlite",
    "borg.security.prompt-injection",
    "borg.ollama",
    "borg.mock-llm",
    "borg.memory.knowledge",
    "borg.secrets.dev",
    "borg.tools.core",
    "borg.mcp",
    "borg.context-map",
    "borg.usage",
  ],
  defaults: { models: ["borg.mock-llm:mock:scripted"] },
});
