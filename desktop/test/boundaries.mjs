/**
 * desktop/test/boundaries.mjs
 *
 * The server behind the app, asked for what nobody types on purpose: a number
 * where a note belongs, a websocket message with nothing in it, a channel
 * that was never created, a file that claims to be 30000 pixels wide, ten
 * megabytes of text, sixty-one drops in a row.
 *
 * Each case starts a real server process on a throwaway directory — the same
 * one `npx instbyte` runs. A case that takes the server down is reported, and
 * the server is started again so the rest still runs: one crash must not hide
 * the next. Nothing here needs the desktop app.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, test, check, equal, diagnose, rmrf, tree, sleep } from "./harness.mjs";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, "server", "server.js");
const TERMINAL = { "Content-Type": "text/plain", "x-channel": "general", "x-uploader": "terminal" };

/* ── one server process on a throwaway directory ─────────────────────────── */

const labs = [];
diagnose(() => {
  for (const lab of labs) {
    if (!lab.log) continue;
    const lines = lab.log.split("\n").filter(line => line.trim() && !/^Instbyte running|^Local:|^Network:/.test(line));
    if (lines.length) console.log(`      server ${lab.port} said:\n        ` + lines.slice(-6).join("\n        "));
  }
});

class Lab {
  constructor({ config, env, preload } = {}) {
    this.dir = mkdtempSync(path.join(os.tmpdir(), "instbyte-boundary-"));
    if (config) writeFileSync(path.join(this.dir, "instbyte.config.json"), JSON.stringify(config));
    this.env = env || {};
    this.preload = preload;
    this.log = "";
    this.starts = 0;
    this.exit = null;
    labs.push(this);
  }

  get base() {
    return `http://127.0.0.1:${this.port}`;
  }

  get uploadsDir() {
    return path.join(this.dir, "uploads");
  }

  async start() {
    this.port ??= await freePort();
    this.starts += 1;
    this.exit = null;
    const child = spawn(
      process.execPath,
      [...(this.preload ? ["--require", this.preload] : []), SERVER],
      {
        cwd: this.dir, // server/config.js reads instbyte.config.json from here
        env: {
          ...process.env,
          INSTBYTE_DATA: this.dir,
          INSTBYTE_UPLOADS: this.uploadsDir,
          INSTBYTE_BOOT: "1",
          PORT: String(this.port),
          ...this.env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    this.child = child;
    child.stdout.on("data", chunk => (this.log += chunk));
    child.stderr.on("data", chunk => (this.log += chunk));
    child.on("exit", (code, signal) => (this.exit = { code, signal }));
    for (let i = 0; i < 100 && !this.exit; i++) {
      if (await this.alive()) return true;
      await sleep(100);
    }
    return false;
  }

  async alive() {
    try {
      const res = await fetch(this.base + "/health", { signal: AbortSignal.timeout(1200) });
      return res.status === 200 && (await res.json()).status === "ok";
    } catch {
      return false;
    }
  }

  /** The server for the next request — started again if the last one took it down. */
  async ensure() {
    if (!this.child || this.exit || !(await this.alive())) await this.start();
  }

  async stop() {
    const child = this.child;
    if (!child || this.exit) return;
    child.kill("SIGTERM");
    for (let i = 0; i < 40 && !this.exit; i++) await sleep(100);
    if (!this.exit) child.kill("SIGKILL");
    await sleep(100);
  }

  /** One request. `status` is 0 when the server could not be reached at all. */
  async req(method, url, { body, headers = {}, raw = false } = {}) {
    await this.ensure();
    const isForm = body instanceof FormData;
    const isText = typeof body === "string";
    const init = {
      method,
      headers: {
        ...(body !== undefined && !isForm && !isText ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      signal: AbortSignal.timeout(8000),
    };
    if (body !== undefined) init.body = isForm ? body : isText ? body : JSON.stringify(body);
    try {
      const res = await fetch(this.base + url, init);
      if (raw) return res;
      const text = await res.text();
      let parsed = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* left as text */
      }
      return { status: res.status, body: parsed, headers: res.headers, text };
    } catch (error) {
      return { status: 0, body: { error: String((error.cause && error.cause.code) || error.name) }, headers: new Headers(), text: "" };
    }
  }

  files() {
    return tree(this.uploadsDir);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function formOf(name, bytes) {
  const form = new FormData();
  form.append("file", new Blob([bytes]), name);
  form.append("channel", "general");
  form.append("uploader", "test");
  return form;
}

/** A file the way the page sends one. */
function upload(lab, name, bytes, fields = {}) {
  const form = formOf(name, bytes);
  form.set("channel", "channel" in fields ? fields.channel : "general");
  if ("uploader" in fields) form.set("uploader", fields.uploader);
  return lab.req("POST", "/upload", { body: form });
}

const note = (lab, content, extra = {}) =>
  lab.req("POST", "/text", { body: { content, channel: "general", uploader: "test", ...extra } });

function socketTo(lab, headers = {}) {
  const { io } = require("socket.io-client");
  return new Promise((resolve, reject) => {
    const socket = io(lab.base, { transports: ["websocket"], reconnection: false, timeout: 3000, extraHeaders: headers });
    socket.on("connect", () => resolve(socket));
    socket.on("connect_error", error => reject(new Error(error.message)));
    setTimeout(() => reject(new Error("no answer")), 4000);
  });
}

/* ── the round ───────────────────────────────────────────────────────────── */

export async function run() {
  const lab = new Lab();
  const files = new Lab();
  try {
    await test("a server starts on an empty directory and knows where it is", async () => {
      check(await lab.start(), "the server came up");
      equal((await lab.req("GET", "/health")).body.status, "ok");
      const channels = (await lab.req("GET", "/channels")).body.map(channel => channel.name);
      check(channels[0] === "general", "the first channel is the one a new visitor lands in", channels.join(", "));
      check((await lab.req("GET", "/items/general")).status === 200, "the listing answers");
    });

    await test("a value of the wrong type is a 400, not a 500 half way through", async () => {
      const cases = [
        ["POST", "/channels", { name: 123 }],
        ["POST", "/channels", { name: { a: 1 } }],
        ["PATCH", "/channels/general", { name: 42 }],
        ["PATCH", "/item/1/title", { title: 123 }],
        ["PATCH", "/item/1/title", { title: null }],
        ["PATCH", "/item/1/content", { content: { a: 1 } }],
        ["PATCH", "/item/1/content", { content: 42 }],
        ["POST", "/text", { content: 12345, channel: "general" }],
        ["POST", "/text", { content: { nested: true }, channel: "general" }],
        ["POST", "/text", { content: [1, 2, 3], channel: "general" }],
        ["POST", "/text", { content: "x", channel: { a: 1 } }],
        ["PATCH", "/item/1/move", { channel: { x: 1 } }],
        ["POST", "/broadcast/start", { uploader: { a: 1 }, channel: "general" }],
      ];
      const wrong = [];
      for (const [method, url, body] of cases) {
        const res = await lab.req(method, url, { body });
        if (res.status !== 400) wrong.push(`${method} ${url} → ${res.status}`);
      }
      equal(wrong.length, 0, `${cases.length} wrong-typed requests, all 400`, wrong.join("; "));
      check(await lab.alive(), "the server is still up");
      equal(lab.starts, 1, "and never went down");
    });

    await test("a body that is not what it claims to be is refused without a stack trace", async () => {
      const broken = await lab.req("POST", "/channels", {
        body: "{nope",
        headers: { "Content-Type": "application/json" },
      });
      equal(broken.status, 400, "JSON that does not parse");
      check(typeof broken.body.error === "string" && !/<pre>|at \w+\.js/.test(broken.text), "a sentence, not a page of stack trace", broken.text.slice(0, 80));
      const charset = await lab.req("POST", "/text", {
        body: '{"content":"x","channel":"general"}',
        headers: { "Content-Type": "application/json; charset=utf-16le" },
      });
      check([400, 415].includes(charset.status), `a charset the server does not read → ${charset.status}`);
      check(await lab.alive(), "the server is still up");
    });

    await test("pinning a channel that does not exist is a 404, not a crash", async () => {
      const res = await lab.req("POST", "/channels/does-not-exist/pin");
      equal(res.status, 404);
      equal(res.body.error, "Channel not found");
      check(await lab.alive(), "the server is still up");
      equal(lab.starts, 1, "and never went down");
    });

    await test("a websocket message the handlers did not expect changes nothing", async () => {
      const payloads = [
        ["seen", undefined],
        ["seen", null],
        ["seen", "abc"],
        ["seen", { id: { evil: 1 }, name: "x" }],
        ["seen", { id: "5", name: "x" }],
        ["webrtc-offer", null],
        ["webrtc-answer", 5],
        ["webrtc-ice", [1, 2]],
        ["webrtc-ice", { candidate: "x".repeat(200000), targetId: "nobody" }],
        ["broadcast-reaction", null],
        ["broadcast-reaction", { from: { a: 1 } }],
        ["broadcast-join", null],
        ["join", null],
        ["join", { toString: null }],
        ["join", "\u0000\u001b[31ma line that tries to look like a log entry"],
        ["no-such-event", null],
      ];
      const socket = await socketTo(lab);
      for (const [event, data] of payloads) socket.emit(event, data);
      for (let i = 0; i < 5000; i++) socket.emit("seen", { id: i, name: "u" });
      await sleep(800);
      socket.close();
      check(await lab.alive(), `still up after ${payloads.length + 5000} messages`);
      equal(lab.starts, 1, "and never went down");

      // …while the message the page really sends still gets through.
      const item = (await note(lab, "seen me")).body;
      const listener = await socketTo(lab);
      const sender = await socketTo(lab);
      const update = new Promise(resolve => listener.on("seen-update", resolve));
      sender.emit("seen", { id: item.id, name: "alice" });
      const seen = await Promise.race([update, sleep(1500).then(() => null)]);
      // the flood above used every small id, so one viewer is already counted
      check(seen && seen.id === item.id && seen.count === 2, "seen-update still reaches the others, with the new viewer counted", JSON.stringify(seen));
      listener.close();
      sender.close();
    });

    await test("names are short plain text, whatever was sent", async () => {
      const long = (await note(lab, "hello", { uploader: "n".repeat(5000) })).body;
      equal(long.uploader.length, 64, "a 5000-character name is cut to 64");
      const odd = (await note(lab, "hello", { uploader: " ada \u0000\u0007lovelace\u001b[31m " })).body;
      check(!/[\u0000-\u001f\u007f]/.test(odd.body === undefined ? "" : odd.uploader), "control characters do not get in", JSON.stringify(odd.uploader));
      const nameless = await lab.req("POST", "/text", { body: { content: "hello", channel: "general" } });
      equal(nameless.body.uploader, "", "a note without a name has an empty one, not \"null\"");
      equal((await upload(lab, "x.txt", "x", { channel: "   " })).body.channel, "general", "an upload that names no channel lands in general");

      const item = (await note(lab, "a note with a long title")).body;
      const title = (await lab.req("PATCH", `/item/${item.id}/title`, { body: { title: "t".repeat(300) } })).body.title;
      equal(title.length, 100, "a title is cut to 100");
      const emoji = (await lab.req("PATCH", `/item/${item.id}/title`, { body: { title: "😀".repeat(150) } })).body.title;
      check(Array.from(emoji).every(char => char === "😀"), "and not cut in the middle of an emoji", JSON.stringify(emoji.slice(-4)));
    });

    await test("channel names may be in any script, and are still checked", async () => {
      const yes = ["设计稿", "Проект", "projets utils", "a-b_c9", "x".repeat(32)];
      const no = ["", "   ", "x".repeat(33), "<b>", "a/b", "a\u0000b", "🎨", "a'b", "a.b"];
      const wrong = [];
      for (const name of yes) {
        if ((await lab.req("POST", "/channels", { body: { name } })).status !== 200) wrong.push(`refused ${JSON.stringify(name)}`);
      }
      for (const name of no) {
        if ((await lab.req("POST", "/channels", { body: { name } })).status !== 400) wrong.push(`accepted ${JSON.stringify(name)}`);
      }
      equal(wrong.length, 0, `${yes.length} accepted, ${no.length} refused`, wrong.join("; "));

      equal((await note(lab, "你好", { channel: "设计稿" })).status, 200, "a note can go there");
      const back = await lab.req("GET", "/items/" + encodeURIComponent("设计稿"));
      equal(back.body.items[0].content, "你好", "and comes back");
      equal((await lab.req("PATCH", "/channels/" + encodeURIComponent("设计稿"), { body: { name: "设计 稿2" } })).status, 200, "it can be renamed");
      check((await lab.req("GET", "/items/" + encodeURIComponent("设计 稿2"))).body.items.length === 1, "and its notes follow");
    });

    await test("an item only moves to a channel that exists", async () => {
      const item = (await note(lab, "to move")).body;
      equal((await lab.req("PATCH", `/item/${item.id}/move`, { body: { channel: "nowhere" } })).status, 404, "a channel that does not exist");
      equal((await lab.req("PATCH", `/item/${item.id}/move`, { body: { channel: "projects" } })).status, 200, "one that does");
      check((await lab.req("GET", "/items/projects")).body.items.some(row => row.id === item.id), "it is there now");
    });

    await test("search reads % and _ as the characters they are", async () => {
      await note(lab, "progress 50% done");
      await note(lab, "snake_case_name");
      await note(lab, "a plain note");
      await note(lab, "back\\slash and % and _");
      const hits = async q => (await lab.req("GET", "/search/general/" + encodeURIComponent(q))).body.length;
      equal(await hits("50%"), 1, '"50%"');
      equal(await hits("%"), 2, '"%"');
      equal(await hits("_"), 2, '"_"');
      equal(await hits("a plain"), 1, "an ordinary query");
      equal(await hits("\\"), 1, "a backslash is not an escape in the query");
      equal(await hits("zzz"), 0, "no match");
    });

    await test("page numbers that make no sense do not", async () => {
      for (const page of ["-5", "0", "abc", "1e21", "1.9", "NaN", ""]) {
        const res = await lab.req("GET", `/items/general?page=${page}`);
        equal(res.status, 200, `page=${page}`);
        equal(res.body.page, 1, `page=${page} reads as`);
      }
      const capped = await lab.req("GET", "/items/general?page=99999999999999999999");
      check(capped.status === 200 && capped.body.page <= 1000000, "a number beyond counting is capped", String(capped.body.page));
    });

    await test("a note is up to 100 KB from a page and 10 MB from a terminal", async () => {
      equal((await note(lab, "a".repeat(90 * 1024))).status, 200, "90 KB of JSON");
      const over = await note(lab, "a".repeat(101 * 1024));
      equal(over.status, 413, "101 KB of JSON");
      check(typeof over.body.error === "string", "and the reason comes back as text", JSON.stringify(over.body));

      const text = "line of a long log file\n".repeat(400000).slice(0, 9 * 1024 * 1024);
      const big = await lab.req("POST", "/text", { body: text, headers: TERMINAL });
      equal(big.status, 200, "9 MB of text/plain");
      const mirror = path.join(lab.uploadsDir, big.body.file_path);
      check(existsSync(mirror), "its file is on disk");
      check(readFileSync(mirror, "utf8").endsWith("\n\n" + text), "and holds all of it after the header");
      equal((await lab.req("POST", "/text", { body: "b".repeat(10 * 1024 * 1024 + 1000), headers: TERMINAL })).status, 413, "10 MB and a kilobyte");
      check(await lab.alive(), "the server is still up");
    });

    /* ── files ── */

    await test("file names at the edges stay in their folder, and leave with the item", async () => {
      check(await files.start(), "the server came up");
      const names = [
        "中文 文件名 🌟.txt",
        'quote"and<angle>.txt',
        "../../escape.txt",
        "..\\..\\win.txt",
        "%2e%2e%2f.txt",
        "rtl-\u202egnp.txt",
        "中".repeat(200) + ".txt",
        "   .txt",
        ".hidden",
        "noext",
        "dots...name.txt",
        "a|b*c?d.txt",
      ];
      const stored = [];
      const refused = [];
      for (const name of names) {
        let res;
        try {
          res = await upload(files, name, "content of " + name);
        } catch (error) {
          refused.push(`${JSON.stringify(name)}: the client could not send it (${error.message.slice(0, 40)})`);
          continue;
        }
        if (res.status === 200) stored.push({ ...res.body, sent: name });
        else refused.push(`${JSON.stringify(name)} → ${res.status}`);
      }
      equal(refused.length, 0, `${names.length} names, every one stored`, refused.join("; "));
      check(stored.length === names.length, `${stored.length} items`);

      const onDisk = files.files();
      equal(onDisk.length, stored.length, "one file on disk per item");
      for (const item of stored) {
        check(/^\d{4}\/\d{2}\/[^/]+$/.test(item.file_path), "under a month folder", item.file_path);
        const base = item.file_path.split("/").pop();
        check(!base.includes("..") && !/[\u0000-\u001f]/.test(base), "no way up or out of the folder", JSON.stringify(base));
        check(Buffer.byteLength(base) <= 240, "fits a directory entry", String(Buffer.byteLength(base)));
      }
      const long = stored.find(item => item.sent === "中".repeat(200) + ".txt");
      check(long.filename.endsWith(".txt"), "a long name keeps its extension", long.filename.slice(-12));
      const kept = long.filename.replace(/^\d{13}-[0-9a-f]+-/, "");
      check(/^中+\.txt$/.test(kept) && kept.length < 200, "and as much of the name as fits, whole characters only", `${kept.length - 4} of 200 kept`);

      // the odd ones come back byte for byte
      for (const item of stored.filter(item => /中文|quote|dots/.test(item.sent))) {
        const res = await files.req("GET", "/uploads/" + item.file_path.split("/").map(encodeURIComponent).join("/"), { raw: true });
        equal(res.status, 200, `GET ${item.sent}`);
        equal(await res.text(), "content of " + item.sent, "same bytes back");
      }

      for (const item of stored) equal((await files.req("DELETE", `/item/${item.id}?forever=1`)).status, 200, `delete ${item.sent}`);
      equal(files.files().length, 0, "deleting the items empties the folder, month folders included");
    });

    await test("a file that is not what its name says is refused and leaves nothing behind", async () => {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3, 4, 5, 6, 7, 8]);
      equal((await upload(files, "empty.txt", "")).status, 200, "an empty text file is a file");
      equal((await upload(files, "empty.png", "")).status, 400, "an empty .png does not match its extension");
      equal((await upload(files, "really-png.jpg", png)).status, 400, "PNG bytes under a .jpg name");
      equal((await upload(files, "really-png.png", png)).status, 200, "under a .png name it is fine");
      const before = files.files().length; // what the accepted ones left

      const notMultipart = await files.req("POST", "/upload", {
        body: "not a multipart body at all",
        headers: { "Content-Type": "multipart/form-data; boundary=----nope" },
      });
      check(notMultipart.status >= 400 && notMultipart.status < 500, `a body that is not multipart → ${notMultipart.status}`, JSON.stringify(notMultipart.body));
      equal((await files.req("POST", "/upload", { body: { file: "x" } })).status, 400, "JSON where a file was expected");
      equal(files.files().length, before, "nothing left behind by what was refused");
      check(await files.alive(), "the server is still up");
    });

    await test("the size limit answers 413 and leaves nothing behind", async () => {
      const small = new Lab({ config: { storage: { maxFileSize: "1MB" } } });
      try {
        check(await small.start(), "the server came up");
        equal((await upload(small, "ok.bin", new Uint8Array(900 * 1024))).status, 200, "900 KB under a 1 MB limit");
        const over = await upload(small, "big.bin", new Uint8Array(1100 * 1024));
        equal(over.status, 413, "1.1 MB under a 1 MB limit");
        equal(over.body.error, "File exceeds limit");
        equal(small.files().filter(file => file.endsWith("big.bin")).length, 0, "the rejected file is not on disk");
      } finally {
        await small.stop();
        rmrf(small.dir);
      }
    });

    await test("past sixty drops in five minutes the server says so, and says when to come back", async () => {
      const busy = new Lab();
      try {
        check(await busy.start(), "the server came up");
        let limited = null;
        for (let i = 0; i < 70 && !limited; i++) {
          const res = await upload(busy, `n${i}.txt`, "x");
          if (res.status === 429) limited = res;
        }
        check(limited, "the sixty-first was told to wait");
        if (limited) {
          const retry = Number(limited.headers.get("retry-after"));
          check(retry > 0 && retry <= 300, "Retry-After says how long", String(retry));
          check(/Too many requests/i.test(limited.body.error), "and so does the message", JSON.stringify(limited.body));
        }
        check(await busy.alive(), "the server is still up");
      } finally {
        await busy.stop();
        rmrf(busy.dir);
      }
    });

    await test("with a passphrase, the live feed needs it too", async () => {
      const locked = new Lab({ config: { auth: { passphrase: "sekrit" } } });
      try {
        check(await locked.start(), "the server came up");
        equal((await note(locked, "x")).status, 401, "a note without the passphrase");
        const outcome = async headers => {
          try {
            (await socketTo(locked, headers)).close();
            return "connected";
          } catch (error) {
            return "refused: " + error.message;
          }
        };
        equal(await outcome({}), "refused: Unauthorized", "a socket with no credentials");
        equal(await outcome({ "X-Passphrase": "wrong" }), "refused: Unauthorized", "with the wrong passphrase");
        equal(await outcome({ "X-Passphrase": "sekrit" }), "connected", "with the header the terminal sends");

        const login = await locked.req("POST", "/login", { body: { passphrase: "sekrit" }, raw: true });
        equal(login.status, 200, "login");
        const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
        equal(await outcome({ Cookie: cookie }), "connected", "with the cookie a signed-in browser sends");

        // connected means it really is the feed
        const feed = await socketTo(locked, { Cookie: cookie });
        const next = new Promise(resolve => feed.on("new-item", resolve));
        await locked.req("POST", "/text", {
          body: { content: "private note", channel: "general", uploader: "t" },
          headers: { Cookie: cookie },
        });
        const item = await Promise.race([next, sleep(1500).then(() => null)]);
        check(item && item.content === "private note", "new notes arrive on an authenticated socket", JSON.stringify(item));
        feed.close();

        // ten attempts in fifteen minutes, and the login above was one of them
        const guesses = [];
        for (let i = 0; i < 12; i++) {
          guesses.push((await locked.req("POST", "/login", { body: { passphrase: "guess" + i }, raw: true })).status);
        }
        equal(guesses.join(","), "401,401,401,401,401,401,401,401,401,429,429,429", "nine wrong passphrases are answered, then the door is held");
      } finally {
        await locked.stop();
        rmrf(locked.dir);
      }
    });

    await test("config values that make no sense fall back to the defaults", async () => {
      const odd = new Lab({
        config: {
          storage: { maxFileSize: 0, retention: -1 },
          auth: { passphrase: 12345 },
          branding: { appName: 7, logoPath: {}, primaryColor: 99 },
        },
      });
      try {
        check(await odd.start(), "the server came up");
        const info = (await odd.req("GET", "/info")).body;
        const login = await odd.req("POST", "/login", { body: { passphrase: "12345" }, raw: true });
        // everything else on this server is behind the passphrase
        const signedIn = { Cookie: (login.headers.get("set-cookie") || "").split(";")[0] };
        equal(info.retention, 24 * 3600 * 1000, "a negative retention means the default, not \"delete at once\"");
        check(info.hasAuth === true, "a numeric passphrase is read as the text it is");
        equal(login.status, 200, "and works as that text");
        equal((await odd.req("GET", "/branding", { headers: signedIn })).body.appName, "7", "a numeric app name is text");
        for (const url of ["/favicon-dynamic.png", "/logo-dynamic.png", "/manifest.json", "/login"]) {
          equal((await odd.req("GET", url, { headers: signedIn, raw: true })).status, 200, `GET ${url}`);
        }
        equal((await odd.req("POST", "/upload", { headers: signedIn, body: formOf("two.bin", new Uint8Array(2 * 1024 * 1024)) })).status, 200, "a zero size limit means the default");
        check(await odd.alive(), "the server is still up");
      } finally {
        await odd.stop();
        rmrf(odd.dir);
      }
    });

    await test("an error that escapes every handler is survived — up to a point", async () => {
      const frail = new Lab({ preload: path.join(here, "faults.cjs") });
      try {
        check(await frail.start(), "the server came up");
        for (let i = 1; i <= 4; i++) {
          frail.child.kill("SIGUSR2");
          await sleep(250);
          check(await frail.alive(), `still up after injected fault ${i}`);
        }
        check(/\[uncaughtException\][\s\S]*injected fault/.test(frail.log), "the fault is in the log");
        frail.child.kill("SIGUSR2");
        for (let i = 0; i < 30 && !frail.exit; i++) await sleep(100);
        equal(frail.exit && frail.exit.code, 1, "the fifth in a minute gives up, so the app can start a fresh server");
      } finally {
        await frail.stop();
        rmrf(frail.dir);
      }
    });
  } finally {
    for (const other of labs) {
      await other.stop();
      rmrf(other.dir);
    }
  }
}