/**
 * desktop/test/lifecycle.mjs
 *
 * How the system itself talks to the app: the click on the Dock icon, the
 * Quit in the Dock's menu, ⌘Q — and an app that has outlived the process that
 * launched it. These arrive from inside AppKit, where nothing catches a Rust
 * panic: the process would abort with the server still running. One of them
 * was a real crash — an app that had outlived its launcher, then the Dock icon
 * clicked.
 */

import {
  check,
  crashReports,
  diagnose,
  equal,
  launch,
  portOpen,
  quitFromOutside,
  seedSettings,
  sidecars,
  sleep,
  tempHome,
  test,
} from "./harness.mjs";

const PORT = 38141;

const alive = session => session.child.exitCode === null && !session.child.signalCode;

/** A running app, in the state named. */
async function started(state) {
  const home = tempHome();
  const withData = state !== "first run" && state !== "no window";
  if (withData) seedSettings(home, { port: PORT });
  const session = await launch({ home });
  if (withData) {
    await session.running();
    await session.page("main").waitHello(hello => hello.href === `http://localhost:${PORT}/`, 30_000);
    await sleep(1_200);
    if (state === "window closed") {
      await session.app.cmd("close_main");
      await sleep(700);
    }
    if (state === "settings open") {
      await session.app.cmd("open_settings");
      await session.page("settings").waitHello(hello => hello.href.includes("settings.html"));
      await sleep(700);
    }
  } else {
    await session.page("settings").waitHello(hello => hello.href.includes("settings.html"));
    await sleep(800);
    if (state === "no window") {
      await session.app.cmd("close_settings");
      await sleep(1_000);
    }
  }
  return session;
}

/** What is left behind once the app has gone: it must be nothing. */
async function leftBehind(session, exit) {
  let servers = sidecars().length;
  for (let waited = 0; waited < 8_000 && servers; waited += 250) {
    await sleep(250);
    servers = sidecars().length;
  }
  return `exit ${JSON.stringify(exit)} · servers left ${servers} · port open ${await portOpen(PORT)} · crash reports ${crashReports().join(", ") || "none"}`;
}

const clean = summary => {
  check(/^exit \{"code":0,"signal":null\} · servers left 0 · port open false · crash reports none$/.test(summary), `expected a clean exit and nothing left behind, got: ${summary}`);
};

/** Send a quit on its way and wait for the app to be gone. */
async function quitsCleanly(session, ask) {
  const since = Date.now();
  await ask(session);
  const exit = await Promise.race([session.exited, sleep(15_000).then(() => ({ code: "still running" }))]);
  clean(await leftBehind(session, exit));
  check(crashReports(since).length === 0, "no crash report: " + crashReports(since).join(", "));
}

const labels = session =>
  session
    .app.cmd("windows", {}, 4_000)
    .then(list => list.map(window => `${window.label}${window.visible ? "" : " (hidden)"}`).join(","));

/** The windows there are, as "main,settings (hidden)" — read again and again
 *  until they match: making a window is slow on a busy machine. */
async function windowsBecome(session, wanted, limit = 20_000) {
  let shown = "(no answer)";
  for (let waited = 0; waited < limit && shown !== wanted; waited += 400) {
    shown = await labels(session).catch(() => "(no answer)");
    if (shown !== wanted) await sleep(400);
  }
  return shown;
}

export async function run() {
  diagnose(() => {
    console.log("      app trace:\n        " + (session?.trace() || ["(no session)"]).join("\n        "));
  });

  let session;

  await test("the Dock icon clicked while the window is closed brings the window back", async () => {
    session = await started("window closed");
    // Its answer only says the click was put on the run loop; what the app did
    // with it is what is watched here.
    session.controller.app("apple_event", { name: "rapp" }, 20_000).catch(() => {});
    equal(await windowsBecome(session, "main"), "main", "the main window is shown");
    check(alive(session), "and the app is still there");
  });
  await session?.dispose();

  await test("the Dock icon clicked with no window at all opens the settings", async () => {
    session = await started("no window");
    session.controller.app("apple_event", { name: "rapp" }, 20_000).catch(() => {});
    equal(await windowsBecome(session, "settings"), "settings", "the settings window is shown");
    check(alive(session), "and the app is still there");
  });
  await session?.dispose();
  for (const state of ["window shown", "window closed", "settings open", "first run"]) {
    await test(`⌘Q with the ${state}: a clean exit, nothing left behind`, async () => {
      session = await started(state);
      await quitsCleanly(session, current => current.controller.app("terminate", {}, 6_000).catch(() => {}));
    });
    await session?.dispose();
  }

  for (const state of ["window shown", "window closed", "first run"]) {
    await test(`quit from the Dock with the ${state}: a clean exit, nothing left behind`, async () => {
      session = await started(state);
      await quitsCleanly(session, current => quitFromOutside(current.app.pid));
    });
    await session?.dispose();
  }

  await test("an app that outlived its launcher takes the Dock icon click and still quits cleanly", async () => {
    session = await started("window shown");
    // The launcher is gone: nobody reads what the app prints any more. A line
    // printed now used to be a panic, and from an Apple event's handling, an abort.
    session.child.stdout.destroy();
    session.child.stderr.destroy();
    await sleep(500);
    await session.app.cmd("close_main");
    await sleep(700);
    // Its answer only says the click was put on the run loop.
    session.controller.app("apple_event", { name: "rapp" }, 20_000).catch(() => {});
    equal(await windowsBecome(session, "main"), "main", "the main window is back");
    check(alive(session), "the app survived the Dock icon click");
    check(crashReports().length === 0, "no crash report: " + crashReports().join(", "));
    await quitsCleanly(session, current => quitFromOutside(current.app.pid));
  });
  await session?.dispose();
}