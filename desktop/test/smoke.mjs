/**
 * desktop/test/smoke.mjs
 *
 * The shell's own behaviour: first run, quit and reopen, a busy port, a server
 * that crashes, files it cannot read, and commands arriving faster than it can
 * keep up. None of these may take the app down or leave a server behind.
 */

import path from "node:path";
import { spawn } from "node:child_process";
import { binaryPath, ROOT } from "./harness.mjs";
import {
  check,
  childServers,
  diagnose,
  equal,
  existsSync,
  httpJson,
  launch,
  mkdirSync,
  occupy,
  portOpen,
  readFileSync,
  readSettings,
  rmrf,
  seedSettings,
  serverLog,
  sidecars,
  stillRunning,
  sleep,
  tempHome,
  test,
  writeFileSync,
  chmodSync,
} from "./harness.mjs";

const PORT = 38101; // first run
const BUSY = 38111; // deliberately taken
const NEXT = 38121; // for changing the port in the settings window

const healthy = async port => {
  try {
    const { body } = await httpJson(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_500) });
    return body.status === "ok";
  } catch {
    return false; // nobody answered, or it took too long
  }
};

/** Script errors and console errors any page reported since the last check. */
async function noPageErrors(session, since) {
  const bad = session.controller.lines.filter(
    line => line.at > since && (line.level === "error" || line.level === "window.onerror" || line.level === "unhandledrejection")
  );
  check(bad.length === 0, "page errors: " + bad.map(line => `[${line.label}] ${line.text}`).join(" | "));
  return Date.now();
}

/** The settings window, once it has drawn what the shell told it. The page
 *  asks for its state and draws it a moment after loading, so a look straight
 *  after the hello would see the empty form. */
async function settingsShown(session) {
  const page = session.page("settings");
  await page.waitHello(hello => hello.href.includes("settings.html"));
  await page.waitFor(`!document.getElementById("app").hidden || !document.getElementById("welcome").hidden`);
  return page;
}

export async function run() {
  diagnose(() => {
    console.log("      app trace:\n        " + (session?.trace() || ["(no session)"]).join("\n        "));
  });

  let home = tempHome();
  let session = await launch({ home });
  let mark = Date.now();

  await test("on first run, closing the settings window keeps the app in the menu bar", async () => {
    await session.page("settings").waitHello(hello => hello.href.includes("settings.html"));
    await session.app.cmd("close_settings");
    await sleep(1_500);
    check(session.child.exitCode === null && !session.child.signalCode, "no window left, and the app is still there");
    equal((await session.app.cmd("windows")).length, 0, "the window is gone");

    // What the Dock icon and a click on the menu-bar icon do.
    await session.app.cmd("show_main");
    await session.page("settings").waitHello(hello => hello.href.includes("settings.html"));
    const back = await session.app.cmd("windows");
    equal(back.length, 1, "and the welcome comes back");
    equal(back[0].label, "settings", "the welcome, not a main window with nothing to show");
    mark = await noPageErrors(session, mark);
  });

  await test("first run: 开始共享 → the main window is the web UI", async () => {
    const dataDir = path.join(home, "Documents", "Instbyte");
    const settings = await settingsShown(session);

    const welcome = await settings.eval(`({
      welcome: !document.getElementById("welcome").hidden,
      app: !document.getElementById("app").hidden,
      dir: document.getElementById("welcome-dir").value,
      port: document.getElementById("welcome-port").value,
    })`);
    equal(welcome.welcome, true, "the welcome form is shown");
    equal(welcome.app, false, "the settings are not shown yet");
    check(welcome.dir.endsWith("/Documents/Instbyte"), `suggested folder: ${welcome.dir}`);
    equal(welcome.port, "3000", "default port");

    // As a user would: type the port, press the button.
    await session.page("settings").eval(
      `(document.getElementById("welcome-port").value = "${PORT}", document.getElementById("welcome-start").click(), true)`
    );
    await session.page("main").waitHello(hello => hello.href === `http://localhost:${PORT}/`, 30_000);
    await session.page("main").waitFor(`!!document.getElementById("items") && typeof io === "function"`);

    const ui = await session.page("main").eval(
      `({ title: document.title, channels: !!document.getElementById("channels"), items: !!document.getElementById("items") })`
    );
    check(ui.title.includes("Instbyte"), `window title: ${ui.title}`);
    check(ui.channels && ui.items, "channels and items are rendered");

    check(await healthy(PORT), "server answers /health");
    equal(sidecars().length, 1, "exactly one server process");
    check(existsSync(path.join(dataDir, "db.sqlite")), "db.sqlite is in the chosen folder");
    check(existsSync(path.join(dataDir, "uploads")), "uploads/ is in the chosen folder");

    const saved = readSettings(home);
    equal(saved.port, PORT, "port was saved");
    equal(saved.dataDir, dataDir, "data directory was saved");

    const windows = await session.app.cmd("windows");
    equal(windows.length, 1, "the settings window closed");
    equal(windows[0].label, "main");
    equal(windows[0].url, `http://localhost:${PORT}/`);
    check(windows[0].visible, "the main window is on screen");

    // The settings window is gone after the first run. The page has the way
    // back: a button the shell answers.
    await session.page("main").waitFor(`!!document.getElementById("settingsBtn") && document.documentElement.classList.contains("in-desktop")`);
    await session.page("main").eval(`document.getElementById("settingsBtn").click()`);
    const again = await settingsShown(session);
    const back = await again.eval(`({ welcome: !document.getElementById("welcome").hidden, app: !document.getElementById("app").hidden })`);
    equal(back.welcome, false, "the button in the page brings the settings back — the settings, not the welcome");
    equal(back.app, true, "with the settings form on show");
    equal((await session.app.cmd("windows")).map(window => window.label).sort(), ["main", "settings"], "beside the main window");
    await session.app.cmd("close_settings");
    await sleep(400);
    equal((await session.app.cmd("windows")).map(window => window.label), ["main"], "and closed again: the main window on its own");
    mark = await noPageErrors(session, mark);
  });

  await test("quitting stops the server and releases the port", async () => {
    const asked = Date.now();
    const exit = await session.exit();
    equal(exit.code, 0, "exit code");
    const took = Date.now() - asked;
    check(took < 2_000, `⌘Q is not kept waiting by the page's own connection: ${took} ms`);
    await sleep(300);
    equal(sidecars().length, 0, "the server process is gone");
    check(!(await portOpen(PORT)), "the port is free again");
    check(/服务已停止/.test(serverLog(home)), "the server was asked to stop, not killed");
  });

  await test("reopening skips setup and lands on the web UI at the same port", async () => {
    await session.start();
    await session.page("main").waitHello(hello => hello.href === `http://localhost:${PORT}/`, 30_000);
    await session.page("main").waitFor(`!!document.getElementById("items")`);
    const windows = await session.app.cmd("windows");
    equal(windows.length, 1, "no settings window this time");
    check(await healthy(PORT), "server is back");
    mark = await noPageErrors(session, mark);
  });

  await test("closing the main window keeps the server running", async () => {
    await session.app.cmd("close_main");
    await sleep(600);
    const hidden = await session.app.cmd("windows");
    check(hidden.some(window => window.label === "main" && !window.visible), JSON.stringify(hidden));
    equal((await session.status()).state, "running", "server still running");
    check(await healthy(PORT), "still serving");
    check(session.child.exitCode === null, "the app did not quit");

    await session.app.cmd("show_main");
    await sleep(400);
    const shown = await session.app.cmd("windows");
    check(shown.find(window => window.label === "main").visible, "window is back");
  });

  await test("a server that crashes is restarted on the same port", async () => {
    const [server] = childServers(session.pid);
    check(server, "the app has a server of its own");
    process.kill(server.pid, "SIGKILL");
    const failed = await session.waitStatus(status => status.state === "failed", 10_000);
    check(failed.retrying === true, `gave up instead of retrying: ${JSON.stringify(failed)}`);

    const back = await session.running(25_000);
    equal(back.port, PORT, "same port after the restart");
    await session.page("main").waitHello(hello => hello.href === `http://localhost:${PORT}/`, 30_000);
    check(await healthy(PORT), "serving again");
    check(/意外退出/.test(serverLog(home)), "the crash is in the log");
    mark = await noPageErrors(session, mark);
  });

  await test("killing the app does not leave a server behind", async () => {
    const orphans = childServers(session.pid).map(proc => proc.pid);
    process.kill(session.pid, "SIGKILL");
    await session.exited;
    await sleep(3_500);
    equal(stillRunning(orphans), 0, "the server noticed and exited on its own");
    check(!(await portOpen(PORT)), "the port is free");
  });
  await session.dispose();

  /* ── a port that is already taken ──────────────────────────────────── */

  home = tempHome();
  const release = await occupy(BUSY);
  seedSettings(home, { port: BUSY });
  session = await launch({ home });
  mark = Date.now();

  await test("a busy port is skipped, and the one that worked is remembered", async () => {
    const status = await session.running();
    check(status.port !== BUSY, `still on the busy port: ${JSON.stringify(status)}`);
    await session.page("main").waitHello(hello => hello.href === `http://localhost:${status.port}/`, 30_000);
    equal(readSettings(home).port, status.port, "new port saved");
    check(await healthy(status.port), "serving on the free port");
    check(await healthy(BUSY) === false, "the other program kept its port");
    mark = await noPageErrors(session, mark);
  });

  await test("the port can be changed in the settings window", async () => {
    await session.app.cmd("open_settings");
    const settings = await settingsShown(session);

    const shown = await settings.eval(`({
      address: document.getElementById("address").value,
      port: document.getElementById("port").value,
      status: document.getElementById("status-text").textContent,
      dir: document.getElementById("data-dir").textContent,
    })`);
    check(shown.address.endsWith(":" + shown.port), `address shown: ${shown.address}`);
    check(/运行中/.test(shown.status), `status: ${shown.status}`);

    const current = Number(shown.port);
    await settings.eval(`(document.getElementById("port").value = "${NEXT}", document.getElementById("save-general").click(), true)`);
    await settings.eval(`document.getElementById("toast").textContent`);
    await sleep(300);
    const toast = await settings.eval(`document.getElementById("toast").textContent`);
    check(/重启/.test(toast), `the window says a restart is needed: ${toast}`);
    equal((await session.status()).port, current, "the old port is still in use until restart");

    await settings.eval(`(document.getElementById("restart").click(), true)`);
    const status = await session.waitStatus(value => value.state === "running" && value.port === NEXT, 30_000);
    equal(status.port, NEXT);
    await session.page("main").waitHello(hello => hello.href === `http://localhost:${NEXT}/`, 30_000);
    equal(readSettings(home).port, NEXT);
    mark = await noPageErrors(session, mark);
  });

  await test("start and stop arriving faster than they can be served", async () => {
    for (let round = 0; round < 6; round++) {
      session.controller.app("stop_server", {}, 20_000).catch(() => {});
      session.controller.app("start_server", {}, 20_000).catch(() => {});
    }
    await sleep(4_000);
    check(session.child.exitCode === null, "the app is still up");
    check(sidecars().length <= 1, `server processes: ${sidecars().length}`);
    const status = await session.status();
    check(["running", "stopped"].includes(status.state), JSON.stringify(status));

    if (status.state === "stopped") await session.controller.app("start_server");
    const running = await session.running(30_000);
    equal(running.port, NEXT, "back on the configured port");
    equal(sidecars().length, 1, "one server process");
    mark = await noPageErrors(session, mark);
  });

  await test("a second launch reaches the running app instead of starting another", async () => {
    const before = sidecars().length;
    const second = spawn(binaryPath(), [], {
      env: {
        ...process.env,
        HOME: home,
        CFFIXED_USER_HOME: home,
        INSTBYTE_DESKTOP_APP_DIR: path.join(ROOT, "desktop-runtime", "app"),
        INSTBYTE_DESKTOP_TEST_CONTROLLER: session.address,
      },
      stdio: "ignore",
    });
    const gone = await Promise.race([
      new Promise(resolve => second.on("exit", (code, signal) => resolve({ code, signal }))),
      sleep(8_000).then(() => ({ code: "still running" })),
    ]);
    if (gone.code === "still running") second.kill("SIGKILL");
    check(gone.code !== "still running", "the second instance exited");
    equal(sidecars().length, before, "no second server was started");
    check(session.child.exitCode === null, "the first instance is still the one running");
    equal((await session.status()).state, "running");
  });

  const quit = await session.exit();
  equal(quit.code, 0, "clean exit at the end");
  await release();
  await session.dispose();

  /* ── files the app cannot make sense of ────────────────────────────── */

  home = tempHome();
  const dataDir = seedSettings(home, { port: PORT });
  writeFileSync(path.join(dataDir, "instbyte.config.json"), "{oops, not json");
  session = await launch({ home });
  mark = Date.now();

  await test("a broken instbyte.config.json does not stop the server", async () => {
    const status = await session.running();
    equal(status.port, PORT);
    check(await healthy(PORT), "server started on defaults");
    await session.app.cmd("open_settings");
    const settings = await settingsShown(session);
    const state = await settings.eval(`({
      notice: !document.getElementById("config-error").hidden,
      text: document.getElementById("config-error").textContent,
      disabled: document.getElementById("save-sharing").disabled,
      raw: document.getElementById("raw").value,
    })`);
    check(state.notice, "the settings window says the file is unreadable");
    check(state.raw.includes("oops"), "the raw text is offered for repair");
    check(state.disabled, "the form cannot overwrite the broken file");
    mark = await noPageErrors(session, mark);
  });

  await test("the broken file can be repaired from the raw editor", async () => {
    const settings = session.page("settings");
    await settings.eval(`(
      document.getElementById("raw-box").open = true,
      document.getElementById("raw").value = '{"auth":{"passphrase":""},"storage":{"retention":"48h"}}',
      document.getElementById("save-advanced").click(), true)`);
    await session.waitStatus(status => status.state === "running", 30_000);
    await sleep(400);
    const saved = JSON.parse(readFileSync(path.join(dataDir, "instbyte.config.json"), "utf8"));
    equal(saved.storage.retention, "48h", "repaired file saved");
    const info = await httpJson(`http://127.0.0.1:${PORT}/info`);
    equal(info.body.retention, 48 * 3600 * 1000, "server picked the repaired setting up after restart");
    mark = await noPageErrors(session, mark);
  });

  await test("settings.json that is not JSON falls back to first run and keeps the broken file", async () => {
    await session.exit();
    const file = path.join(home, "Library/Application Support/com.instbyte.desktop/settings.json");
    writeFileSync(file, "{not json");
    await session.start();
    const settings = await settingsShown(session);
    const welcome = await settings.eval(`!document.getElementById("welcome").hidden`);
    check(welcome, "welcome form is back");
    check(existsSync(file + ".broken"), "the unreadable file is kept next to the new one");
    equal(sidecars().length, 0, "no server without a data directory");
    mark = await noPageErrors(session, mark);
  });
  await session.dispose();

  /* ── a data directory that cannot be written ───────────────────────── */

  home = tempHome();
  const locked = path.join(home, "Documents", "locked");
  mkdirSync(path.join(locked, "uploads"), { recursive: true });
  chmodSync(locked, 0o555);
  seedSettings(home, { port: PORT, dataDir: locked });
  session = await launch({ home });
  mark = Date.now();

  await test("a read-only data directory is reported, not fatal", async () => {
    const failed = await session.waitStatus(status => status.state === "failed", 30_000);
    check(/无法写入/.test(failed.message), `message: ${failed.message}`);
    check(session.child.exitCode === null, "the app is still running");
    // The window has been on the splash page since launch, prepared hidden;
    // what the failure has to change is that it is now on screen.
    await session.page("splash").waitHello(hello => hello.href === "tauri://localhost/");
    const windows = await session.app.cmd("windows");
    check(windows.find(window => window.label === "main")?.visible === true, `the main window came forward to say so: ${JSON.stringify(windows)}`);
    const splash = await session.page("splash").eval(`({
      text: document.getElementById("message").textContent,
      retry: getComputedStyle(document.getElementById("retry")).display !== "none",
      settings: getComputedStyle(document.getElementById("settings")).display !== "none",
    })`);
    check(/无法写入/.test(splash.text), `splash says why: ${splash.text}`);
    check(splash.retry && splash.settings, "offers retry and settings");
    mark = await noPageErrors(session, mark);
  });

  await test("retry works once the folder is writable", async () => {
    chmodSync(locked, 0o755);
    await session.page("splash").eval(`(document.getElementById("retry").click(), true)`);
    const running = await session.running(30_000);
    equal(running.port, PORT);
    await session.page("main").waitHello(hello => hello.href === `http://localhost:${PORT}/`, 30_000);
    mark = await noPageErrors(session, mark);
  });

  const final = await session.exit();
  equal(final.code, 0, "clean exit");
  await session.dispose();
  chmodSync(locked, 0o755);
  rmrf(home);
}
