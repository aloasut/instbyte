/**
 * desktop/test/timeline.mjs
 *
 * The timeline beside the list, and rows of one line — the web UI in the real
 * app window (WebKit). Notes are put on thirty-three days across a year and a
 * half: the timeline lists those days under their months, an entry brings its
 * whole day into the list, and while the live list is scrolled the day on top
 * of the window is the one marked — the timeline scrolls along to keep it in
 * view. A row is one line until a click unfolds the whole note; a click
 * anywhere else folds it. A copy is the Copy button, a click on the unfolded
 * note, or ⌘C — and gives the text exactly as it was shared.
 */

import { createRequire } from "node:module";
import path from "node:path";
import {
  check,
  diagnose,
  equal,
  launch,
  seedSettings,
  sleep,
  tempHome,
  test,
  writeFileSync,
} from "./harness.mjs";

const require = createRequire(import.meta.url);
const sqlite3 = require("sqlite3");

const PORT = 38172;
const CHANNEL = "general";
const OTHER = "设计稿";

/* ── what is shared, and when ────────────────────────────────────────────── */

const LONG = "first line of a long note\nsecond line\nthird line";
// Days before "three days ago": one note on each, so that the timeline runs
// on for longer than the window is high.
const DAYS = [5, 9, 12, 16, 20, 24, 28, 33, 37, 40, 45, 52, 60, 70, 85, 100, 115, 130, 150, 170, 190, 210, 240, 270, 300, 330, 365, 400, 450, 500];
// [days ago, content], in the order they are shared
const NOTES = [
  ...Array.from({ length: 12 }, (_, i) => [0, i ? `today ${i + 1}` : LONG]),
  [1, "yesterday 1"], [1, "yesterday 2"],
  [3, "three days ago 1"], [3, "three days ago 2"],
  ...DAYS.map((days, i) => [days, `older ${i + 1}`]),
];
const at = (daysAgo, hour, minute) => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, minute);
};
const keyOf = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

// Every day the notes fall on, newest first, with how many each holds.
const daysOf = list => {
  const count = new Map();
  for (const note of list) count.set(note.day, (count.get(note.day) || 0) + 1);
  return [...count].map(([day, n]) => ({ day, n })).sort((a, b) => (a.day < b.day ? 1 : -1));
};

// `check` with what was seen, for when it fails.
const that = (condition, message, seen) =>
  check(condition, seen === undefined ? message : `${message} — ${typeof seen === "string" ? seen : JSON.stringify(seen)}`);

/* ── code that runs inside the page ───────────────────────────────────────── */
/* Sent as text, so none of it may close over anything here. */

// The rows of the list as they are drawn.
const ROWS = () => [...document.querySelectorAll("#items > .item")].map(el => ({
  id: Number(el.dataset.itemId),
  day: el.dataset.day,
  pinned: el.classList.contains("pinned"),
  when: el.querySelector(".when").textContent,
  line: el.querySelector(".item-line").textContent,
  height: Math.round(el.getBoundingClientRect().height),
  open: el.classList.contains("expanded"),
  built: el.querySelector(".item-body").childElementCount,
  shown: getComputedStyle(el.querySelector(".item-body")).display !== "none",
  body: el.querySelector(".item-body").textContent,
}));

const TIMELINE = () => [...document.querySelectorAll("#tlList .tl-entry")].map(el => ({
  day: el.dataset.day,
  label: el.querySelector(".tl-label").textContent,
  count: Number(el.querySelector(".tl-count").textContent),
  marked: el.classList.contains("active"),
  bar: el.querySelector(".tl-bar > span").style.width,
}));

const MONTHS = () => [...document.querySelectorAll("#tlList .tl-month")].map(el => ({
  month: el.dataset.month,
  name: el.querySelector(".tl-month-name").textContent,
  folded: el.classList.contains("folded"),
  days: [...el.nextElementSibling.querySelectorAll(".tl-entry")].map(entry => entry.dataset.day),
  visible: !!el.nextElementSibling.querySelector(".tl-entry")?.offsetParent,
}));

// How many lines the body of the open row is drawn on: one box per line.
const LINES = () => {
  const body = document.querySelector("#items .item.expanded .item-body");
  const text = body && body.querySelector(".item-text, .markdown-body");
  if (!text) return 0;
  const line = parseFloat(getComputedStyle(text).lineHeight) || 20;
  const range = document.createRange();
  range.selectNodeContents(text);
  return new Set([...range.getClientRects()].filter(rect => rect.height < line * 1.8).map(rect => Math.round(rect.top))).size;
};

// The view as it stands, with its rows. ROWS is written into it: sent to the
// page as text, a function has nothing else of this file to call on.
const VIEW = new Function(`return () => ({
  mode: view.mode,
  day: view.day,
  rows: (${ROWS})(),
  rangeHidden: document.getElementById("rangeBar").hidden,
  range: document.getElementById("rangeText").textContent,
  more: document.getElementById("loadMoreWrapper").style.display,
  marked: [...document.querySelectorAll("#tlList .tl-entry.active")].map(entry => entry.dataset.day),
  scrollY: Math.round(window.scrollY),
  drawer: document.getElementById("timeline").classList.contains("open"),
})`)();

// Every page of the live list, so that it can be scrolled a long way.
const WHOLE_LIST = async () => {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const count = () => document.querySelectorAll("#items > .item").length;
  const more = () => document.getElementById("loadMoreWrapper").style.display !== "none";
  for (let i = 0; i < 12 && more(); i++) {
    const before = count();
    document.getElementById("loadMoreBtn").click();
    for (let t = 0; t < 60 && count() === before && more(); t++) await pause(50);
    await pause(200);
  }
  return count();
};

// Where the timeline stands: what is marked, whether it is in view, and how
// far the timeline itself is scrolled.
const MARKED = () => {
  const list = document.getElementById("tlList");
  const box = list.getBoundingClientRect();
  const active = [...list.querySelectorAll(".tl-entry.active")].map(entry => {
    const rect = entry.getBoundingClientRect();
    return { day: entry.dataset.day, inView: rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1 };
  });
  return { active, listScroll: Math.round(list.scrollTop) };
};

// The row drawn on top of the window, and how much of it shows: a row of
// which only a sliver is left under the header is not the day on show.
const ROW_ON_TOP = () => {
  const top = document.querySelector(".topbar").getBoundingClientRect().bottom;
  const rows = [...document.querySelectorAll("#items > .item:not(.pinned)")].filter(el => el.getBoundingClientRect().bottom > top + 24);
  const first = rows[0];
  return { day: first.dataset.day, shown: Math.round(first.getBoundingClientRect().bottom - top), next: rows[1] ? rows[1].dataset.day : null };
};

// Scroll the list so that the first row of a day comes to lie under the header.
const SCROLL_TO = day => new Promise(resolve => {
  const top = document.querySelector(".topbar").getBoundingClientRect().bottom;
  const row = [...document.querySelectorAll("#items > .item:not(.pinned)")].find(el => el.dataset.day === day);
  window.scrollTo(0, window.scrollY + row.getBoundingClientRect().top - top - 12);
  setTimeout(() => resolve(Math.round(window.scrollY)), 450);
});

const TO_TOP = () => new Promise(resolve => { window.scrollTo(0, 0); setTimeout(resolve, 450); });

const TO_BOTTOM = () => new Promise(resolve => { window.scrollTo(0, document.documentElement.scrollHeight); setTimeout(resolve, 450); });

export async function run() {
  let session = null;
  diagnose(() => {
    if (!session) return;
    console.log("      app trace:\n        " + (session.trace().slice(-12).join("\n        ") || "(nothing printed)"));
    const errors = session.controller.lines.filter(line => ["error", "window.onerror", "unhandledrejection"].includes(line.level));
    if (errors.length) console.log("      page errors:\n        " + errors.map(line => `[${line.label}] ${String(line.text).slice(0, 160)}`).join("\n        "));
    if (session.child.exitCode !== null || session.child.signalCode) console.log("      the app exited: " + JSON.stringify({ code: session.child.exitCode, signal: session.child.signalCode }));
  });

  const home = tempHome();
  const dataDir = seedSettings(home, { port: PORT });
  // Notes go on days months back: the server is told to keep them.
  writeFileSync(path.join(dataDir, "instbyte.config.json"), JSON.stringify({ storage: { retention: "never" } }, null, 2));
  const base = `http://127.0.0.1:${PORT}`;
  session = await launch({ home });
  const main = session.page("main");
  const inPage = (fn, ...args) => main.eval(`(${fn})(${args.map(arg => JSON.stringify(arg)).join(",")})`, 40_000);

  // What the seeding leaves behind, for the tests that follow it.
  let plan = [];
  let days = [];
  let longId = 0;
  let pinned = null;

  try {
    await test("the app is up with the web UI in its window", async () => {
      equal((await session.running(45_000)).port, PORT);
      await main.waitHello(hello => hello.href === `http://localhost:${PORT}/`, 30_000);
      await main.waitFor(`!!document.getElementById("msg") && typeof jumpTo === "function" && typeof view === "object"`);
      await main.waitVisible();
    });

    await test("notes on thirty-three days across a year and a half are on the app's server", async () => {
      const post = async (url, body) => {
        const res = await fetch(base + url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        if (!res.ok) throw new Error(`${url}: ${res.status} ${(await res.text()).slice(0, 120)}`);
        return res.json();
      };
      await post("/channels", { name: OTHER }).catch(error => { if (!/: 400/.test(error.message)) throw error; });
      for (const [index, [daysAgo, content]] of NOTES.entries()) {
        const { id } = await post("/text", { content, channel: CHANNEL, uploader: index % 3 ? "Ann" : "Bob" });
        // Later in NOTES is earlier on the day: the long note, shared first, is the newest.
        const date = at(daysAgo, 20 - (index % 12), 59 - ((index * 7) % 60));
        plan.push({ id, content, at: date.getTime(), day: keyOf(date) });
      }
      const other = await post("/text", { content: "older 10, in another channel", channel: OTHER, uploader: "Bob" });
      longId = plan[0].id;
      pinned = plan.find(note => note.content === "older 10");

      // The server stamps a note with the moment it arrived: each is moved to
      // its own day in the database, then one of them is pinned.
      await new Promise((resolve, reject) => {
        const db = new sqlite3.Database(path.join(dataDir, "db.sqlite"));
        db.serialize(() => {
          db.run("BEGIN");
          for (const note of plan) db.run("UPDATE items SET created_at=? WHERE id=?", [note.at, note.id]);
          db.run("UPDATE items SET created_at=? WHERE id=?", [at(1, 20, 5).getTime(), other.id]);
          db.run("COMMIT", error => db.close(() => (error ? reject(error) : resolve())));
        });
      });
      await fetch(`${base}/pin/${pinned.id}`, { method: "POST" });
      days = daysOf(plan);
      equal(days.length, 3 + DAYS.length, "a day for every one that has a note");

      await main.eval(`Promise.all([load(), loadTimeline()])`, 20_000);
      await sleep(300);
      equal(await main.eval(`document.querySelectorAll("#items > .item").length`), 11, "the pinned note and a page of ten are on the page");
      const counted = await (await fetch(`${base}/timeline/${CHANNEL}`)).json();
      equal(counted.days.length, days.length, "and the server counts those days");
      equal(counted.total, NOTES.length, "with every note");
    });

    const [today, , threeDays] = days.map(entry => entry.day);
    const oldest = days[days.length - 1].day;

    await test("the timeline lists every day that has items, newest first, under its month", async () => {
      const timeline = await inPage(TIMELINE);
      equal(timeline[0].day, "", "the first entry is not a day");
      equal(timeline[0].label, "Latest", "it is the way back to the newest");
      equal(timeline[0].count, NOTES.length, "with everything the channel holds");
      equal(timeline[0].marked, false, "and is not the one marked: the list is on today");
      equal(timeline.slice(1).map(entry => entry.day), days.map(entry => entry.day), "one entry per day, newest first");
      equal(timeline.slice(1).map(entry => entry.count), days.map(entry => entry.n), "each with what its day holds");
      check(timeline.slice(1).every(entry => entry.label), "each day is named: " + timeline.slice(1, 4).map(entry => entry.label).join(", "));
      equal(timeline.filter(entry => entry.marked).map(entry => entry.day), [today], "today's entry is the one marked while the list is at its top");

      // A bar for how full the day is, next to the fullest.
      const widths = timeline.slice(1).map(entry => parseFloat(entry.bar));
      const byCount = new Map(days.map((entry, i) => [entry.n, widths[i]]));
      const ladder = [...byCount].sort((a, b) => b[0] - a[0]);
      that(ladder[0][1] === 100 && new Set(ladder.map(([, width]) => width)).size === ladder.length && ladder.every(([, width], i) => i === 0 || width < ladder[i - 1][1]),
        "the fullest day fills its bar, and a day with less in it has a shorter one", timeline.slice(1, 6).map(entry => `${entry.count}:${entry.bar}`).join(" "));

      const months = await inPage(MONTHS);
      const wanted = [...new Set(days.map(entry => entry.day.slice(0, 7)))];
      equal(months.map(entry => entry.month), wanted, "a heading per month, newest first");
      check(months.every(entry => entry.name), "each month is named: " + months.map(entry => entry.name).join(", "));
      equal(months.flatMap(entry => entry.days), days.map(entry => entry.day), "every day under its month");
      check(months.length >= 3 && months.length < days.length, `months with nothing in them are left out: ${months.length} headings for ${days.length} days`);
    });

    await test("a pinned note from another day is on top, and does not make that day the one on show", async () => {
      const rows = await inPage(ROWS);
      equal(rows.length, 11, "the pinned note and a page of ten");
      check(rows[0].pinned && rows[0].day === pinned.day, "the pinned note comes first, with its own day", { day: rows[0].day, when: rows[0].when, line: rows[0].line });
      check(rows[0].height <= 44, `its day is written short enough for the row to stay one line (${rows[0].height}px, "${rows[0].when}")`);
      equal((await inPage(MARKED)).active.map(entry => entry.day), [today], "today is still the day on show");
      check(rows.slice(1).every(row => row.day === today || row.day < today), "then the newest, this day's first");
    });

    await test("a row is one line — the first of the note — until a click unfolds the whole of it", async () => {
      const folded = await inPage(ROWS);
      check(folded.every(row => !row.open && !row.shown && row.built === 0 && row.height <= 44), "every row is one line, and nothing of any note is laid out yet", folded.slice(0, 3).map(row => row.height));
      const row = folded.find(entry => entry.id === longId);
      equal(row.line, "first line of a long note", "a folded row shows the first line of its note");

      await inPage(id => document.querySelector(`#items .item[data-item-id="${id}"] .item-line`).click(), longId);
      const open = (await inPage(ROWS)).find(entry => entry.id === longId);
      check(open.open && open.shown && open.built >= 1, "a click on the line unfolds the row", { open: open.open, shown: open.shown, built: open.built });
      equal(open.body, LONG, "with the whole note, its line breaks kept");
      equal(await inPage(LINES), 3, "drawn on three lines");
      check(open.height > 3 * 20, `and taller than one line: ${open.height}px`);
      equal(await main.eval(`document.querySelector('#items .item[data-item-id="${longId}"] .left').title`), "Click to copy", "the unfolded note says what a click on it does now");
      equal((await inPage(ROWS)).filter(entry => entry.open).length, 1, "the other rows stay folded");

      // A click anywhere else folds it.
      await inPage(() => document.body.click());
      const shut = (await inPage(ROWS)).find(entry => entry.id === longId);
      check(!shut.open && !shut.shown && shut.height <= 44 && shut.line === "first line of a long note", "a click anywhere else folds it again", { open: shut.open, shown: shut.shown, height: shut.height });
      equal(await main.eval(`document.querySelector('#items .item[data-item-id="${longId}"] .left').title`), "Click to expand", "and a click is to unfold again");
    });

    await test("one row is unfolded at a time", async () => {
      const [first, second] = [plan[1].id, plan[2].id];
      const open = id => inPage(id => document.querySelector(`#items .item[data-item-id="${id}"] .item-line`).click(), id);
      const openNow = () => main.eval(`[...document.querySelectorAll("#items .item.expanded")].map(el => Number(el.dataset.itemId))`);
      await open(first);
      equal(await openNow(), [first], "the first is unfolded");
      await open(second);
      equal(await openNow(), [second], "unfolding another folds it");

      // The row's own buttons do not fold it; Escape does.
      await inPage(id => document.querySelector(`#items .item[data-item-id="${id}"] [data-copy]`).click(), second);
      equal(await openNow(), [second], "a click on a button inside the open row leaves it open");
      await main.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      equal(await openNow(), [], "Escape folds it");

      // With the keyboard: Enter on the row that has the focus unfolds it,
      // and Space folds it.
      const press = (id, key) => inPage((id, key) => {
        const row = document.querySelector(`#items .item[data-item-id="${id}"]`);
        row.focus();
        row.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      }, id, key).then(openNow);
      equal(await press(first, "Enter"), [first], "Enter unfolds the row that has the focus");
      equal(await press(first, " "), [], "Space folds it again");
    });

    await test("a copy gives the note as it was shared — by the button, by a click on the open note, by ⌘C", async () => {
      const byButton = await inPage(id => new Promise(resolve => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: text => { window.__copied = text; return Promise.resolve(); } } });
        window.__copied = null;
        const item = document.querySelector(`#items .item[data-item-id="${id}"]`);
        item.querySelector("[data-copy]").click();
        setTimeout(() => resolve({ text: window.__copied, flashed: item.querySelector(".left").classList.contains("flash"), folded: !item.classList.contains("expanded") }), 150);
      }), longId);
      that(byButton.text === LONG && byButton.flashed && byButton.folded, "the Copy button copies the whole note, folded as the row is", byButton);

      const byClick = await inPage(id => new Promise(resolve => {
        window.__copied = null;
        const item = document.querySelector(`#items .item[data-item-id="${id}"]`);
        expandItem(item);
        window.getSelection().removeAllRanges();
        item.querySelector(".item-body .item-text").click();
        setTimeout(() => resolve(window.__copied), 150);
      }), longId);
      equal(byClick, LONG, "a click on the open note copies it");

      // ⌘C, as the page hears it: a copy event with nothing selected.
      const byKey = await inPage(id => new Promise(resolve => {
        window.__copied = null;
        const item = document.querySelector(`#items .item[data-item-id="${id}"]`);
        expandItem(item);
        document.activeElement.blur();
        const event = new Event("copy", { cancelable: true });
        Object.defineProperty(event, "clipboardData", { value: { setData: (type, text) => { window.__copied = text; } } });
        document.dispatchEvent(event);
        setTimeout(() => resolve(window.__copied), 50);
      }), longId);
      equal(byKey, LONG, "⌘C with nothing selected copies the open note");

      // …not while something is selected, or the keyboard is in a field of
      // its own: that copy is the browser's to make.
      const left = await inPage(id => new Promise(resolve => {
        const item = document.querySelector(`#items .item[data-item-id="${id}"]`);
        expandItem(item);
        const copy = () => {
          window.__copied = "the browser's";
          const event = new Event("copy", { cancelable: true });
          Object.defineProperty(event, "clipboardData", { value: { setData: (type, text) => { window.__copied = text; } } });
          document.dispatchEvent(event);
          return window.__copied;
        };
        const selection = window.getSelection();
        selection.selectAllChildren(document.getElementById("items"));
        const withSelection = copy();
        selection.removeAllRanges();
        const box = document.getElementById("msg");
        box.focus();
        const inTheBox = copy();
        box.blur();
        setTimeout(() => resolve([withSelection, inTheBox]), 50);
      }), longId);
      equal(left, ["the browser's", "the browser's"], "a copy of a selection, or from the message box, is left alone");
      await inPage(() => document.body.click());
    });

    await test("a day on the timeline comes into the list whole, with the way back", async () => {
      const pick = async day => {
        await inPage(day => document.querySelector(`#tlList .tl-entry[data-day="${day}"]`).click(), day);
        const count = days.find(entry => entry.day === day).n;
        await main.waitFor(`view.mode === "day" && document.querySelectorAll("#items > .item").length === ${count} && !document.getElementById("rangeBar").hidden`, 10_000);
        await sleep(200);
        return inPage(VIEW);
      };

      const whole = await pick(today);
      equal(whole.rows.map(row => row.id), plan.filter(note => note.day === today).map(note => note.id), "the day's twelve, newest first");
      check(whole.rows.every(row => /^\d{1,2}:\d{2}/.test(row.when)), "each with the time it came, not its day: " + whole.rows.slice(0, 3).map(row => row.when).join(", "));
      check(whole.range.endsWith("12 items"), "the line above the list says which day and how much: " + whole.range);
      equal(whole.more, "none", "there is nothing further to load");
      equal(whole.marked, [today], "that day is the one marked");
      equal(whole.scrollY, 0, "the list is read from its top");
      equal(whole.drawer, false, "no drawer is left open");

      const only = await pick(pinned.day);
      equal(only.rows.map(row => row.id), [pinned.id], "a day with the pinned note in it shows that note");

      const one = await pick(oldest);
      check(one.range.endsWith("1 item"), "one item, not one items: " + one.range);

      await inPage(() => document.querySelector("#rangeBar .range-back").click());
      await main.waitFor(`view.mode === "live" && document.querySelectorAll("#items > .item").length === 11 && document.getElementById("rangeBar").hidden`, 10_000);
      equal(await main.eval(`document.getElementById("loadMoreWrapper").style.display`), "block", "the way back returns to the list that loads more");
      equal((await inPage(TIMELINE)).filter(entry => entry.marked).map(entry => entry.day), [today], "with today marked again");
    });

    await test("while the live list is scrolled, the day on top of the window is the one marked", async () => {
      equal(await inPage(WHOLE_LIST), NOTES.length, "the whole list is on the page");

      await inPage(SCROLL_TO, threeDays);
      const onThree = await inPage(MARKED);
      equal(onThree.active.map(entry => entry.day), [threeDays], "three days ago on top: that day is marked");
      equal(onThree.active[0].inView, true, "and in view on the timeline");

      // Far down, the timeline has to scroll along to keep the day in view.
      await inPage(TO_BOTTOM);
      const onFar = await inPage(MARKED);
      const onTop = await inPage(ROW_ON_TOP);
      const daysOnTop = onTop.shown >= 30 ? [onTop.day] : [onTop.day, onTop.next].filter(Boolean);
      that(onFar.active.length === 1 && daysOnTop.includes(onFar.active[0].day), "a day far down: the row drawn on top of the window is of the day marked", { marked: onFar.active, onTop });
      that(onFar.active[0].inView && onFar.listScroll > 0, "the timeline scrolled along to keep it in view", onFar);

      await inPage(TO_TOP);
      const home = await inPage(MARKED);
      equal(home.active.map(entry => entry.day), [today], "back at the top: today");
      equal(home.listScroll, 0, "and the timeline back at its top");
    });

    await test("a month folds away, and comes back", async () => {
      // The first month on the timeline that is not this one.
      const month = days.find(entry => entry.day.slice(0, 7) !== today.slice(0, 7)).day.slice(0, 7);
      const press = () => inPage(month => document.querySelector(`#tlList .tl-month[data-month="${month}"]`).click(), month);
      check(month !== today.slice(0, 7), `the month folded is another one than this: ${month}`);
      await press();
      const folded = (await inPage(MONTHS)).find(entry => entry.month === month);
      that(folded.folded && !folded.visible, "pressed: the month's days are folded away", folded);
      check((await inPage(MONTHS)).filter(entry => entry.month !== month).every(entry => entry.visible), "the other months' days are still there");
      equal(await main.eval(`[...document.querySelectorAll("#tlList .tl-entry")].filter(entry => entry.offsetParent).length`), days.length + 1 - folded.days.length, "one entry fewer on show per folded day");
      await press();
      equal((await inPage(MONTHS)).filter(entry => !entry.visible).length, 0, "pressed again: they are back");
      equal((await inPage(TIMELINE)).filter(entry => entry.marked).map(entry => entry.day), [today], "and today is still the one marked");
    });

    await test("a search shows every channel's finds, and no day on show", async () => {
      await inPage(day => document.querySelector(`#tlList .tl-entry[data-day="${day}"]`).click(), threeDays);
      await main.waitFor(`view.mode === "day" && !document.getElementById("rangeBar").hidden`, 10_000);

      const search = value => inPage(value => {
        const box = document.getElementById("search");
        box.value = value;
        box.dispatchEvent(new Event("input", { bubbles: true }));
      }, value);

      await search("older 10");
      await main.waitFor(`document.querySelectorAll("#items .search-group").length === 2 && document.querySelectorAll("#items .item").length === 2`, 10_000);
      await sleep(200);
      const found = await inPage(VIEW);
      const groups = await main.eval(`[...document.querySelectorAll("#items .search-heading")].map(el => el.textContent + ":" + el.parentElement.querySelectorAll(".item").length).sort()`);
      equal(groups, ["general:1", `${OTHER}:1`].sort(), "grouped by channel, each group named");
      check(found.rows.every(row => !row.open && row.height <= 44), "rows of one line here too");
      that(found.rangeHidden && found.marked.length === 0, "no day is on show while the search is", { rangeHidden: found.rangeHidden, marked: found.marked });
      check(!found.rows.some(row => row.pinned), "the pinned note is among the finds by its day, not lifted out of them");

      await search("zzz-no-such-note");
      await main.waitFor(`!!document.querySelector("#items .empty-state")`, 10_000);
      equal(await main.eval(`document.querySelector("#items").innerText.trim()`), "No results", "said in the list");

      // Let go, the day that was on show is back.
      await search("");
      await main.waitFor(`view.mode === "day" && document.querySelectorAll("#items > .item").length === ${days.find(entry => entry.day === threeDays).n} && !document.getElementById("rangeBar").hidden`, 10_000);
      equal((await inPage(VIEW)).marked, [threeDays], "and marked on the timeline");
    });

    await test("the window is none the worse", async () => {
      check(main.alive(), "the page still beats");
      check(main.worstGap() < 5000, `longest freeze of the whole round: ${main.worstGap()} ms`);
      equal((await session.status()).state, "running", "the server is still running");
      check(session.child.exitCode === null, "the app did not exit");
      const errors = session.controller.lines.filter(line => ["window.onerror", "unhandledrejection"].includes(line.level));
      equal(errors.length, 0, "no uncaught error in the page: " + errors.map(line => `[${line.level}] ${line.text.slice(0, 160)}`).join(" | "));
    });
  } finally {
    await session.dispose();
  }
}