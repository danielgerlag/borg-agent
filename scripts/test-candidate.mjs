import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const starter = path.join(root, "starters/headless");
const cwd = mkdtempSync(path.join(tmpdir(), "borg-candidate-"));
try {
  for (const file of ["package.json", "package-lock.json", "tsconfig.json"]) {
    copyFileSync(path.join(starter, file), path.join(cwd, file));
  }
  for (const file of ["main.ts", "plugins.ts"]) {
    copyFileSync(path.join(starter, "candidate", file), path.join(cwd, file));
  }
  const names = ["contracts", "plugin-sdk", "kernel"].map(name => `@borg-agent/${name}`);
  for (const name of names) {
    execFileSync("pnpm", ["--filter", name, "pack", "--pack-destination", cwd], { cwd: root });
  }
  const archives = readdirSync(cwd).filter(file => file.endsWith(".tgz"));
  execFileSync("npm", ["install", "--no-audit", "--no-fund", ...archives], { cwd, stdio: "inherit" });
  const { packages } = JSON.parse(readFileSync(path.join(cwd, "package-lock.json"), "utf8"));
  for (const name of names) {
    const key = `node_modules/${name}`;
    if (!archives.some(file => packages[key]?.resolved === `file:${file}`) ||
        Object.keys(packages).some(id => id.endsWith(`/${key}`))) {
      throw new Error(`Expected a single local tarball for ${name}`);
    }
  }
  execFileSync("npm", ["test"], { cwd, stdio: "inherit" });
  if (process.argv.includes("--minimum-runtime")) {
    const runtime = process.env.BORG_MIN_NODE;
    if (!runtime) throw new Error("Set BORG_MIN_NODE to the minimum supported Node executable");
    execFileSync(runtime, ["--version"], { stdio: "inherit" });
    execFileSync(runtime, ["dist/main.js"], { cwd, stdio: "inherit" });
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
