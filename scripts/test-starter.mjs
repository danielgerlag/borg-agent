import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const cwd = mkdtempSync(path.join(tmpdir(), "borg-standalone-"));
try {
  for (const file of ["package.json", "package-lock.json", "tsconfig.json", "main.ts", "plugins.ts"]) {
    copyFileSync(new URL(`../starters/headless/${file}`, import.meta.url), path.join(cwd, file));
  }
  // Keep the starter outside workspace dependency resolution during the test.
  execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd, stdio: "inherit" });
  execFileSync("npm", ["test"], { cwd, stdio: "inherit" });
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
