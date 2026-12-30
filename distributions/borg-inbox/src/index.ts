import { defineDistribution } from "@borg-agent/kernel/distribution";

export const inboxDistribution = defineDistribution({
  id: "borg.inbox",
  name: "Borg Inbox",
  version: "0.1.0",
  kernel: "^0.2.0",
  plugins: [
    "borg.config.sqlite",
    "borg.secrets.os",
    "borg.security.prompt-injection",
    "borg.ollama",
    "borg.mock-llm",
    "borg.memory.knowledge",
    "borg.channel.m365",
    "borg.channel.google",
    "borg.channel.slack",
    "borg.channel.mock",
    "borg.search.tavily",
    "borg.feedback",
    "borg.bots",
  ],
  defaults: { models: ["borg.mock-llm:mock:scripted"] },
});
