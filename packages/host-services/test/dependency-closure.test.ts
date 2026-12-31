import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

interface Manifest {
  name: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  borg?: { hostOnly?: string[] };
  exports?: Record<string, unknown>;
}

// Installed hoists can hide missing dependencies. Follow the production
// declarations in each workspace, including transitive imports through hosts.
const root = path.resolve(import.meta.dirname, "../../..");
const manifests = new Map<string, Manifest>();
const distributions: Manifest[] = [];
for (const group of ["apps", "distributions", "packages", "plugins", "examples"]) {
  for (const directory of readdirSync(path.join(root, group))) {
    const file = path.join(root, group, directory, "package.json");
    if (!existsSync(file)) continue;
    const manifest = JSON.parse(readFileSync(file, "utf8")) as Manifest;
    manifests.set(manifest.name, manifest);
    if (group === "distributions") distributions.push(manifest);
  }
}

function closure(name: string): Set<string> {
  const visited = new Set<string>();
  function visit(current: string) {
    if (visited.has(current)) return;
    visited.add(current);
    const manifest = manifests.get(current);
    if (!manifest) return;
    for (const child of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      visit(child);
    }
  }
  visit(name);
  return visited;
}

describe("production host dependencies", () => {
  it("keeps reusable host primitives independent of every plugin", () => {
    const names = closure("@borg/host-services");
    expect([...names].filter((name) => name.startsWith("@borg/plugin-"))).toEqual([]);
  });

  it.each(distributions)("$name owns its plugin closure", (distribution) => {
    const names = closure(distribution.name);
    const owners = [distribution];
    if (distribution.dependencies?.["@borg/harness"]) owners.push(manifests.get("@borg/harness")!);
    for (const owner of owners) {
      for (const service of owner.borg?.hostOnly ?? []) {
        expect(owner.dependencies, owner.name).toHaveProperty([service]);
        expect(manifests.get(service)?.exports, service).toHaveProperty(["./service"]);
      }
    }
    for (const name of names) {
      if (!name.startsWith("@borg/plugin-")) continue;
      expect(owners.some((owner) => owner.dependencies?.[name]), name).toBe(true);
    }
    const desktop = distribution.name === "@borg/distribution-desktop";
    for (const name of ["@borg/plugin-a2a", "@borg/plugin-graphs", "cytoscape"]) {
      expect(names.has(name), name).toBe(desktop);
    }
    if (distribution.name === "@borg/distribution-borg-code") {
      expect(names.has("@borg/plugin-channels")).toBe(false);
    }
    if (distribution.name === "@borg/distribution-borg-inbox") {
      expect(names.has("@borg/plugin-sandbox")).toBe(false);
      expect(names.has("@borg/plugin-usage")).toBe(false);
    }
  });
});
