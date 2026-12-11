import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  access,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TLA_VERSION = "v1.8.0";
const TLA_JAR_URL = `https://github.com/tlaplus/tlaplus/releases/download/${TLA_VERSION}/tla2tools.jar`;
const TLA_JAR_SHA256 =
  "28db9aefb82351b746c3d87cfab58a9c82ae704ebcc9ee7544b79e68462d6f1b";
const DEFAULT_CONTAINER_IMAGE =
  "docker.io/library/eclipse-temurin:21-jre-alpine";

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const tlaDirectory = path.join(projectRoot, "packages", "kernel", "tla");
const cacheDirectory = path.join(projectRoot, ".cache", "tla");

async function exists(filepath) {
  try {
    await access(filepath);
    return true;
  } catch {
    return false;
  }
}

async function sha256(filepath) {
  const bytes = await readFile(filepath);
  return createHash("sha256").update(bytes).digest("hex");
}

async function ensureTlaJar() {
  if (process.env.TLA2TOOLS_JAR) {
    const explicitPath = path.resolve(process.env.TLA2TOOLS_JAR);
    if (!(await exists(explicitPath))) {
      throw new Error(`TLA2TOOLS_JAR does not exist: ${explicitPath}`);
    }
    return explicitPath;
  }

  await mkdir(cacheDirectory, { recursive: true });
  const jarPath = path.join(cacheDirectory, `tla2tools-${TLA_VERSION}.jar`);
  if (await exists(jarPath)) {
    const actual = await sha256(jarPath);
    if (actual === TLA_JAR_SHA256) {
      return jarPath;
    }
    await rm(jarPath, { force: true });
  }

  console.log(`Downloading tla2tools.jar (${TLA_VERSION})...`);
  const response = await fetch(TLA_JAR_URL, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(
      `Failed to download tla2tools.jar: HTTP ${response.status}`,
    );
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(buffer).digest("hex");
  if (actual !== TLA_JAR_SHA256) {
    throw new Error(
      `tla2tools.jar SHA-256 mismatch: expected ${TLA_JAR_SHA256}, got ${actual}`,
    );
  }
  await writeFile(jarPath, buffer);
  return jarPath;
}

function commandAvailable(command, args = ["-version"]) {
  const probe = spawnSync(command, args, { stdio: "ignore" });
  return probe.error === undefined && probe.status === 0;
}

function detectRuntime() {
  if (commandAvailable("java", ["-version"])) {
    return { kind: "java" };
  }
  if (commandAvailable("docker", ["version"])) {
    return { kind: "container", bin: "docker" };
  }
  if (commandAvailable("podman", ["version"])) {
    return { kind: "container", bin: "podman" };
  }
  throw new Error(
    "Neither `java` nor `docker`/`podman` is available to run TLC. Install a JDK 17+ or start Docker/Podman.",
  );
}

async function discoverSpecs() {
  const entries = await readdir(tlaDirectory, { withFileTypes: true });
  const specs = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".cfg")) {
      continue;
    }
    const base = entry.name.slice(0, -".cfg".length);
    const tlaFile = `${base}.tla`;
    if (!(await exists(path.join(tlaDirectory, tlaFile)))) {
      throw new Error(`Missing matching .tla module for ${entry.name}`);
    }
    specs.push({ name: base, cfgFile: entry.name, tlaFile });
  }
  return specs.sort((left, right) => left.name.localeCompare(right.name));
}

function runTlc(runtime, jarPath, spec) {
  const tlcArgs = [
    "-XX:+UseParallelGC",
    "-cp",
    runtime.kind === "java" ? jarPath : `/tla/${path.basename(jarPath)}`,
    "tlc2.TLC",
    "-deadlock",
    "-workers",
    "auto",
    "-cleanup",
    "-metadir",
    runtime.kind === "java"
      ? path.join(cacheDirectory, "states", spec.name)
      : `/tmp/tlc-states-${spec.name}`,
    "-config",
    spec.cfgFile,
    spec.tlaFile,
  ];

  if (runtime.kind === "java") {
    return spawnSync("java", tlcArgs, {
      cwd: tlaDirectory,
      stdio: "inherit",
    });
  }

  const image = process.env.TLA_JAVA_IMAGE || DEFAULT_CONTAINER_IMAGE;
  return spawnSync(
    runtime.bin,
    [
      "run",
      "--rm",
      "-v",
      `${path.dirname(jarPath)}:/tla:ro`,
      "-v",
      `${tlaDirectory}:/work:ro`,
      "-w",
      "/work",
      image,
      "java",
      ...tlcArgs,
    ],
    { stdio: "inherit" },
  );
}

const specs = await discoverSpecs();
if (specs.length === 0) {
  throw new Error(`No TLA+ specs found in ${tlaDirectory}`);
}

const runtime = detectRuntime();
const jarPath = await ensureTlaJar();

for (const spec of specs) {
  console.log(`\n=== Verifying ${spec.name} (${runtime.kind}) ===`);
  const result = runTlc(runtime, jarPath, spec);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

console.log(`\nVerified ${specs.length} TLA+ specification(s) with zero errors.`);
