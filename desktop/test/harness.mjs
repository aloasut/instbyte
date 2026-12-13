/**
 * desktop/test/harness.mjs
 *
 * Drives the real app — the debug build, on this machine's WebKit — and checks
 * that it holds up. Menus, dialogs and window buttons cannot be clicked from a
 * script, so the debug build has a test hook (src-tauri/src/test_hook.rs): when
 * INSTBYTE_DESKTOP_TEST_CONTROLLER is set, every page it shows runs JavaScript
 * on request and reports back, and the app itself answers a few commands.
 *
 * Each session runs the app against a throwaway HOME, so real settings, logs,
 * downloads and WebKit storage are never touched.
 */

import { spawn, execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const APP_SUPPORT = "Library/Application Support/com.instbyte.desktop";
export const LOG_DIR = "Library/Logs/com.instbyte.desktop";

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/* ── assertions ───────────────────────────────────────────────────────── */

const results = [];

const diagnosers = [];

/** Called after a failed test, to print whatever helps explain it. */
export function diagnose(fn) {
  diagnosers.push(fn);
}

export async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}  (${Date.now() - started} ms)`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`  ✗ ${name}  (${Date.now() - started} ms)\n      ${String(error.message || error).split("\n").join("\n      ")}`);
    for (const diagnose of diagnosers) {
      try {
        await diagnose();
      } catch {
        /* diagnostics are best effort */
      }
    }
  }
}

/** A round that threw, instead of failing a check of its own. */
export function roundFailed(name, error) {
  results.push({ name, ok: false, error });
  console.log(`  ✗ ${name}\n      ${String((error && (error.stack || error.message)) || error).split("\n").join("\n      ")}`);
}

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

/** Values must be the same; lists are compared by what is in them. */
export function equal(actual, expected, message) {
  const shown = value => (typeof value === "string" || Array.isArray(value) ? JSON.stringify(value) : String(value));
  const alike = actual === expected || (Array.isArray(actual) && Array.isArray(expected) && JSON.stringify(actual) === JSON.stringify(expected));
  if (!alike) {
    throw new Error(`${message || "values differ"}: expected ${shown(expected)}, got ${shown(actual)}`);
  }
}

export function summary(title) {
  const failed = results.filter(result => !result.ok);
  console.log(`\n${title}: ${results.length - failed.length} passed, ${failed.length} failed`);
  for (const failure of failed) {
    console.log(`\n  ✗ ${failure.name}\n      ${String(failure.error.stack || failure.error).split("\n").join("\n      ")}`);
  }
  return failed.length;
}

/* ── small helpers ────────────────────────────────────────────────────── */

export function binaryPath() {
  if (process.env.INSTBYTE_DESKTOP_BIN) return process.env.INSTBYTE_DESKTOP_BIN;
  const metadata = JSON.parse(
    execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], {
      cwd: path.join(ROOT, "src-tauri"),
      stdio: ["ignore", "pipe", "ignore"],
    })
  );
  return path.join(metadata.target_directory, "debug", "instbyte-desktop");
}

/** Stop whatever a failed round left of the debug build. Only processes run
 *  from that binary are touched: an Instbyte somebody really uses — from a
 *  bundle, with data in it — is never this test's to stop. Its servers notice
 *  on their own and leave. */
export function killLeftovers() {
  let debug;
  try {
    debug = binaryPath();
  } catch {
    return 0;
  }
  let stopped = 0;
  for (const proc of processes()) {
    if (proc.command !== debug) continue;
    try {
      process.kill(proc.pid, "SIGKILL");
      stopped += 1;
    } catch {
      /* gone in the meantime */
    }
  }
  return stopped;
}

export async function httpJson(url, options) {
  // A server that accepts and never answers — a port held by something else,
  // a connection cut by a proxy — must cost a round seconds, not the run.
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000), ...options });
  const text = await response.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON — return the text */
  }
  return { status: response.status, body, headers: response.headers };
}

/** Upload a file the way the web UI does. */
export async function upload(port, name, bytes, fields = {}) {
  const form = new FormData();
  form.append("file", new Blob([bytes]), name);
  form.append("channel", fields.channel || "general");
  form.append("uploader", fields.uploader || "test");
  return httpJson(`http://127.0.0.1:${port}/upload`, { method: "POST", body: form });
}

/** Whether anything listens on this port. Asked of the system, not of a
 *  connection: on some machines (VPNs, proxies) a connect to a closed port
 *  succeeds and then drops, which reads as "open". */
export async function portOpen(port) {
  try {
    const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], {
      stdio: ["ignore", "pipe", "ignore"],
    }).toString();
    return out.trim().length > 0;
  } catch {
    return false; // lsof exits with 1 when nothing matches
  }
}

export function occupy(port) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(port, "0.0.0.0", () => resolve(() => new Promise(done => server.close(done))));
  });
}

// Every throwaway HOME this process made, so that a clean run leaves none behind.
const homes = [];

export function tempHome() {
  const home = mkdtempSync(path.join(tmpdir(), "instbyte-home-"));
  homes.push(home);
  for (const dir of ["Documents", "Downloads", "Library/Application Support", "Library/Logs"]) {
    mkdirSync(path.join(home, dir), { recursive: true });
  }
  return home;
}

/** The throwaway HOMEs of this run, oldest first. */
export function tempHomes() {
  return [...homes];
}

/** Remove the throwaway HOMEs of this run — once no server is left to write
 *  into them. A folder a round made read-only is unlocked on the way through.
 *  Returns the paths that could not be removed. */
export async function removeTempHomes() {
  for (let waited = 0; sidecars().length && waited < 8_000; waited += 250) await sleep(250);
  const left = [];
  const unlock = dir => {
    try {
      chmodSync(dir, 0o700);
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.isSymbolicLink()) unlock(path.join(dir, entry.name));
      }
    } catch {
      /* gone already */
    }
  };
  for (const home of homes.splice(0)) {
    unlock(home);
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      left.push(home);
    }
  }
  return left;
}

export function settingsPath(home) {
  return path.join(home, APP_SUPPORT, "settings.json");
}

export function readSettings(home) {
  const file = settingsPath(home);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

/** Pre-seed settings so the app skips the welcome flow. */
export function seedSettings(home, fields = {}) {
  mkdirSync(path.dirname(settingsPath(home)), { recursive: true });
  const dataDir = fields.dataDir || path.join(home, "Documents", "Instbyte");
  mkdirSync(path.join(dataDir, "uploads"), { recursive: true });
  writeFileSync(
    settingsPath(home),
    JSON.stringify({
      dataDir,
      port: 3000,
      openOnLogin: false,
      keepRunningAfterClose: true,
      openBrowserOnStart: false,
      revealDownloads: true,
      ...fields,
      dataDir,
    })
  );
  return dataDir;
}

export function tree(dir, prefix = "") {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory()
      ? tree(path.join(dir, entry.name), `${prefix}${entry.name}/`)
      : [`${prefix}${entry.name}`]
  ).sort();
}

export function fileSizes(dir, prefix = "") {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory()
      ? fileSizes(full, `${prefix}${entry.name}/`)
      : [[`${prefix}${entry.name}`, statSync(full).size]];
  });
}

export function* walkFiles(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkFiles(full);
    else yield full;
  }
}

/* ── processes ────────────────────────────────────────────────────────── */

export function processes() {
  const out = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,command="], { maxBuffer: 64 << 20 }).toString();
  return out
    .split("\n")
    .map(line => line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, ppid, rss, command]) => ({ pid: Number(pid), ppid: Number(ppid), rss: Number(rss), command }));
}

export function sidecars() {
  return processes().filter(proc => /instbyte-server/.test(proc.command) && /sidecar\.js/.test(proc.command));
}

/** The servers an app of these tests started: the server processes that are
 *  its children. By owner, never by name alone — an Instbyte somebody really
 *  uses has a server too, and it is not a test's to touch. */
export function childServers(appPid) {
  return sidecars().filter(proc => proc.ppid === appPid);
}

/** How many of these processes, known by pid, are still around. */
export function stillRunning(pids) {
  return processes().filter(proc => pids.includes(proc.pid)).length;
}

/** An Instbyte somebody may really be using: the app, run from anywhere but
 *  the debug binary these rounds launch. Empty when there is none. */
export function instbyteInUse() {
  let debug;
  try {
    debug = binaryPath();
  } catch {
    debug = null; // no debug build to tell apart: every app running is somebody's
  }
  return processes()
    .map(proc => ({ ...proc, program: proc.command.trim().split(/\s+/)[0] }))
    .filter(proc => /instbyte-desktop$/.test(proc.program) && proc.program !== debug);
}

// When each process started, as `ps` prints it: "Tue Nov 24 21:51:57 2026".
function processesWithStart() {
  const out = execFileSync("ps", ["-axo", "pid=,rss=,lstart=,command="], { maxBuffer: 64 << 20 }).toString();
  return out
    .split("\n")
    .map(line => line.match(/^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+[\d:]+\s+\d{4})\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, rss, when, command]) => ({ pid: Number(pid), rss: Number(rss), started: Date.parse(when), command }));
}

/** Memory of the app, its server and the WebKit processes working for it, in bytes of RSS.
 *  WebKit's helper processes are launched by launchd rather than by the app, and
 *  asking launchd who they belong to (`launchctl procinfo`) needs root. They are
 *  told apart by when they started: WebKit processes started with the app or
 *  after it are the app's. */
export function footprint(appPid) {
  const all = processesWithStart();
  const mb = bytes => Math.round(bytes / 1024);
  const pick = predicate => mb(all.filter(predicate).reduce((sum, proc) => sum + proc.rss, 0));
  const appStart = (all.find(proc => proc.pid === appPid) || {}).started ?? Infinity;
  return {
    app: mb((all.find(proc => proc.pid === appPid) || {}).rss || 0),
    sidecar: pick(proc => /instbyte-server/.test(proc.command) && /sidecar\.js/.test(proc.command)),
    webkit: pick(proc => /com\.apple\.WebKit\./.test(proc.command) && proc.started + 1000 >= appStart),
  };
}
/** When this file was loaded — that is, when the run began. A report older
 *  than that belongs to an earlier run, and says nothing about this one. */
const RUN_BEGAN = Date.now();

/** Crash reports written since the run began — or since `when` — that name the
 *  app or its sidecar. */
export function crashReports(when = RUN_BEGAN) {
  const dir = path.join(process.env.HOME, "Library/Logs/DiagnosticReports");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map(name => ({ name, mtime: statSync(path.join(dir, name)).mtimeMs }))
    .filter(file => file.mtime > when && /instbyte|WebKit/i.test(file.name))
    .map(file => file.name);
}

/** Ask a running GUI app to quit the way the Dock, the Finder and Activity
 *  Monitor do: from outside the process, through LaunchServices. `osascript`
 *  would need the Automation permission for that; this needs none. The little
 *  tool it runs is built from `quittool.m` beside this file, the first time it
 *  is needed, and kept as `.quittool`. */
export async function quitFromOutside(pid) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const binary = path.join(here, ".quittool");
  const run = (command, args) =>
    new Promise((resolve, reject) =>
      execFile(command, args, { cwd: here }, (error, stdout, stderr) =>
        error ? reject(new Error(`${command} ${args[0]}: ${String(stderr || error.message).trim()}`)) : resolve(String(stdout) + String(stderr)),
      ),
    );
  if (!existsSync(binary)) await run("cc", ["-framework", "AppKit", "-fobjc-arc", "-o", binary, path.join(here, "quittool.m")]);
  await run(binary, [String(pid)]);
}
/* ── controller ───────────────────────────────────────────────────────── */

class Controller {
  constructor() {
    this.pages = new Map(); // label → { href, helloAt, beats, worstGap, queue, poller }
    this.steps = new Map(); // id → { resolve, reject, label, timer }
    this.lines = []; // console output from every page
    this.appQueue = [];
    this.appPoller = null;
    this.appSteps = new Map();
    this.nextId = 1;
    this.closing = false;
    this.server = createServer((request, response) => {
      Promise.resolve()
        .then(() => this.handle(request, response))
        .catch(() => response.destroy());
    });
  }

  /** The app was started again: every page there was is gone with the old process. */
  forgetPages() {
    for (const label of [...this.pages.keys()]) this.letGo(label, "the app was started again");
  }

  /** A window was destroyed at `at`. The page it showed is gone, so the next
   *  load under its label is a new page — and a step still waiting for the old
   *  one would otherwise be answered, or failed, by the new one. A page that
   *  said hello after `at` is already the new one and stays. */
  windowGone({ label, at = 0 }) {
    const page = this.pages.get(label);
    if (!page || page.helloAt > at) return;
    this.letGo(label, `the "${label}" window was closed`);
  }

  letGo(label, why) {
    const page = this.pages.get(label);
    if (page) {
      const poller = page.poller;
      page.poller = null;
      poller?.response.writeHead(204).end();
    }
    for (const [id, step] of this.steps) {
      if (step.label !== label) continue;
      clearTimeout(step.timer);
      this.steps.delete(id);
      step.reject(new Error(`${why} before the page answered`));
    }
    this.pages.delete(label);
  }

  /** JSON with an explicit length: the app's test client does not decode chunks. */
  send(response, value) {
    const text = JSON.stringify(value);
    response.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
    response.end(text);
  }

  listen() {
    return new Promise(resolve =>
      this.server.listen(0, "127.0.0.1", () =>
        resolve(`http://127.0.0.1:${this.server.address().port}`)
      )
    );
  }

  async close() {
    this.closing = true;
    // 204 to pages and 410 to the app: both mean "the run is over".
    for (const page of this.pages.values()) {
      const poller = page.poller;
      page.poller = null;
      poller?.response.writeHead(204).end();
    }
    const appPoller = this.appPoller;
    this.appPoller = null;
    appPoller?.response.writeHead(410).end();
    for (const step of this.steps.values()) {
      clearTimeout(step.timer);
      step.reject(new Error("controller closed"));
    }
    this.steps.clear();
    await new Promise(resolve => this.server.close(resolve));
  }

  handle(request, response) {
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.setHeader("Access-Control-Allow-Headers", "*");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    const url = new URL(request.url, "http://localhost");

    if (request.method === "OPTIONS") {
      response.writeHead(204).end();
      return Promise.resolve();
    }

    if (request.method === "GET") {
      if (url.pathname === "/next") return this.next(url.searchParams.get("label"), response);
      if (url.pathname === "/app-next") return this.appNext(response);
      response.writeHead(404).end();
      return Promise.resolve();
    }

    return new Promise(resolve => {
      let raw = "";
      request.setEncoding("utf8");
      request.on("data", chunk => (raw += chunk));
      request.on("end", () => {
        let body = {};
        try {
          body = JSON.parse(raw || "{}");
        } catch {
          /* ignore malformed */
        }
        response.writeHead(204).end();
        switch (url.pathname) {
          case "/hello": return resolve(this.hello(body));
          case "/window": return resolve(this.windowGone(body));
          case "/result": return resolve(this.result(body));
          case "/beat": {
            this.pages.get(body.label)?.beats.push(Date.now());
            return resolve();
          }
          case "/console":
            this.lines.push({ at: Date.now(), ...body });
            return resolve();
          case "/app-result": return resolve(this.appResult(body));
          default:
            return resolve();
        }
      });
    });
  }

  hello({ label, ...info }) {
    // A fresh load for a label replaces whatever page was there before.
    const previous = this.pages.get(label);
    const stale = previous?.poller;
    if (previous) previous.poller = null;
    stale?.response.writeHead(204).end();
    for (const [id, step] of this.steps) {
      if (step.label === label) {
        clearTimeout(step.timer);
        this.steps.delete(id);
        step.reject(new Error(`the "${label}" page navigated away before answering`));
      }
    }
    this.pages.set(label, { ...info, helloAt: Date.now(), beats: [], worstGap: 0, queue: [], poller: null });
  }

  result({ id, result, error, worstGap }) {
    const step = this.steps.get(id);
    if (!step) return;
    this.steps.delete(id);
    clearTimeout(step.timer);
    const page = this.pages.get(step.label);
    if (page) page.worstGap = Math.max(page.worstGap, worstGap || 0);
    if (error) step.reject(new Error(error));
    else step.resolve(result);
  }

  async next(label, response) {
    const page = this.pages.get(label);
    if (this.closing) return response.writeHead(204).end();
    if (!page) return response.writeHead(404).end();
    if (page.queue.length) return this.send(response, page.queue.shift());
    // Long-poll: an empty answer just means "nothing yet"; the page asks again.
    const poller = { response };
    page.poller = poller;
    setTimeout(() => {
      if (page.poller === poller) {
        page.poller = null;
        response.writeHead(204).end();
      }
    }, 30_000);
  }

  eval(label, code, timeout = 20_000) {
    const page = this.pages.get(label);
    if (!page) return Promise.reject(new Error(`no "${label}" page has loaded yet`));
    const step = { id: this.nextId++, code };
    return new Promise((resolve, reject) => {
      this.steps.set(step.id, {
        resolve,
        reject,
        label,
        timer: setTimeout(() => {
          this.steps.delete(step.id);
          reject(new Error(`no answer from "${label}" within ${timeout} ms: ${code.slice(0, 90)}`));
        }, timeout),
      });
      page.queue.push(step);
      if (page.poller) {
        const poller = page.poller;
        page.poller = null;
        this.send(poller.response, page.queue.shift());
      }
    });
  }

  async appNext(response) {
    // 410 tells the app the run is over; 204 only means "no command yet".
    if (this.closing) {
      response.writeHead(410).end();
      return;
    }
    if (this.appQueue.length) return this.send(response, this.appQueue.shift());
    const poller = { response };
    this.appPoller = poller;
    setTimeout(() => {
      if (this.appPoller === poller) {
        this.appPoller = null;
        response.writeHead(204).end();
      }
    }, 30_000);
  }

  app(cmd, args = {}, timeout = 15_000) {
    const step = { id: this.nextId++, cmd, args };
    return new Promise((resolve, reject) => {
      this.appSteps.set(step.id, {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.appSteps.delete(step.id);
          reject(new Error(`the app did not answer "${cmd}" within ${timeout} ms`));
        }, timeout),
      });
      this.appQueue.push(step);
      if (this.appPoller) {
        const poller = this.appPoller;
        this.appPoller = null;
        this.send(poller.response, this.appQueue.shift());
      }
    });
  }

  appResult({ id, result, error }) {
    const step = this.appSteps.get(id);
    if (!step) return;
    this.appSteps.delete(id);
    clearTimeout(step.timer);
    if (error) step.reject(new Error(error));
    else step.resolve(result);
  }
}

/* ── one run of the app ───────────────────────────────────────────────── */

class Page {
  constructor(controller, label) {
    this.controller = controller;
    this.label = label;
  }

  /** Resolves once a page with this label has loaded and `accept` likes it.
   *  On first run the page then asks for a name before it shows anything.
   *  Unless `signIn` is false, the question is answered here — a round drives
   *  the page as someone who has been here before sees it.
   *
   *  `after` is a hello the page gave earlier (see `reload`): then only a
   *  newer one will do. The page that gave it is on its way out, and a step
   *  sent to it is cut off by the load, and lost. */
  async waitHello(accept = () => true, timeout = 30_000, { signIn = true, after } = {}) {
    const deadline = Date.now() + timeout;
    const seen = after === undefined ? this.controller.pages.get(this.label)?.helloAt || 0 : after;
    while (Date.now() < deadline) {
      const page = this.controller.pages.get(this.label);
      if (page && page.helloAt >= seen && (after === undefined || page.helloAt > after) && accept(page)) {
        if (signIn) await this.signIn();
        return page;
      }
      await sleep(100);
    }
    throw new Error(`no "${this.label}" page showed up within ${timeout} ms`);
  }

  /** The page loads again, and its new self is what is waited for. Nothing is
   *  asked of the page in between: the answer would come from the page on its
   *  way out, or from nowhere — the load cuts the asking off. */
  async reload(accept = () => true, timeout = 30_000, { signIn = false } = {}) {
    const after = this.controller.pages.get(this.label)?.helloAt || 0;
    await this.eval("setTimeout(() => location.reload(), 50); true");
    return this.waitHello(accept, timeout, { signIn, after });
  }

  /** Answer the first-run question for a name, if the page is asking. */
  async signIn(name = "Tester") {
    const asked = '!!document.querySelector(".modal-input") || !document.getElementById("who") || document.getElementById("who").innerText.trim() !== ""';
    try {
      await this.waitFor(asked, 6_000, 100);
    } catch {
      return false; // nothing asked, nothing shown yet
    }
    return this.eval(`(() => {
      const field = document.querySelector(".modal-input");
      const title = document.querySelector(".modal-title");
      if (!field || !title || title.textContent !== "Your name?") return false;
      field.value = ${JSON.stringify(name)};
      document.querySelector(".modal-ok").click();
      return true;
    })()`, 5_000);
  }

  eval(code, timeout) {
    return this.controller.eval(this.label, code, timeout);
  }

  /** Poll the page until the expression is truthy. */
  async waitFor(code, timeout = 15_000, interval = 200) {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await this.eval(code, 5_000);
        if (last) return last;
      } catch (error) {
        last = error.message;
      }
      await sleep(interval);
    }
    throw new Error(`"${this.label}" never satisfied: ${code.slice(0, 90)} (last: ${JSON.stringify(last)})`);
  }

  /** `visible`, or why WebKit counts the page as not on screen. A window that
   *  is covered, or a display that is asleep, makes a hidden page, and a hidden
   *  page has its timers starved: a timing taken in one measures the desktop,
   *  not the app. */
  visible() {
    return this.eval(`document.visibilityState`, 5_000).catch(() => "gone");
  }

  async waitVisible(timeout = 20_000) {
    const deadline = Date.now() + timeout;
    let state;
    while (Date.now() < deadline) {
      state = await this.visible();
      if (state === "visible") return;
      await sleep(200);
    }
    throw new Error(`the "${this.label}" page stayed ${state} for ${timeout} ms — its window is covered, or the display is asleep`);
  }

  /** False when the page stopped sending heartbeats — frozen or gone. */
  alive(quietMs = 3_500) {
    const page = this.controller.pages.get(this.label);
    if (!page) return false;
    return Date.now() - Math.max(...page.beats, page.helloAt) < quietMs;
  }

  /** Longest stretch the page's main thread was blocked, in ms. */
  worstGap() {
    return this.controller.pages.get(this.label)?.worstGap || 0;
  }
}

export class Session {
  /**
   * @param home  the throwaway HOME to run in
   * @param port  a port nobody is using, for the controller
   */
  constructor(home) {
    this.home = home;
    this.controller = new Controller();
    this.pages = new Map();
    this.output = "";
    this.app = null;
    this.launches = 0;
  }

  page(label) {
    if (!this.pages.has(label)) this.pages.set(label, new Page(this.controller, label));
    return this.pages.get(label);
  }

  async start(extraEnv = {}) {
    this.address ??= await this.controller.listen();
    this.controller.forgetPages();
    this.output = "";
    this.launches += 1;
    const child = spawn(binaryPath(), [], {
      env: {
        ...process.env,
        HOME: this.home,
        CFFIXED_USER_HOME: this.home,
        INSTBYTE_DESKTOP_APP_DIR: path.join(ROOT, "desktop-runtime", "app"),
        INSTBYTE_DESKTOP_TEST_CONTROLLER: this.address,
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout.on("data", chunk => (this.output += chunk));
    child.stderr.on("data", chunk => (this.output += chunk));
    this.exited = new Promise(resolve => child.on("exit", (code, signal) => resolve({ code, signal })));
    this.app = {
      cmd: (name, args, timeout) => this.controller.app(name, args, timeout),
      pid: child.pid,
    };
    return child;
  }

  get pid() {
    return this.child?.pid;
  }

  async status(timeout = 20_000) {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      try {
        return await this.controller.app("status", {}, 3_000);
      } catch (error) {
        last = error;
      }
      await sleep(150);
    }
    throw last;
  }

  async waitStatus(wanted, timeout = 30_000) {
    const deadline = Date.now() + timeout;
    let status;
    while (Date.now() < deadline) {
      status = await this.status();
      if (wanted(status)) return status;
      await sleep(200);
    }
    throw new Error(`status never matched: ${JSON.stringify(status)}`);
  }

  running(timeout = 30_000) {
    return this.waitStatus(status => status.state === "running", timeout);
  }

  /** Quit through the app itself — the ⌘Q path, server stopped on the way out. */
  async exit() {
    if (!this.child || this.child.exitCode !== null || this.child.signalCode) return { code: this.child?.exitCode };
    const exited = this.exited;
    try {
      await this.controller.app("exit", {}, 5_000);
    } catch {
      /* it may exit before answering */
    }
    return Promise.race([exited, sleep(8_000).then(() => ({ code: "still running" }))]);
  }

  async kill() {
    // Its servers, known by pid before it goes: once it has, they are no
    // longer its children. Another Instbyte's server is never among them.
    const alive = this.child && this.child.exitCode === null && !this.child.signalCode;
    const orphans = alive ? childServers(this.child.pid).map(proc => proc.pid) : [];
    if (alive) {
      this.child.kill("SIGKILL");
      await Promise.race([this.exited, sleep(5_000)]);
    }
    for (const proc of sidecars()) {
      if (!orphans.includes(proc.pid)) continue;
      try {
        process.kill(proc.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }

  async dispose() {
    await this.kill();
    await this.controller.close();
  }

  /** Lines the app itself printed, i.e. its own trace of what happened. */
  trace() {
    return this.output.split("\n").filter(line => line.trim() && !/IMKCFRunLoop/.test(line));
  }
}

/** Launch the app on a fresh HOME and hand back the session. */
export async function launch({ home = tempHome(), seed, env = {} } = {}) {
  const session = new Session(home);
  if (seed) seedSettings(home, seed);
  await session.start(env);
  return session;
}

export function settings(home) {
  return readSettings(home);
}

export function serverLog(home) {
  const file = path.join(home, LOG_DIR, "server.log");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

export function rmrf(target) {
  rmSync(target, { recursive: true, force: true });
}

export { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, statSync, readdirSync, rmSync };