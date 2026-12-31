import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function pluginPackages(ownerPath, owner = readJson(ownerPath)) {
  const resolve = createRequire(ownerPath).resolve;
  const plugins = [];
  for (const name of Object.keys(owner.dependencies ?? {})) {
    if (owner.borg?.hostOnly?.includes(name)) continue;
    if (!name.startsWith("@borg/plugin-") && !name.startsWith("@borg/example-")) continue;

    const manifestPath = resolve(`${name}/borg.plugin.json`);
    const packagePath = path.join(path.dirname(manifestPath), "package.json");
    const packageJson = readJson(packagePath);
    const { borg } = packageJson;
    if (
      packageJson.name !== name ||
      typeof borg?.id !== "string" ||
      borg.manifest !== "borg.plugin.json" ||
      typeof borg.main !== "string" ||
      (borg.ui !== undefined && typeof borg.ui !== "string")
    ) {
      throw new Error(`Invalid Borg plugin metadata in ${packagePath}`);
    }

    const manifest = readJson(manifestPath);
    const main = `${name}${borg.main}`;
    const ui = borg.ui === undefined ? undefined : `${name}${borg.ui}`;
    if (manifest.id !== borg.id || manifest.main !== main || manifest.ui !== ui) {
      throw new Error(`Borg metadata and static manifest disagree in ${packagePath}`);
    }
    resolve(main);
    if (ui) resolve(ui);
    plugins.push({ id: borg.id, name, manifest, main, ui, packageJson, manifestPath });
  }
  return plugins;
}

function addPlugin(registry, plugin) {
  const existing = registry.get(plugin.id);
  if (existing && existing.manifestPath !== plugin.manifestPath) {
    throw new Error(`Plugin packages share an id: ${plugin.id} (${existing.name}, ${plugin.name})`);
  }
  registry.set(plugin.id, plugin);
}

/** Resolve each distribution independently before taking the union. A hoisted
 * package or another distribution's dependency cannot satisfy a missing entry. */
export function distributionPlugins(desktopPackagePath) {
  const desktop = readJson(desktopPackagePath);
  const fromDesktop = createRequire(desktopPackagePath);
  const selected = new Map();
  for (const name of Object.keys(desktop.dependencies ?? {})) {
    if (!name.startsWith("@borg/distribution-")) continue;

    let loaded;
    try {
      loaded = fromDesktop(name);
    } catch (error) {
      throw new Error(
        `Could not load ${name}. Build the distribution package before generating bundled plugins.`,
        { cause: error },
      );
    }
    const distributions = Object.values(loaded).filter(
      (value) => typeof value?.id === "string" && Array.isArray(value.plugins),
    );
    if (!distributions.length) throw new Error(`${name} did not export a distribution`);

    const ownerPath = fromDesktop.resolve(`${name}/package.json`);
    const owner = readJson(ownerPath);
    const available = new Map();
    for (const plugin of pluginPackages(ownerPath, owner)) addPlugin(available, plugin);
    // defineHarness adds platform IDs whose packages belong to @borg/harness.
    if (owner.dependencies?.["@borg/harness"]) {
      const harnessPath = createRequire(ownerPath).resolve("@borg/harness/package.json");
      for (const plugin of pluginPackages(harnessPath)) addPlugin(available, plugin);
    }
    for (const distribution of distributions) {
      for (const entry of distribution.plugins) {
        const id = typeof entry === "string" ? entry : entry.id;
        const plugin = available.get(id);
        if (!plugin) throw new Error(`${name} declares ${id} without a plugin dependency`);
        // Both generated loaders import by bare name from the app.
        if (fromDesktop.resolve(`${plugin.name}/borg.plugin.json`) !== plugin.manifestPath) {
          throw new Error(`Desktop and ${name} resolve different copies of ${plugin.name}`);
        }
        addPlugin(selected, plugin);
      }
    }
  }
  if (!selected.size) throw new Error("No plugins declared by desktop distributions");
  return [...selected.values()].sort((left, right) => left.id.localeCompare(right.id));
}
