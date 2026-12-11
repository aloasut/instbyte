#!/usr/bin/env node
/**
 * scripts/prepare-desktop.mjs
 *
 * Stage everything the desktop app bundles; Tauri then packs it up:
 *
 *   desktop-runtime/app/                          server, client, production deps, sidecar entry
 *   src-tauri/binaries/instbyte-server-<triple>   the Node runtime that runs them
 *
 * Both are build output (git-ignored) and rebuilt from scratch, so
 * `npm run desktop:clean && npm run desktop:prepare` always yields a clean bundle.
 *
 *   node scripts/prepare-desktop.mjs            full stage
 *   node scripts/prepare-desktop.mjs --clean    remove both outputs
 *
 * tauri.conf.json runs this automatically before `tauri dev` / `tauri build`.
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME = path.join(ROOT, "desktop-runtime");
const APP = path.join(RUNTIME, "app");
const CACHE = path.join(RUNTIME, "cache");
const BINARIES = path.join(ROOT, "src-tauri", "binaries");

// Pinned so every machine bundles the exact same runtime. SHASUMS come from
// https://nodejs.org/dist/<version>/SHASUMS256.txt
const NODE_VERSION = "v22.23.5";
const NODE_TARGETS = {
  "darwin-arm64": { triple: "aarch64-apple-darwin", sha256: "d0c68c321161bb2c6483efea9a343010dea8e5e7f60d73c6a7eba140016d662f" },
  "darwin-x64": { triple: "x86_64-apple-darwin", sha256: "d68bf234a07781141dfca61ae4461c24560f70bd53223d76a41529eb02e8554e" },
};

const log = (message) => console.log(`[desktop] ${message}`);

function du(dir) {
  let total = 0;
  if (!existsSync(dir)) return total;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? du(full) : statSync(full).size;
  }
  return total;
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function stageSidecar() {
  if (!existsSync(APP)) return;
  for (const name of readdirSync(APP)) {
    if (name === "node_modules") continue; // deps are re-verified below
    rmSync(path.join(APP, name), { recursive: true, force: true });
  }

  // Only what the server needs at runtime — never tests, docs or tooling.
  cpSync(path.join(ROOT, "server"), path.join(APP, "server"), {
    recursive: true,
    filter: (src) => statSync(src).isDirectory() || src.endsWith(".js"),
  });
  cpSync(path.join(ROOT, "client"), path.join(APP, "client"), { recursive: true });
  cpSync(path.join(ROOT, "desktop", "node", "sidecar.js"), path.join(APP, "sidecar.js"));
  cpSync(path.join(ROOT, "package.json"), path.join(APP, "package.json"));
  cpSync(path.join(ROOT, "package-lock.json"), path.join(APP, "package-lock.json"));
  log(`staged server, client and sidecar entry in ${path.relative(ROOT, APP)}/app`);
}

async function stageNodeRuntime() {
  const target = NODE_TARGETS[process.platform + "-" + process.arch];
  if (!target) {
    throw new Error(`no Node runtime is pinned for ${process.platform}-${process.arch}`);
  }

  mkdirSync(CACHE, { recursive: true });
  const tarball = path.join(CACHE, `node-${NODE_VERSION}-${process.platform}-${process.arch}.tar.xz`);

  if (!existsSync(tarball)) {
    const url = `https://nodejs.org/dist/${NODE_VERSION}/${path.basename(tarball)}`;
    log(`downloading ${url}`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== target.sha256) {
      throw new Error(`SHA-256 mismatch for ${path.basename(tarball)}\n  expected ${target.sha256}\n  actual   ${actual}`);
    }
    writeFileSync(tarball, bytes);
    log(`verified SHA-256 ${actual.slice(0, 16)}…`);
  }

  // Pull just the executable out of the archive.
  const extractDir = path.join(tmpdir(), `instbyte-node-${process.pid}`);
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  execFileSync("tar", ["-xJf", tarball, "-C", extractDir, `node-${NODE_VERSION}-${process.platform}-${process.arch}/bin/node`], { stdio: "inherit" });

  const node = path.join(extractDir, `node-${NODE_VERSION}-${process.platform}-${process.arch}`, "bin", "node");
  const out = path.join(BINARIES, `instbyte-server-${target.triple}`);
  mkdirSync(BINARIES, { recursive: true });
  cpSync(node, out);
  chmodSync(out, 0o755);
  rmSync(extractDir, { recursive: true, force: true });
  log(`staged ${NODE_VERSION} as ${path.relative(ROOT, out)}`);
}

function installDependencies() {
  if (!existsSync(APP)) return;
  log("installing production dependencies");
  execFileSync("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund", "--no-progress"], { cwd: APP, stdio: "inherit" });
}

function clean() {
  rmSync(RUNTIME, { recursive: true, force: true });
  rmSync(BINARIES, { recursive: true, force: true });
  log("removed desktop-runtime/ and src-tauri/binaries/");
}

async function main() {
  const args = new Set(process.argv.slice(2));

  if (args.has("--clean")) return clean();

  if (args.has("--help") || args.has("-h")) {
    console.log("usage: node scripts/prepare-desktop.mjs [--clean]");
    return;
  }

  rmSync(APP, { recursive: true, force: true });
  mkdirSync(APP, { recursive: true });

  await stageNodeRuntime();
  stageSidecar();
  installDependencies();

  log(`app payload ${mb(du(APP))} · node runtime ${mb(du(BINARIES))}`);
}

main().catch((error) => {
  console.error(`[desktop] ${error.message}`);
  process.exit(1);
});