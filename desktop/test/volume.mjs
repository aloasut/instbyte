/**
 * desktop/test/volume.mjs
 *
 * A data directory with a history behind it: four thousand notes — two hundred
 * of them the full 100 KB — two hundred files on disk, mirrors that are missing
 * or out of date, files that belong to no item any more, and files the user put
 * there themselves. The app has to come up on all of it and bring the folder
 * into line, list and search it without the window freezing, edit and delete in
 * it, and clear it without going away.
 *
 * The items go straight into the database. The server's own limit of sixty
 * drops in five minutes is there for people, and has its own round.
 */

import path from "node:path";
import { createRequire } from "node:module";
import {
  ROOT,
  check,
  crashReports,
  diagnose,
  equal,
  existsSync,
  footprint,
  httpJson,
  launch,
  mkdirSync,
  readdirSync,
  readFileSync,
  seedSettings,
  serverLog,
  sleep,
  tempHome,
  test,
  walkFiles,
  writeFileSync,
} from "./harness.mjs";

const PORT = 38171;
export const CHANNEL = "volume";
const NOTES = 4000;
const FILES = 200;
// Pinned notes come with every first page, so there are enough to cost something.
const PINNED = 60;
const MISSING_MIRRORS = 100; // never written
const STALE_MIRRORS = 50; // written, then the note moved on
const ORPHANS = 60;
const NEEDLE = 2424; // the one note that is easy to find

/* ── the history ─────────────────────────────────────────────────────────── */

const require = createRequire(path.join(ROOT, "package.json"));

function noteText(index, bytes) {
  const sentences = [
    "The quick brown fox jumps over the lazy dog. ",
    "报告：本周的会议纪要已经更新，设计稿见附件。 ",
    "TODO ship the fix before friday; lorem ipsum dolor sit amet. ",
    "echo 'hello' | tr a-z A-Z > out.txt && cat out.txt ",
    "🌟 emoji, café, déjà vu — 一二三四五 ",
  ];
  const head = `note ${index}${index === NEEDLE ? " needle-" + NEEDLE : ""}\n\n`;
  let text = head;
  for (let i = 0; text.length < bytes; i++) text += sentences[i % sentences.length] + (i % 37 === 0 ? "\n" : "");
  return Buffer.from(text).subarray(0, Math.max(bytes, Buffer.byteLength(head))).toString("utf8");
}

/** Write the history into a data directory the server has just laid out. */
export function seed(dataDir) {
  const uploads = path.join(dataDir, "uploads");
  process.env.INSTBYTE_UPLOADS = uploads;
  const storage = require(path.join(ROOT, "server", "storage.js"));
  const sqlite3 = require("sqlite3").verbose();
  const db = new sqlite3.Database(path.join(dataDir, "db.sqlite"));
  const now = Date.now();
  const bucket = storage.monthBucket(now);
  mkdirSync(path.join(uploads, bucket), { recursive: true });

  const random = require("node:crypto").randomBytes;
  const hex = n => random(n).toString("hex");

  return new Promise((resolve, reject) => {
    const made = { notes: 0, files: 0, needleId: null, own: [], bucket };
    db.serialize(() => {
      db.run("BEGIN");
      db.run("INSERT OR IGNORE INTO channels (name, pinned) VALUES (?, 0)", [CHANNEL]);

      const insertNote = db.prepare(
        "INSERT INTO items (type, content, filename, size, channel, uploader, pinned, created_at, file_path, title, edited_at) VALUES ('text', ?, NULL, ?, ?, ?, ?, ?, NULL, ?, NULL)"
      );
      const insertFile = db.prepare(
        "INSERT INTO items (type, content, filename, size, channel, uploader, pinned, created_at, file_path, title, edited_at) VALUES ('file', NULL, ?, ?, ?, ?, 0, ?, ?, '', NULL)"
      );
      const setPath = db.prepare("UPDATE items SET file_path=? WHERE id=?");

      let pending = 0;
      const done = () => {
        if (--pending > 0) return;
        db.run("COMMIT", err => (err ? reject(err) : db.close(() => resolve(made))));
      };

      for (let i = 0; i < NOTES; i++) {
        pending++;
        const pinned = i < PINNED ? 1 : 0;
        const bytes = i % 20 === 0 ? 95 * 1024 : i % 4 === 1 ? 8 * 1024 : 200 + (i % 400);
        const created = now - (i + 1) * 12_000;
        insertNote.run([noteText(i + 1, bytes), bytes, CHANNEL, "测试用户", pinned, created, `note ${i + 1}`], function (err) {
          if (err) return reject(err);
          const row = {
            id: this.lastID,
            type: "text",
            channel: CHANNEL,
            uploader: "测试用户",
            title: `note ${i + 1}`,
            pinned,
            created_at: created,
            edited_at: null,
            content: noteText(i + 1, bytes),
          };
          made.notes++;
          if (i + 1 === NEEDLE) made.needleId = row.id;
          const rel = storage.textMirrorRel(row);
          if (i >= MISSING_MIRRORS) {
            const stale = i < MISSING_MIRRORS + STALE_MIRRORS;
            writeFileSync(path.join(uploads, rel), stale ? "---\nstale: true\n---\n\nout of date\n" : storage.renderTextDocument(row));
          }
          setPath.run([rel, row.id], err => (err ? reject(err) : done()));
        });
      }

      for (let i = 0; i < FILES; i++) {
        pending++;
        const big = i % 40 === 0;
        const bytes = big ? 4 * 1024 * 1024 : 60 * 1024;
        const extension = ["pdf", "bin", "txt", "zip"][i % 4];
        const name = `${now - i * 1000}-${hex(3)}-report-${i}.${extension}`;
        const body = extension === "txt" ? Buffer.from(`report ${i}\n${"line of a report, readable as text\n".repeat(bytes / 35)}`) : random(bytes);
        writeFileSync(path.join(uploads, bucket, name), body);
        const created = now - (NOTES + i + 1) * 12_000;
        insertFile.run([name, body.length, CHANNEL, "测试用户", created, `${bucket}/${name}`], function (err) {
          if (err) return reject(err);
          made.files++;
          done();
        });
      }

      for (let i = 0; i < ORPHANS; i++) {
        writeFileSync(path.join(uploads, bucket, `${now - 900000000 - i}-${hex(3)}-orphan-${i}.bin`), random(1024));
      }
      // Put there by a person in Finder: Instbyte never wrote them, and must leave them alone.
      for (const name of ["我的照片.jpg", "README.txt"]) {
        writeFileSync(path.join(uploads, bucket, name), "not instbyte's");
        made.own.push(path.join(uploads, bucket, name));
      }
    });
  });
}

/* ── code that runs inside the page ───────────────────────────────────────── */

// The page draws its channel list again now and then, so the button is
// looked up by name every time rather than held on to.
const SHOW_CHANNEL = async channel => {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const items = () => document.querySelectorAll("#items .item").length;
  if (!document.getElementById("ch-" + channel)) return { error: `no channel ${channel}` };
  const before = items();
  const started = performance.now();
  document.getElementById("ch-" + channel).click();
  for (let i = 0; i < 400; i++) {
    await pause(25);
    const active = document.getElementById("ch-" + channel)?.classList.contains("active");
    if (active && (items() !== before || i >= 40)) break;
  }
  return { ms: Math.round(performance.now() - started), count: items() };
};

const LOAD_MORE = async times => {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const items = () => document.querySelectorAll("#items .item").length;
  const wrapper = document.getElementById("loadMoreWrapper");
  const out = [];
  for (let i = 0; i < times; i++) {
    if (wrapper.style.display === "none") break;
    const before = items();
    const started = performance.now();
    document.getElementById("loadMoreBtn").click();
    for (let t = 0; t < 200 && items() === before; t++) await pause(25);
    out.push(Math.round(performance.now() - started));
  }
  return { times: out, count: items() };
};

// Types, then waits until the list has stopped changing — which is also how
// long a freeze while drawing lasts. `until` is a saying of the page, as code,
// true only once what was asked for is on show: until it is, the list is not
// taken as settled. The rows of the search before stay on show while the new
// ones are on their way — and look like a list that has stopped.
const SEARCH_TIMED = async (query, until) => {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const items = () => document.querySelectorAll("#items .item").length;
  const box = document.getElementById("search");
  box.value = query;
  const started = performance.now();
  box.dispatchEvent(new Event("input"));
  let last = -1;
  let settled = 0;
  while (performance.now() - started < 40_000) {
    await pause(40);
    const now = items();
    if (now !== last) {
      last = now;
      settled = performance.now();
    } else if ((!until || new Function("return (" + until + ")")()) && (now > 0 ? performance.now() - settled > 300 : performance.now() - started > 2500)) {
      break;
    }
  }
  return { ms: Math.round(performance.now() - started), count: last };
};

const CLEAR_SEARCH = async () => {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const box = document.getElementById("search");
  box.value = "";
  box.dispatchEvent(new Event("input"));
  await pause(900);
  return document.querySelectorAll("#items .item").length;
};

/* ── the round ───────────────────────────────────────────────────────────── */

export async function run() {
  let session = null;
  let home = null;
  diagnose(() => {
    if (!session) return;
    console.log("      app trace:\n        " + (session.trace() || ["(none)"]).join("\n        "));
    console.log("      server.log, the end:\n        " + serverLog(home).split("\n").slice(-6).join("\n        "));
  });

  home = tempHome();
  const dataDir = seedSettings(home, { port: PORT });
  const base = `http://127.0.0.1:${PORT}`;
  const uploads = path.join(dataDir, "uploads");
  const filesIn = () => [...walkFiles(uploads)];
  const mirrors = () => filesIn().filter(file => /\.md$/.test(file)).length;
  const json = (url, options) => httpJson(url, options && { headers: { "Content-Type": "application/json" }, ...options });
  const timed = async (url, options) => {
    const started = Date.now();
    const answer = await json(url, options);
    return { ...answer, ms: Date.now() - started };
  };

  // Whatever goes wrong, the app must not outlive the round: a second launch
  // would find it running and step aside, and every round after this fail.
  try {
    await test("a server lays the empty folder out, and is stopped for the history to arrive", async () => {
      session = await launch({ home });
      equal((await session.running()).port, PORT);
      equal((await session.exit()).code, 0, "clean exit");
      await sleep(300);
    });

    let made = null;
    await test("the history is written: notes, files, orphans, and a few things that are not Instbyte's", async () => {
      made = await seed(dataDir);
      equal(made.notes, NOTES, "notes written");
      equal(made.files, FILES, "files written");
      equal(mirrors(), NOTES - MISSING_MIRRORS, "all but the missing mirrors are on disk from the start");
    });

    await test("the app comes up on it, and brings the folder into line", async () => {
      const started = Date.now();
      await session.start();
      equal((await session.running(90_000)).port, PORT);
      const took = Date.now() - started;
      check(took < 30_000, `up after ${took} ms`);

      // Maintenance runs behind the request path: give it a moment to finish.
      let log = "";
      for (let i = 0; i < 80; i++) {
        log = serverLog(home);
        if (/Removed \d+ orphan file\(s\)/.test(log)) break;
        await sleep(250);
      }
      const summary = log.split("\n").filter(line => /Text mirrors|orphan file/.test(line)).join(" | ");
      check(new RegExp(`Text mirrors: ${MISSING_MIRRORS + STALE_MIRRORS} of ${NOTES} written`).test(log), "the missing and the out-of-date mirrors were rewritten", summary);
      check(new RegExp(`Removed ${ORPHANS} orphan file\\(s\\)`).test(log), "the files that belonged to no item are gone", summary);
      equal(mirrors(), NOTES, "one mirror per note on disk");
      const rewritten = path.join(uploads, made.bucket);
      check(readFileSync(path.join(rewritten, readdirSync(rewritten).find(name => /^instbyte-.*-note-61\.md$/.test(name))), "utf8").includes("note 61"), "a rewritten mirror has the note in it");
      for (const own of made.own) check(existsSync(own), `a file put there by a person is still there: ${path.basename(own)}`);
    });

    const main = session.page("main");
    const inPage = (fn, ...args) => main.eval(`(${fn})(${args.map(arg => JSON.stringify(arg)).join(",")})`, 60_000);
    await main.waitHello(hello => hello.href === `http://localhost:${PORT}/`, 30_000);
    await main.waitFor(`!!document.getElementById("ch-${CHANNEL}")`);
    await main.waitVisible();
    const before = footprint(session.pid);

    await test("the channel lists a page at a time, quickly", async () => {
      const first = await inPage(SHOW_CHANNEL, CHANNEL);
      equal(first.count, PINNED + 10, "the pinned notes and the newest ten unpinned", JSON.stringify(first));
      check(first.ms < 4000, `first page in ${first.ms} ms`);

      const more = await inPage(LOAD_MORE, 3);
      equal(more.count, PINNED + 40, "three more pages", JSON.stringify(more));
      check(more.times.every(ms => ms < 4000), `pages arrived in ${more.times.join(", ")} ms`);
      check(main.worstGap() < 2500, `longest freeze so far: ${main.worstGap()} ms`);
    });

    await test("deep pages and search still work at this size", async () => {
      const first = await json(`${base}/items/${CHANNEL}`);
      const pages = Math.ceil(first.body.total / 10);
      equal(first.body.total, NOTES - PINNED + FILES, "every unpinned item is counted");
      const last = await timed(`${base}/items/${CHANNEL}?page=${pages}`);
      equal(last.status, 200);
      equal(last.body.items.length, 10, `the last full page (number ${pages}) has ten`);
      equal(last.body.hasMore, false, "and knows it is the last");
      const past = await timed(`${base}/items/${CHANNEL}?page=${pages + 1}`);
      equal(past.body.items.length, 0, "past the end: nothing");
      check(last.ms < 3000 && past.ms < 3000, `deep pages answered in ${last.ms} and ${past.ms} ms`);
      const needle = await timed(`${base}/search/${CHANNEL}/needle-${NEEDLE}`);
      equal(needle.status, 200);
      equal(needle.body.length, 1, "the one note with the needle");
      check(needle.ms < 3000, `found in ${needle.ms} ms`);
      equal((await json(`${base}/search/needle-${NEEDLE}`)).body.length, 1, "from everywhere too");
    });

    await test("editing and deleting in it keep the folder in step", async () => {
      const renamed = await timed(`${base}/item/${made.needleId}/title`, { method: "PATCH", body: JSON.stringify({ title: "the one to find" }) });
      equal(renamed.status, 200, JSON.stringify(renamed.body));
      const mirror = filesIn().find(file => new RegExp(`-${made.needleId}-`).test(file));
      const titleLine = mirror ? readFileSync(mirror, "utf8").split("\n").find(line => line.startsWith("title:")) : "(no mirror file for that item)";
      equal(titleLine, 'title: "the one to find"', "the mirror says so too");
      const row = await timed(`${base}/search/${CHANNEL}/report-0.pdf`);
      equal(row.body.length, 1, "a file is found by its name", JSON.stringify(row.body.map(item => item.filename)));
      const stored = path.join(uploads, row.body[0].file_path);
      check(existsSync(stored), "it is on disk");
      const removed = await timed(`${base}/item/${row.body[0].id}?forever=1`, { method: "DELETE" });
      equal(removed.status, 200, JSON.stringify(removed.body));
      check(!existsSync(stored), "and gone with the item");
    });

    await test("search in the window finds one note, without a freeze", async () => {
      const found = await inPage(SEARCH_TIMED, "needle-" + NEEDLE);
      equal(found.count, 1, "one item shown", JSON.stringify(found));
      check(found.ms < 4000, `shown after ${found.ms} ms`);
      check(main.worstGap() < 2500, `longest freeze: ${main.worstGap()} ms`);
    });

    await test("a search that matches almost everything shows the newest hundred, and says so", async () => {
      // Uncut, this was four thousand items — 28 MB — and 35 seconds before the window answered again.
      const answer = await timed(`${base}/search/lorem`);
      equal(answer.body.length, 100, "a hundred rows, not four thousand", JSON.stringify({ rows: answer.body.length, ms: answer.ms }));
      equal(answer.headers.get("x-search-truncated"), "1", "and the header that says so");
      check(answer.ms < 3000, `answered in ${answer.ms} ms`);
      console.log(`   · "lorem" over 4000 notes: ${answer.body.length} rows, ${(JSON.stringify(answer.body).length / 1024).toFixed(0)} KB, in ${answer.ms} ms`);

      // Not settled before the list says it was cut short — which only these results do.
      const over = await inPage(SEARCH_TIMED, "lorem", '!!document.querySelector(".search-truncated")');
      equal(over.count, 100, "drawn: the newest hundred", JSON.stringify(over));
      check(await inPage(() => !!document.querySelector(".search-truncated")), "the list says it was cut short");
      check(over.ms < 4000, `drawn in ${over.ms} ms`);
      check(main.worstGap() < 2500, `longest freeze: ${main.worstGap()} ms`);
      check(main.alive(), "the page still beats");

      // A query with few hits is not cut, and does not claim to be.
      const few = await timed(`${base}/search/needle-${NEEDLE}`);
      equal(few.headers.get("x-search-truncated"), null, "no header when nothing was left out");
      await inPage(CLEAR_SEARCH);
    });

    await test("clearing the channel is quick, and keeps what is pinned and what is not Instbyte's", async () => {
      // How long the server stops answering while it is at it.
      let worst = 0;
      let watching = true;
      const watch = (async () => {
        while (watching) {
          const started = Date.now();
          await json(`${base}/health`, { signal: AbortSignal.timeout(20_000) }).catch(() => {});
          worst = Math.max(worst, Date.now() - started);
          await sleep(100);
        }
      })();
      await sleep(150);
      const cleared = await timed(`${base}/channels/${CHANNEL}/clear`, { method: "POST" });
      watching = false;
      await watch;
      equal(cleared.status, 200, JSON.stringify(cleared.body));
      equal(cleared.body.cleared, NOTES - PINNED + FILES - 1, "everything but the pinned notes and the deleted file", JSON.stringify(cleared.body));
      check(cleared.ms < 8000, `cleared in ${cleared.ms} ms`);
      // Uncut, this was six seconds of a server that answered nobody.
      check(worst < 1500, `longest the server went quiet: ${worst} ms`);

      equal((await json(`${base}/items/${CHANNEL}`)).body.items.length, PINNED, "the pinned notes remain");
      equal(mirrors(), PINNED, "so do their mirrors, and only those");
      const left = filesIn().map(file => path.relative(uploads, file));
      equal(left.filter(file => /report-\d+/.test(file)).length, 0, "the files went with their items");
      for (const own of made.own) check(existsSync(own), `a file put there by a person is still there: ${path.basename(own)}`);
    });

    await test("the window follows, and is none the worse", async () => {
      await inPage(SHOW_CHANNEL, "general");
      await inPage(SHOW_CHANNEL, CHANNEL);
      equal(await inPage(() => document.querySelectorAll("#items .item").length), PINNED, "the channel now shows only the pinned notes");
      check(main.alive(), "the page still beats");
      check(main.worstGap() < 5000, `longest freeze of the whole round: ${main.worstGap()} ms`);
      const after = footprint(session.pid);
      console.log(`   · memory — app ${before.app} → ${after.app} MB, server ${before.sidecar} → ${after.sidecar} MB, WebKit ${before.webkit} → ${after.webkit} MB`);
      check(after.webkit - before.webkit < 1500, `WebKit grew by ${after.webkit - before.webkit} MB`);
      check(after.sidecar - before.sidecar < 800, `the server grew by ${after.sidecar - before.sidecar} MB`);
      equal((await session.status()).state, "running", "the server is still running");
      const errors = session.controller.lines.filter(line => ["window.onerror", "unhandledrejection"].includes(line.level));
      equal(errors.length, 0, "no uncaught error in the page: " + errors.map(line => `[${line.level}] ${line.text.slice(0, 160)}`).join(" | "));
      equal(crashReports(), [], "no crash report");
      equal((await session.exit()).code, 0, "clean exit at the end");
    });
  } finally {
    await session?.dispose();
  }
}
