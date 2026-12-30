import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("package entry points", () => {
  it("loads distribution definitions without kernel services or SDK test helpers", () => {
    const result = execFileSync(process.execPath, ["-e", `
      const { defineDistribution } = require("@borg-agent/kernel/distribution");
      const sdk = require("@borg-agent/plugin-sdk");
      console.log(JSON.stringify([
        typeof defineDistribution,
        "createTestHarness" in sdk,
        Object.keys(require.cache).filter(file => /(?:^|\\/)(create-kernel|plugin-manager|testing)\\.js$/.test(file)),
        typeof require("@borg-agent/plugin-sdk/testing").createTestHarness
      ]));
    `], { cwd: import.meta.dirname, encoding: "utf8" });
    expect(JSON.parse(result)).toEqual(["function", false, [], "function"]);
  });
});
