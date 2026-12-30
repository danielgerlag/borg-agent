import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { distributionPlugins } from "../../../scripts/distribution-plugins.mjs";
import desktopPackage from "../package.json";
import { describe, expect, it } from "vitest";
import { desktopDistribution } from "@borg/distribution-desktop";
import { helloWorldDistribution } from "@borg/distribution-hello-world";
import { printBenchDistribution } from "@borg/distribution-print-bench";
import { bundledMainPlugins } from "../src/main/bundled-plugins";
import { bundledUiPlugins } from "../src/renderer/bundled-ui-plugins";

function bundledPluginIds(): string[] {
  return [
    ...new Set([
      ...desktopDistribution.plugins.map((plugin) => plugin.id),
      ...helloWorldDistribution.plugins.map((plugin) => plugin.id),
      ...printBenchDistribution.plugins.map((plugin) => plugin.id),
    ]),
  ].sort((left, right) => left.localeCompare(right));
}

const baselineUiIds = [
  "borg.a2a",
  "borg.anthropic",
  "borg.azure",
  "borg.bots",
  "borg.channel.discord",
  "borg.channel.google",
  "borg.channel.imap",
  "borg.channel.m365",
  "borg.channel.slack",
  "borg.chat",
  "borg.coinbase",
  "borg.copilot",
  "borg.feedback",
  "borg.graphs",
  "borg.hello",
  "borg.mcp",
  "borg.mcp-apps",
  "borg.mock-llm",
  "borg.ollama",
  "borg.openai",
  "borg.openrouter",
  "borg.personas",
  "borg.remote",
  "borg.search.brave",
  "borg.search.tavily",
  "borg.secrets.dev",
  "borg.secrets.os",
  "borg.themes",
  "borg.usage",
  "example.hello-world",
  "example.print-bench",
] as const;

function manifestId(manifest: unknown): string {
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("id" in manifest) ||
    typeof manifest.id !== "string"
  ) {
    throw new Error("Bundled plugin manifest is missing id");
  }
  return manifest.id;
}

describe("bundled plugins", () => {
  it("resolves the generated entries from distributions without app plugin dependencies", () => {
    expect(Object.keys(desktopPackage.dependencies).filter((name) =>
      /^@borg\/(plugin|example)-/.test(name),
    )).toEqual([]);
    const plugins = distributionPlugins(path.resolve(import.meta.dirname, "../package.json"));
    expect(plugins.map(({ id }) => id)).toEqual(bundledPluginIds());
    expect(plugins.filter(({ ui }) => ui).map(({ id }) => id)).toEqual([...baselineUiIds]);
  });

  it("rejects a plugin available only through a sibling distribution", () => {
    const root = mkdtempSync(path.join(tmpdir(), "borg-distributions-"));
    const scope = path.join(root, "node_modules", "@borg");
    const write = (file: string, contents: unknown) => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(contents));
    };
    try {
      const app = path.join(root, "package.json");
      write(app, { dependencies: { "@borg/distribution-a": "*", "@borg/distribution-b": "*" } });
      const id = "test.shared";
      const name = "@borg/plugin-shared";
      const plugin = path.join(scope, "plugin-shared");
      write(path.join(plugin, "package.json"), {
        name, borg: { id, manifest: "borg.plugin.json", main: "/main" },
      });
      write(path.join(plugin, "borg.plugin.json"), { id, main: name + "/main" });
      write(path.join(plugin, "main.js"), {});
      for (const suffix of ["a", "b"]) {
        const directory = path.join(scope, "distribution-" + suffix);
        write(path.join(directory, "package.json"), {
          main: "index.json", dependencies: suffix === "a" ? { [name]: "*" } : {},
        });
        write(path.join(directory, "index.json"), { distribution: { id: suffix, plugins: [id] } });
      }
      expect(() => distributionPlugins(app)).toThrow(
        "@borg/distribution-b declares test.shared without a plugin dependency",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("matches the union of the host distributions and the UI baseline", () => {
    expect(bundledMainPlugins.map((source) => manifestId(source.manifest))).toEqual(
      bundledPluginIds(),
    );
    expect(Object.keys(bundledUiPlugins)).toEqual([...baselineUiIds]);
  });
});
