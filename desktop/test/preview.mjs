/**
 * desktop/test/preview.mjs
 *
 * The web UI inside the real app window — WebKit, the engine the app ships
 * with — shown the files and notes from fixtures.mjs: a 400-megapixel picture,
 * a file whose header lies, text in other encodings, notes with markup in
 * them, notes far past the size a page likes to lay out, every preview button
 * there is.
 *
 * The page is driven through the test hook of the debug build. What is
 * checked is what a crash would look like from the outside: the page keeps
 * its heartbeat, its main thread is never blocked for long, the WebKit
 * processes do not balloon, no crash report is written, and the content came
 * out right.
 */

import path from "node:path";
import {
  ROOT,
  check,
  diagnose,
  equal,
  existsSync,
  footprint,
  crashReports,
  launch,
  seedSettings,
  sleep,
  tempHome,
  test,
} from "./harness.mjs";
import { NOTES, ensureChannel, makeFixtures, seed } from "./fixtures.mjs";

const PORT = 38140;

/* ── code that runs inside the page ───────────────────────────────────────── */
/* Sent as text, so none of it may close over anything here. */

const SHOW_ALL = async channel => {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const button = document.getElementById("ch-" + channel);
  if (!button) return { error: `no channel ${channel}` };
  const started = performance.now();
  const items = () => document.querySelectorAll("#items .item").length;
  const shownBefore = items();
  button.click();
  // The old channel stays on screen until the new one has been fetched: the
  // count changes, or the new channel turns out to be empty.
  for (let i = 0; i < 200; i++) {
    await pause(50);
    const switched = document.getElementById("ch-" + channel).classList.contains("active")
      && (items() !== shownBefore || !!document.querySelector("#items .empty-state"));
    if (switched && i >= 10) break;
  }
  for (let i = 0; i < 12; i++) {
    const before = items();
    if (document.getElementById("loadMoreWrapper").style.display === "none") break;
    document.getElementById("loadMoreBtn").click();
    for (let t = 0; t < 120 && items() === before; t++) await pause(50);
    if (items() === before) break;
  }
  return { ms: Math.round(performance.now() - started), count: items() };
};

// Every item with the whole of its content laid out — as a row has it once
// it is unfolded.
const SUMMARISE = () =>
  [...document.querySelectorAll("#items .item")].map(el => {
    const left = el.querySelector(".left");
    const content = fillBody(el).firstElementChild;
    const body = content && (content.matches(".item-text-large, .markdown-body, a") ? content : content.querySelector(".item-text") || content);
    return {
      id: Number(el.dataset.itemId),
      type: left.dataset.type,
      name: left._name,
      shown: left.querySelector("a") ? left.querySelector("a").textContent : "",
      uploader: el.querySelector(".uploader").textContent,
      value: left._value,
      preview: !!document.getElementById("prevbtn-" + el.dataset.itemId),
      kind: body ? body.className || body.tagName.toLowerCase() : "(none)",
      text: body ? body.textContent : "",
    };
  });

// Every picture that is a file of its own, once: the size it decodes to, or
// "fallback" where the browser could make nothing of it and a glyph stands in.
const PICTURES = async () => {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const out = [];
  const items = [...document.querySelectorAll("#items .item")].filter(el => {
    const left = el.querySelector(".left");
    return left && left.dataset.type === "file" && /\.(jpe?g|png|gif)$/i.test(left._name || "");
  });
  for (const item of items) {
    item.scrollIntoView({ block: "center" });
    const img = item.querySelector(".item-thumb img");
    if (img) {
      await Promise.race([new Promise(resolve => { img.onload = resolve; img.onerror = resolve; if (img.complete) resolve(); }), pause(6000)]);
    }
    await pause(120);
    const now = item.querySelector(".item-thumb img");
    out.push({
      name: item.querySelector(".left")._name,
      result: now ? `${now.naturalWidth}x${now.naturalHeight}` : "fallback",
    });
  }
  return out;
};

const OPEN_PREVIEW = async id => {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const button = document.getElementById("prevbtn-" + id);
  if (!button) return { tag: "(no preview button)" };
  const item = button.closest(".item");
  item.scrollIntoView({ block: "center" });
  const started = performance.now();
  button.click();
  const panel = document.getElementById("preview-" + id);
  const pending = () => !panel.firstElementChild || panel.firstElementChild.className === "preview-loading";
  for (let i = 0; i < 400 && pending(); i++) await pause(25);
  await pause(900);
  const el = panel.firstElementChild;
  const out = {
    ms: Math.round(performance.now() - started) - 900,
    tag: el ? el.tagName.toLowerCase() : "(empty)",
    cls: el ? String(el.className) : "",
    text: panel.textContent.replace(/\s+/g, " ").trim().slice(0, 120),
    chars: panel.textContent.length,
    highlighted: !!panel.querySelector("code[class*=highlighted]"),
  };
  button.click(); // closed again: one viewer at a time, as a person would
  return out;
};

const PREVIEW_TEXT = id => document.getElementById("preview-" + id).textContent;

const COPY = id =>
  new Promise(resolve => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: text => { window.__copied = text; return Promise.resolve(); } },
    });
    const item = document.querySelector(`.item[data-item-id="${id}"]`);
    const left = item.querySelector(".left");
    // The Copy button: a click on a folded row unfolds it now.
    item.querySelector("[data-copy]").click();
    setTimeout(() => resolve({ text: window.__copied, flashed: left.classList.contains("flash") }), 80);
  });

const SHOW_LARGE = id => {
  const box = document.querySelector(`.item[data-item-id="${id}"] .item-text-large`);
  if (!box) return null;
  const started = performance.now();
  box.querySelector("button").click();
  const body = document.querySelector(`.item[data-item-id="${id}"] .item-text`);
  return { ms: Math.round(performance.now() - started), length: body ? body.textContent.length : -1 };
};

const SEARCH = async query => {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const box = document.getElementById("search");
  box.value = query;
  box.dispatchEvent(new Event("input"));
  await pause(900);
  return document.querySelectorAll("#items .item").length;
};

const XSS = () => window.__xss || 0;

/* ── the round ───────────────────────────────────────────────────────────── */

export async function run() {
  let session = null;
  let home = null;
  diagnose(() => {
    if (!session) return;
    const errors = session.controller.lines.filter(line => ["error", "window.onerror", "unhandledrejection"].includes(line.level));
    if (errors.length) console.log("      page errors:\n        " + errors.map(line => `[${line.label}] ${String(line.text).slice(0, 160)}`).join("\n        "));
    if (session.child.exitCode !== null || session.child.signalCode) console.log("      the app exited: " + JSON.stringify({ code: session.child.exitCode, signal: session.child.signalCode }));
  });

  home = tempHome();
  const dataDir = seedSettings(home, { port: PORT });
  const base = `http://127.0.0.1:${PORT}`;
  session = await launch({ home });
  const main = session.page("main");
  const inPage = (fn, ...args) => main.eval(`(${fn})(${args.map(arg => JSON.stringify(arg)).join(",")})`, 40_000);

  try {
    await test("the app is up, serving on the port it was given", async () => {
      const status = await session.running(45_000);
      equal(status.port, PORT);
      await main.waitHello(hello => hello.href === `http://localhost:${PORT}/`, 30_000);
      await main.waitFor(`!!document.getElementById("items") && typeof DOMPurify === "function"`);
      await main.waitVisible();
      check(existsSync(path.join(dataDir, "db.sqlite")), "the database is in the chosen folder");
    });

    const dir = path.join(home, "fixtures");
    const names = makeFixtures(dir);
    for (const name of ["lab-mix", "lab-text", "设计稿"]) await ensureChannel(base, name);
    const mix = await seed(base, "lab-mix", dir);
    const text = await seed(base, "lab-text", null);
    const everything = [...mix.files, ...mix.notes, ...mix.big, ...text.notes, ...text.big];
    const refused = everything.filter(entry => entry.status !== 200);
    equal(refused.length, 0, `${names.length} files and ${NOTES.length + 6} notes put on the app's server`, JSON.stringify(refused));

    await test("notes are shown as typed, and nothing in them runs", async () => {
      const shown = await inPage(SHOW_ALL, "lab-text");
      equal(shown.count, 14, "every note is on the page", JSON.stringify(shown));
      check(shown.ms < 5000, `and they came up in ${shown.ms} ms`);

      const items = await inPage(SUMMARISE);
      const byName = {};
      for (const note of NOTES) {
        const hit = items.find(item => item.value === note.content);
        if (hit) byName[note.name] = hit;
      }
      equal(Object.keys(byName).length, NOTES.length, "every note found in the page");
      equal(await inPage(XSS), 0, "window.__xss — set only by a script that got through");

      const entities = byName.entities;
      check(entities && entities.text === NOTES.find(note => note.name === "entities").content, "&amp; &lt; &#65; are shown character for character");
      const markdown = byName["html-in-markdown"];
      check(markdown && markdown.kind === "markdown-body", "a note with a heading is markdown");
      const links = await inPage(id => {
        const body = document.querySelector(`.item[data-item-id="${id}"] .markdown-body`);
        return body ? {
          script: body.querySelectorAll("script").length,
          handlers: [...body.querySelectorAll("*")].flatMap(node => [...node.attributes].map(attr => attr.name)).filter(name => /^on/i.test(name)).length,
          scriptLinks: [...body.querySelectorAll("a")].filter(a => /^javascript:/i.test(a.getAttribute("href") || "")).length,
          strong: body.querySelectorAll("strong").length,
          code: body.querySelectorAll("pre code").length,
        } : null;
      }, markdown.id);
      check(links && links.script === 0 && links.handlers === 0 && links.scriptLinks === 0, "script, event handlers and javascript: links are gone", JSON.stringify(links));
      check(links && links.strong === 1 && links.code === 1, "bold and code stay", JSON.stringify(links));
      check(markdown.uploader === NOTES.find(note => note.name === "html-in-markdown").uploader, "a name full of markup is text");

      for (const name of ["paths", "underscores-50kb", "link-injection", "sql-like", "control-chars", "cjk-emoji-rtl", "newlines"]) {
        const item = byName[name];
        const content = NOTES.find(note => note.name === name).content;
        // Character for character — only a line break written as a bare CR is
        // shown as the LF it was meant as. What a click copies is the original.
        check(item && item.value === content && item.text === content.replace(/\r(?!\n)/g, "\n"), `${name} is plain text, nothing parsed`);
      }

      const copied = await inPage(COPY, entities.id);
      check(copied.text === NOTES.find(note => note.name === "entities").content && copied.flashed, "the Copy button gives the original text", JSON.stringify(copied).slice(0, 80));

      const large = items.filter(item => item.value.length > 200000);
      check(large.length === 3 && large.every(item => item.kind === "item-text-large"), "the three big notes are folded");
      const opened = await inPage(SHOW_LARGE, large.find(item => item.value.length < 400000).id);
      check(opened && opened.length === opened.chars || (opened && opened.length === 300 * 1024), "the smallest one unfolds on request", JSON.stringify(opened));
      check(main.alive(), "the page still beats");
      check(main.worstGap() < 4000, `longest freeze while showing them: ${main.worstGap()} ms`);
    });

    const before = footprint(session.pid);

    await test("files at the edges are listed, and their pictures decode or say so", async () => {
      const shown = await inPage(SHOW_ALL, "lab-mix");
      equal(shown.count, mix.files.length + mix.notes.length + mix.big.length, "every file is on the page", JSON.stringify(shown));
      const items = await inPage(SUMMARISE).then(list => list.filter(item => item.type === "file"));
      check(items.every(item => item.shown === item.name && !/^\d{13}-/.test(item.shown)), "file names are shown without the storage prefix", items.slice(0, 3).map(item => item.shown).join(", "));

      const pictures = await inPage(PICTURES);
      for (const picture of pictures) console.log(`   · ${picture.name.padEnd(24)} ${picture.result}`);
      const real = pictures.filter(picture => /^(photo|wide|many)/.test(picture.name));
      check(real.length === 4 && real.every(picture => /^\d+x\d+$/.test(picture.result) && picture.result !== "0x0"), "50 and 400 megapixels, a truncated JPEG and a 400-frame GIF all decode");
      check(pictures.find(picture => picture.name === "fake-30000.png")?.result === "fallback", "the header that lies gets the fallback, not a broken icon");
      check(main.alive(), "the page still beats");
      check(main.worstGap() < 4000, `longest freeze while loading them: ${main.worstGap()} ms`);
    });

    await test("every preview opens, and says what the file is", async () => {
      // Pictures are their own preview; every other file has the button.
      const items = await inPage(SUMMARISE).then(list => list.filter(item => item.preview));
      const previews = [];
      for (const file of items) {
        const summary = await inPage(OPEN_PREVIEW, file.id);
        previews.push({ name: file.name, ...summary });
        check(main.alive(), `the page still beats after ${file.name}`);
      }
      for (const preview of previews) console.log(`   · ${preview.name.padEnd(22)} <${preview.tag}${preview.cls ? " ." + preview.cls.split(" ")[0] : ""}> ${String(preview.ms ?? "-").padStart(5)} ms  ${String(preview.text || "").slice(0, 64)}`);

      const slow = previews.filter(preview => preview.ms > 5000);
      check(slow.length === 0, `${previews.length} previews, none took more than 5 s`, slow.map(preview => `${preview.name} ${preview.ms} ms`).join(", "));

      const expects = [
        ["gbk.txt", /测试文本/, "GBK reads as Chinese"],
        ["utf16.txt", /测试文本/, "UTF-16 reads as Chinese"],
        ["cp1252.txt", /café déjà vu/, "Windows-1252 keeps its accents"],
        ["binary.log", /not a text file/, "random bytes are not shown as text"],
        ["huge.txt", /too large to preview/, "over the preview limit says so"],
        ["long.txt", /line 0000/, "a long text file shows its start"],
        ["min.js", null, "a minified script is not highlighted, and quick"],
        ["notes.md", /bold/, "a markdown file is markdown"],
        ["bad.mp4", /cannot play/, "noise with a video header is reported"],
        ["garbage.pdf", null, "a PDF of random bytes does not take the page down"],
        ["cut.pdf", null, "nor does a truncated one"],
        ["big.pdf", null, "nor one with 3000 pages"],
      ];
      for (const [name, pattern, label] of expects) {
        const preview = previews.find(entry => entry.name === name);
        if (pattern) {
          const content = preview && preview.tag === "pre" ? await inPage(PREVIEW_TEXT, items.find(item => item.name === name).id) : preview ? preview.text : "";
          check(preview && pattern.test(content), label, String(content.match(pattern) || "(no match) " + content.slice(0, 40)));
        } else {
          check(preview && preview.ms < 5000, label, preview ? `${preview.ms} ms` : "missing");
        }
      }
      check(previews.find(preview => preview.name === "min.js")?.highlighted === false, "the minified script is shown plain");
      check(previews.find(preview => preview.name === "notes.md")?.cls.includes("markdown-body"), "the markdown file is rendered");
      check(previews.filter(preview => preview.name.endsWith(".pdf")).every(preview => preview.tag === "embed"), "PDFs open in the viewer");
      check(["clip.mp4", "clip.webm"].every(name => previews.find(preview => preview.name === name)?.tag === "video") && previews.find(preview => preview.name === "tone.mp3")?.tag === "audio", "video and audio get players");
      equal(await inPage(XSS), 0, "window.__xss after every preview");
    });

    await test("search copes with characters that are not safe in a path", async () => {
      for (const [query, expected] of [["50%", 2], ["a_b", 2], ["a/b", 0], ["pdf", 4], ["50%%", 0]]) {
        equal(await inPage(SEARCH, query), expected, `search ${JSON.stringify(query)}`);
      }
      await inPage(SEARCH, "");
    });

    await test("the window is none the worse", async () => {
      check(main.alive(), "the page still beats");
      check(main.worstGap() < 5000, `longest freeze of the whole round: ${main.worstGap()} ms`);
      const after = footprint(session.pid);
      console.log(`   · memory — app ${before.app} → ${after.app} MB, server ${before.sidecar} → ${after.sidecar} MB, WebKit ${before.webkit} → ${after.webkit} MB`);
      check(after.webkit - before.webkit < 1500, `WebKit grew by ${after.webkit - before.webkit} MB`);
      check(after.sidecar - before.sidecar < 600, `the server grew by ${after.sidecar - before.sidecar} MB`);
      equal((await session.status()).state, "running", "the server is still running");
      check(session.child.exitCode === null, "the app did not exit");
      const reports = crashReports();
      equal(reports.length, 0, "no crash report", reports.join(", "));
      const errors = session.controller.lines.filter(line => ["window.onerror", "unhandledrejection"].includes(line.level));
      equal(errors.length, 0, "no uncaught error in the page: " + errors.map(line => `[${line.level}] ${line.text.slice(0, 160)}`).join(" | "));
    });
  } finally {
    await session?.dispose();
  }
}