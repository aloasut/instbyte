/**
 * desktop/test/packaged.mjs
 *
 * The app as it is handed over: the release bundle `npm run desktop:build`
 * makes, started the way Finder starts it. There is no test hook in it — that
 * is one of the things checked — so nothing is driven from inside; what is
 * asked is what a person would notice. The bundle is complete, and signed as
 * far as this Mac signs it. It starts a server on the port it was given and
 * serves the UI from its own files. The hook's door is closed. What the
 * delete call sends away is in the trash of its server, and can be put back.
 * A server that dies is brought back, and killing the app leaves none behind.
 *
 * Skipped, and says so, when no release bundle is on the machine.
 */

import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import {
  ROOT,
  check,
  crashReports,
  diagnose,
  equal,
  existsSync,
  httpJson,
  portOpen,
  quitFromOutside,
  seedSettings,
  serverLog,
  sidecars,
  sleep,
  tempHome,
  test,
} from "./harness.mjs";

const PORT = 38161; // nothing else in the rounds uses the sixties
const IDENTIFIER = "com.instbyte.desktop";
const CHANNEL = "打包测试";

function cargoTarget() {
  const metadata = JSON.parse(
    execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], {
      cwd: path.join(ROOT, "src-tauri"),
      stdio: ["ignore", "pipe", "ignore"],
    })
  );
  return metadata.target_directory;
}

/** Run a tool: `ok` says whether it succeeded, `text` is everything it printed.
 *  (`codesign -v` reports on stderr, and exits 0 all the same.) */
function ask(command, args) {
  const { status, stdout, stderr } = spawnSync(command, args, { encoding: "utf8" });
  return { ok: status === 0, text: String(stdout) + String(stderr) };
}

/** Wait until the server answers on the port; `after` is how long that took. */
async function serving(child, limit = 60_000) {
  const started = Date.now();
  while (Date.now() - started < limit) {
    if (child.exitCode !== null || child.signalCode) {
      return { up: false, exit: { code: child.exitCode, signal: child.signalCode } };
    }
    try {
      const { body } = await httpJson(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(1_500) });
      if (body.status === "ok") return { up: true, after: Date.now() - started };
    } catch {
      /* not yet */
    }
    await sleep(250);
  }
  return { up: false };
}

/** Until no server of `own()` is left, or `limit` has passed. */
async function serversLeft(limit, own) {
  let left = own().length;
  for (let waited = 0; waited < limit && left; waited += 250) {
    await sleep(250);
    left = own().length;
  }
  return left;
}

export async function run() {
  const bundle = path.join(cargoTarget(), "release", "bundle");
  const app = path.join(bundle, "macos", "Instbyte.app");
  if (!existsSync(path.join(app, "Contents", "MacOS"))) {
    console.log("  – no release bundle on this machine: skipped (npm run desktop:build makes one)");
    return;
  }

  let child = null;
  let home = null;
  // The servers of the app this round launched: its children, and — once it
  // is gone — the ones known by pid before it went. Never by name alone: an
  // Instbyte somebody really uses has a server too, and it is not this
  // test's to touch.
  const serverPids = new Set();
  const ownServers = () => {
    const own = sidecars().filter(proc => proc.ppid === child?.pid || serverPids.has(proc.pid));
    for (const proc of own) serverPids.add(proc.pid);
    return own;
  };
  const output = () => (child?.output || "").split("\n").filter(line => line.trim() && !/IMKCFRunLoop/.test(line));
  diagnose(() => {
    if (!child) return;
    console.log("      app output:\n        " + (output().slice(-12).join("\n        ") || "(none)"));
  });

  const launchApp = extraEnv => {
    child = spawn(path.join(app, "Contents", "MacOS", "instbyte-desktop"), [], {
      env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.output = "";
    child.stdout.on("data", chunk => (child.output += chunk));
    child.stderr.on("data", chunk => (child.output += chunk));
    child.gone = new Promise(resolve => child.on("exit", (code, signal) => resolve({ code, signal })));
    return child;
  };
  const endApp = async (signal, limit) => {
    if (!child || child.exitCode !== null || child.signalCode) return { code: child?.exitCode, signal: child?.signalCode };
    child.kill(signal);
    return Promise.race([child.gone, sleep(limit).then(() => ({ code: "still running" }))]);
  };

  await test("the bundle has everything the app runs, and nothing of the tests", async () => {
    const expected = [
      "Contents/MacOS/instbyte-desktop",
      "Contents/MacOS/instbyte-server",
      "Contents/Info.plist",
      "Contents/Resources/app/sidecar.js",
      "Contents/Resources/app/package.json",
      "Contents/Resources/app/server/server.js",
      "Contents/Resources/app/server/db.js",
      "Contents/Resources/app/client/index.html",
      "Contents/Resources/app/client/js/app.js",
      "Contents/Resources/app/client/assets/dompurify.min.js",
      "Contents/Resources/app/node_modules/socket.io/package.json",
      "Contents/Resources/app/node_modules/express/package.json",
      "Contents/Resources/app/node_modules/sqlite3/package.json",
    ];
    const missing = expected.filter(entry => !existsSync(path.join(app, entry)));
    equal(missing, [], "every file the app runs is in the bundle", missing.join(", "));
    check(!existsSync(path.join(app, "Contents/Resources/app/desktop")), "no test files in the bundle");

    const plist = ask("defaults", ["read", path.join(app, "Contents", "Info.plist")]);
    check(plist.text.includes(IDENTIFIER), `bundle identifier: ${IDENTIFIER}`);
    const version = ask("defaults", ["read", path.join(app, "Contents", "Info.plist"), "CFBundleShortVersionString"]).text.trim();
    check(/^\d+\.\d+\.\d+$/.test(version), `version in the bundle: ${version}`);

    const dmgs = ask("sh", ["-c", `ls -l "${bundle}/dmg"/*.dmg 2>/dev/null | awk '{print $5, $9}'`]);
    check(dmgs.ok && dmgs.text.includes(".dmg"), "a .dmg was built next to it", dmgs.text.trim());
  });

  await test("the bundle is signed the way this Mac signs it, and the signature holds", async () => {
    const verified = ask("codesign", ["--verify", "--deep", "--strict", app]);
    check(verified.ok, "codesign --verify passes", verified.text.trim().split("\n")[0]);
    const info = ask("codesign", ["-dv", app]).text;
    check(info.includes(`Identifier=${IDENTIFIER}`), "signed under its own identifier");
    check(info.includes("Signature=adhoc"), "ad-hoc: it runs here, and is not notarized", (info.split("\n").find(line => line.startsWith("Signature=")) || "").trim());
  });

  home = tempHome();
  const dataDir = seedSettings(home, { port: PORT });
  const controller = createServer();
  let knocks = 0;
  controller.on("request", () => {
    knocks += 1;
  });
  await new Promise(resolve => controller.listen(0, "127.0.0.1", resolve));

  try {
    launchApp({ INSTBYTE_DESKTOP_TEST_CONTROLLER: `http://127.0.0.1:${controller.address().port}` });

    await test("it starts a server on the port it was given, and serves the UI from its own files", async () => {
      const up = await serving(child);
      check(up.up, `serving /health after ${up.after ?? "-"} ms`, JSON.stringify(up.exit || {}));
      const servers = ownServers();
      equal(servers.length, 1, "one server process");
      equal(servers[0]?.ppid, child.pid, "started by the app, running the bundled runtime", servers[0]?.command.slice(0, 110));
      // The shell watches the server's /health itself; its word comes a moment
      // after the first answer, so it is waited for.
      let ready = "";
      for (let waited = 0; waited < 20_000 && !/服务已就绪/.test(ready); waited += 250) {
        await sleep(250);
        ready = serverLog(home);
      }
      check(/服务已就绪/.test(ready), `the shell saw it ready — its log ends: ${ready.split("\n").slice(-2).join(" | ").slice(0, 160)}`);
      check(existsSync(path.join(dataDir, "db.sqlite")), "the database is in the chosen folder");

      const page = await httpJson(`http://127.0.0.1:${PORT}/`);
      check(page.status === 200 && /<title>Instbyte<\/title>/.test(String(page.body)), "the page, with its title");
      for (const asset of ["/css/app.css", "/js/app.js", "/socket.io/socket.io.js", "/assets/dompurify.min.js", "/assets/marked.min.js"]) {
        const { status, body } = await httpJson(`http://127.0.0.1:${PORT}${asset}`);
        check(status === 200 && String(body).length > 100, `${asset} is served`, `${status}, ${String(body).length} bytes`);
      }
      const made = await httpJson(`http://127.0.0.1:${PORT}/channels`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: CHANNEL }),
      });
      check(made.status === 200 || made.status === 201, "something can be put there", `${made.status} ${JSON.stringify(made.body).slice(0, 60)}`);
    });

    await test("what the delete call sends away is in the trash — not gone — and can be put back; what is asked to go for good does", async () => {
      const base = `http://127.0.0.1:${PORT}`;
      const json = (url, options) => httpJson(url, { headers: { "Content-Type": "application/json" }, ...options });
      const shared = async () => (await json(`${base}/items/${encodeURIComponent(CHANNEL)}`)).body.items.map(row => row.id);
      const trashed = async () => (await json(`${base}/trash`)).body.items.map(row => row.id);
      const count = async () => (await json(`${base}/trash/count`)).body.total;

      check(String((await json(`${base}/`)).body).includes('id="trashBtn"'), "the page has the trash's button");
      equal(await count(), 0, "the trash is empty to begin with");

      const sent = await json(`${base}/publish`, { method: "POST", body: JSON.stringify({ channel: CHANNEL, uploader: "test", content: "to the trash, and back" }) });
      const [id] = sent.body.items.map(row => row.id);
      equal((await json(`${base}/item/${id}`, { method: "DELETE" })).status, 200, "deleted");
      check(!(await shared()).includes(id), "out of the list");
      equal(await trashed(), [id], "in the trash");
      equal(await count(), 1, "and counted there");

      equal((await json(`${base}/item/${id}/restore`, { method: "POST" })).status, 200, "put back");
      check((await shared()).includes(id), "in the list again");
      equal(await count(), 0, "the trash is empty again");

      equal((await json(`${base}/item/${id}?forever=1`, { method: "DELETE" })).status, 200, "deleted for good");
      check(!(await shared()).includes(id), "out of the list");
      equal(await count(), 0, "and not in the trash");
      equal((await json(`${base}/item/${id}/restore`, { method: "POST" })).status, 404, "nothing to put back");
    });

    await test("the test hook's door is closed in the release build", async () => {
      await sleep(1_500);
      equal(knocks, 0, "connections to the controller address it was offered");
      equal(output().filter(line => /test-hook/.test(line)), [], "nothing of the hook in its output");
    });

    await test("a server that is killed is brought back, as in the debug build", async () => {
      const [server] = ownServers();
      check(server, "the app this round launched has a server of its own");
      process.kill(server.pid, "SIGKILL");
      const started = Date.now();
      await sleep(1_200);
      const up = await serving(child, 30_000);
      check(up.up, `serving again after ${Date.now() - started} ms`);
      equal(ownServers().length, 1, "one server process again");
      check(/服务意外退出/.test(serverLog(home)), "the crash is in the log");
      const channels = await httpJson(`http://127.0.0.1:${PORT}/channels`);
      check(JSON.stringify(channels.body).includes(CHANNEL), "what was put there survived the crash");
    });

    await test("killing the app leaves no server behind", async () => {
      const exit = await endApp("SIGKILL", 5_000);
      check(exit.code !== "still running", "the app is gone");
      equal(await serversLeft(10_000, ownServers), 0, "the server noticed, and left on its own");
      check(!(await portOpen(PORT)), "the port is free");
    });

    await test("quitting the way a person quits — Quit in the Dock's menu — leaves nothing behind", async () => {
      const since = Date.now();
      launchApp({});
      check((await serving(child)).up, "serving first");
      await quitFromOutside(child.pid);
      const exit = await Promise.race([child.gone, sleep(15_000).then(() => ({ code: "still running" }))]);
      equal(JSON.stringify(exit), JSON.stringify({ code: 0, signal: null }), "exit code 0");
      equal(await serversLeft(10_000, ownServers), 0, "no server left");
      check(!(await portOpen(PORT)), "the port is free");
      equal(crashReports(since), [], "no crash report");
    });

    await test("it opens again on the same folder, with what was put there", async () => {
      launchApp({});
      const up = await serving(child);
      check(up.up, `serving again after ${up.after ?? "-"} ms`);
      const channels = await httpJson(`http://127.0.0.1:${PORT}/channels`);
      check(JSON.stringify(channels.body).includes(CHANNEL), "the channel made before is still there", JSON.stringify(channels.body).slice(0, 90));
      const exit = await endApp("SIGKILL", 5_000);
      check(exit.code !== "still running", "the app is gone");
      equal(await serversLeft(10_000, ownServers), 0, "and so is its server");
    });
  } finally {
    await endApp("SIGKILL", 3_000);
    for (const proc of ownServers()) {
      try {
        process.kill(proc.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    await new Promise(resolve => controller.close(resolve));
  }
}