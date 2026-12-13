/**
 * desktop/test/compose.mjs
 *
 * Typing in the app window: the web UI in WebKit, used as it is every day.
 * The box is a chat's: three lines that grow with what is typed, and files
 * pasted or dropped in as chips that wait — on the server, in its .tmp —
 * until Send sends the text and the files as one entry, which the list shows
 * as one row and unfolds into one document. Enter sends and Shift+Enter
 * starts a new line, the list keeps those line breaks — once a row is
 * unfolded, for a row shows one line until then. What is in the box outlives
 * a reload. "+" for a channel works there —
 * the webview answers window.prompt with null, so the page asks in itself —
 * and what cannot be undone asks first.
 *
 * The delete icon destroys nothing: what it is used on goes to the trash —
 * off the page at once, with a line at the bottom that takes it back for a
 * few seconds — where the trash button in the channel bar lists it, whole
 * and with the channel it came from, to be looked at, copied, or put back;
 * "Empty trash" asks first, and then it is gone for good. Nothing is sent
 * from the trash: a paste there goes back to the list, into the box.
 *
 * A note is changed where it lies. The pencil on a row opens the note as a
 * box in the row, and what is typed there is saved as it is typed — a pause
 * of half a second, no key to press — with "Saved" said under the box. Enter
 * is done and Shift+Enter is a new line, as in the box at the bottom; Escape
 * and Done finish too, and each keeps the last thing typed. An empty note is
 * never saved: left empty, the note comes back as it was. A save that does
 * not arrive is said — "Not saved" — and the box stays until it does.
 *
 * Then what the page says about itself: the Join button's card, with how
 * another device joins; inside the desktop app, the button that brings the
 * app's settings back; and Broadcast, which says what it is before anything
 * is shared. The page knows whether it is in the app — the shell tells it —
 * so those two are checked as what they are there: in the app the settings
 * button is on the page and Broadcast offers a browser; a browser shown the
 * same page has no such button, and Broadcast asks for the screen.
 */

import {
  check,
  diagnose,
  equal,
  launch,
  seedSettings,
  sleep,
  tempHome,
  test,
} from "./harness.mjs";
import fs from "node:fs";
import path from "node:path";

const PORT = 38171;

// `check` with what was seen, for when it fails.
const that = (condition, message, seen) =>
  check(condition, seen === undefined ? message : `${message} — ${typeof seen === "string" ? seen : JSON.stringify(seen)}`);
const NAME = "Tester";
const CHANNEL = "设计稿";

/* ── code that runs inside the page ───────────────────────────────────────── */
/* Sent as text, so none of it may close over anything here. */

// What is typed into the box, with the event the box listens for. The height
// it has afterwards.
const TYPE = text => {
  const box = document.getElementById("msg");
  box.focus();
  box.value = text;
  box.dispatchEvent(new Event("input", { bubbles: true }));
  return Math.round(box.getBoundingClientRect().height);
};

// A key pressed in the box. `stopped` says whether the page took the key from
// the browser; what the browser does with a key it keeps is not a script's to
// see — only that it was left to.
const PRESS = (key, flags = {}) => {
  const box = document.getElementById("msg");
  box.focus();
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...flags });
  box.dispatchEvent(event);
  return { stopped: event.defaultPrevented, value: box.value };
};

// The text items on the page, with how many lines each is drawn on. A row
// is one line until it is unfolded; the whole of a note is laid out then.
const NOTES = () => [...document.querySelectorAll("#items .item")]
  .filter(el => el.querySelector(".left") && el.querySelector(".left").dataset.type === "text")
  .map(el => {
    const left = el.querySelector(".left");
    expandItem(el);
    const body = left.querySelector(".item-text, .markdown-body");
    let lines = 0;
    if (body) {
      // One box per line of text; a box that spans several is not a line.
      const line = parseFloat(getComputedStyle(body).lineHeight) || 20;
      const range = document.createRange();
      range.selectNodeContents(body);
      lines = new Set([...range.getClientRects()].filter(rect => rect.height < line * 1.8).map(rect => Math.round(rect.top))).size;
    }
    return { value: left._value, kind: body ? body.className : "", lines, text: body ? body.innerText : "" };
  });

const MODAL_TITLE = `(() => { const title = document.querySelector(".modal-title"); return title ? title.textContent : ""; })()`;
const itemShown = text =>
  `[...document.querySelectorAll("#items .item .left")].some(left => left._value === ${JSON.stringify(text)})`;
const channelShown = name => `!!document.getElementById(${JSON.stringify("ch-" + name)})`;

export async function run() {
  diagnose(() => {
    console.log("      app trace:\n        " + (session?.trace() || ["(no session)"]).join("\n        "));
  });

  const home = tempHome();
  const dataDir = seedSettings(home, { port: PORT });
  let session = await launch({ home });

  try {
    const main = session.page("main");
    const inPage = (fn, ...args) => main.eval(`(${fn})(${args.map(arg => JSON.stringify(arg)).join(",")})`, 40_000);

    await test("the app is up with the web UI in its window", async () => {
      equal((await session.running(45_000)).port, PORT);
      // The question for a name is what the next test is about; it is left standing.
      await main.waitHello(hello => hello.href === `http://localhost:${PORT}/`, 30_000, { signIn: false });
      await main.waitFor(`!!document.getElementById("msg") && typeof postText === "function"`);
      await main.waitVisible();
      equal(await main.eval(`document.getElementById("msg").tagName`), "TEXTAREA", "the box is a text area, not a one-line input");
    });

    await test("on first run the page asks for a name in itself, and takes it", async () => {
      equal(await main.waitFor(MODAL_TITLE), "Your name?");
      const preset = await inPage(name => {
        const field = document.querySelector(".modal-input");
        const before = field.value;
        field.value = name;
        document.querySelector(".modal-ok").click();
        return before;
      }, NAME);
      check(/^(Mac|Windows|Linux|Android|iPhone|User)-\d+$/.test(preset), `a name was suggested: ${preset}`);
      await main.waitFor(`!document.querySelector(".modal-overlay")`);
      equal(await main.eval(`document.getElementById("who").innerText`), NAME, "the name is on the page");
      equal(await main.eval(`localStorage.getItem("name")`), NAME, "and kept");
    });

    await test("the box is three lines to begin with, grows with the text, and stops at half the window", async () => {
      const sizes = await inPage(() => {
        const box = document.getElementById("msg");
        const type = text => {
          box.value = text;
          box.dispatchEvent(new Event("input", { bubbles: true }));
          return Math.round(box.getBoundingClientRect().height);
        };
        const one = type("hello");
        const six = type("1\n2\n3\n4\n5\n6");
        const many = type(Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n"));
        const overflow = box.style.overflowY;
        const after = type("");
        const send = document.getElementById("sendBtn").getBoundingClientRect();
        const bar = document.querySelector(".composer-bar").getBoundingClientRect();
        const attach = document.getElementById("attachBtn").getBoundingClientRect();
        return {
          one,
          six,
          many,
          overflow,
          after,
          limit: Math.round(window.innerHeight / 2),
          send: [Math.round(send.width), Math.round(send.height)],
          sendFromTheEdge: Math.round(bar.right - send.right),
          barUnderTheText: Math.round(bar.top - box.getBoundingClientRect().bottom),
          attachLeft: Math.round(attach.left - bar.left),
          icons: [!!document.querySelector("#sendBtn svg"), !!document.querySelector("#attachBtn svg"), !!document.querySelector("#startBroadcastBtn svg")],
          dark: document.getElementById("sendBtn").disabled,
          lit: (type("x"), document.getElementById("sendBtn").disabled),
        };
      });
      check(Math.abs(sizes.one - 68) <= 1, `three lines to begin with: ${sizes.one}px`);
      check(Math.abs(sizes.six - sizes.one - 3 * 20) <= 2, `six lines are three more: ${sizes.six}px`);
      equal(sizes.many, sizes.limit, "no taller than half the window");
      equal(sizes.overflow, "auto", "and it scrolls there");
      equal(sizes.after, sizes.one, "empty again: three lines");
      that(sizes.send[0] === sizes.send[1] && sizes.send[0] >= 30, "Send is a round button", sizes.send);
      check(sizes.sendFromTheEdge >= 0 && sizes.sendFromTheEdge <= 2 && sizes.barUnderTheText >= 0, `at the end of the row under the text (${sizes.sendFromTheEdge}px from the edge, ${sizes.barUnderTheText}px under)`);
      check(sizes.attachLeft <= 2, `the paperclip starts that row (${sizes.attachLeft}px in)`);
      equal(JSON.stringify(sizes.icons), JSON.stringify([true, true, true]), "Send, the paperclip and Broadcast are each drawn with an icon");
      equal(JSON.stringify([sizes.dark, sizes.lit]), JSON.stringify([true, false]), "Send is dark while the box is empty, and lit once something is in it");
      await inPage(TYPE, "");
    });

    await test("Enter sends; Shift+Enter is left for a new line", async () => {
      const before = (await inPage(NOTES)).length;
      await inPage(TYPE, "first line\nsecond line");
      const sent = await inPage(PRESS, "Enter");
      equal(sent.stopped, true, "the page takes Enter: it sends");
      await main.waitFor(itemShown("first line\nsecond line"), 10_000);
      equal((await inPage(NOTES)).length, before + 1, "one more item on the page");

      const box = await inPage(() => ({ value: document.getElementById("msg").value, height: Math.round(document.getElementById("msg").getBoundingClientRect().height) }));
      equal(box.value, "", "the box is empty again");

      await inPage(TYPE, "kept");
      const shifted = await inPage(PRESS, "Enter", { shiftKey: true });
      equal(shifted.stopped, false, "Shift+Enter is not taken: the box itself makes it a new line");
      equal(shifted.value, "kept", "and nothing was sent for it");

      await inPage(TYPE, "中文");
      const composing = await inPage(PRESS, "Enter", { isComposing: true });
      equal(composing.stopped, false, "nor is the Enter that confirms an input method's candidate");

      await sleep(800);
      equal((await inPage(NOTES)).length, before + 1, "neither of them shared anything");
      await inPage(TYPE, "");
    });
    /* ── the box, as a chat has it: what is pasted waits in it until Send ── */

    // One row per entry, with how many files came with it.
    const ROWS = () => [...document.querySelectorAll("#items .item")].map(el => ({
      type: el.querySelector(".left").dataset.type,
      files: el._files.length,
      line: el.querySelector(".item-line").textContent,
    }));
    // The box: its text, its chips, and its Send button.
    const BOX = () => ({
      text: document.getElementById("msg").value,
      chips: [...document.querySelectorAll("#draftFiles .chip")].map(chip => ({
        state: chip.className.replace("chip ", ""),
        name: chip.querySelector(".chip-name").textContent,
        said: chip.querySelector(".chip-size").textContent,
        mark: chip.querySelector("svg") ? chip.querySelector("svg").getAttribute("class").replace("lucide lucide-", "") : "",
      })),
      send: document.getElementById("sendBtn").disabled,
      said: document.getElementById("sendBtn").title,
    });
    // True once the box holds `n` files and none is still on its way up.
    const SETTLED = n => `draft.files.length === ${n} && draft.files.every(f => f.state !== "uploading")`;
    // True once the newest row is an entry whose files have all joined it.
    const ENTRY = (count, files) => `document.querySelectorAll("#items .item").length === ${count} && document.querySelector("#items .item")._files.length === ${files}`;

    // What waits on the server, by the name it was shared under.
    const waiting = () => {
      const dir = path.join(dataDir, ".tmp");
      // By name: the ids in front of them are in no order of ours.
      return (fs.existsSync(dir) ? fs.readdirSync(dir) : []).map(name => name.replace(/^[0-9a-f]{20}-/, "")).sort();
    };
    const untilEmpty = async () => {
      for (let waited = 0; waited < 40 && waiting().length; waited++) await sleep(100);
      return waiting();
    };
    // The note documents on disk, newest first.
    const documents = () => {
      const out = [];
      const walk = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const abs = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(abs);
          else if (/^instbyte-.*\.md$/.test(entry.name)) out.push({ name: entry.name, text: fs.readFileSync(abs, "utf8") });
        }
      };
      walk(path.join(dataDir, "uploads"));
      return out.reverse();
    };
    const same = (a, b, message) => equal(JSON.stringify(a), JSON.stringify(b), message);

    await test("a file put in the box waits there — on the server, in its .tmp — and nothing is shared until Send", async () => {
      const before = (await inPage(ROWS)).length;
      await inPage(() => {
        addFiles([new File(["the notes"], "notes.txt", { type: "text/plain" }), new File(["%PDF-1.4 x"], "plan.pdf", { type: "application/pdf" })]);
      });
      await main.waitFor(SETTLED(2), 15_000);
      const held = await inPage(BOX);
      same(held.chips.map(chip => `${chip.name} ${chip.said} ${chip.mark}`), ["notes.txt 9 B file-text", "plan.pdf 10 B book-open"], "two chips: the name, the size, and a mark for the kind of file");
      equal([held.text, held.send].join(), ",false", "nothing typed, and Send is lit all the same: there is something to send");
      equal((await inPage(ROWS)).length, before, "and nothing is in the list yet");
      same(waiting(), ["notes.txt", "plan.pdf"], "both files wait in the data directory's .tmp");
    });

    await test("Send sends the text and the files as one entry: one row in the list, one document unfolded, one document on disk", async () => {
      const before = (await inPage(ROWS)).length;
      await inPage(TYPE, "Meeting notes\nfirst point\nsecond point");
      await inPage(PRESS, "Enter");
      await main.waitFor(ENTRY(before + 1, 2), 15_000);
      const entry = await inPage(() => {
        const el = document.querySelector("#items .item");
        const folded = {
          line: el.querySelector(".item-line").textContent,
          marks: [...el.querySelectorAll(".entry-files svg")].map(mark => mark.getAttribute("class").replace("lucide lucide-", "")),
          height: Math.round(el.getBoundingClientRect().height),
          laidOut: el.querySelector(".item-body").childElementCount,
        };
        expandItem(el);
        const body = el.querySelector(".item-body");
        return {
          folded,
          text: (body.querySelector(".item-text") || {}).textContent,
          blocks: [...body.querySelectorAll(".file-block")].map(block => block.querySelector("a").textContent + " " + block.querySelector(".size-tag").textContent + " " + (block.querySelector("[data-preview-id]") ? "eye" : "-")),
          one: el._files.length === 2 && el._files.every(file => file.group_id && file.group_id === el._item.group_id),
        };
      });
      equal(entry.folded.line, "Meeting notes", "folded: one row, with the note's first line");
      same(entry.folded.marks, ["file-text", "book-open"], "and a small mark for each file that came with it");
      check(entry.folded.height <= 44 && entry.folded.laidOut === 0, `one line tall, nothing laid out before it is unfolded: ${JSON.stringify(entry.folded)}`);
      equal(entry.text, "Meeting notes\nfirst point\nsecond point", "unfolded: the note");
      same(entry.blocks, ["notes.txt 9 B eye", "plan.pdf 10 B eye"], "and under it a line for each file, each with a way to look inside");
      equal(entry.one, true, "the note and the two files are one entry on the server");
      same(await inPage(BOX), { text: "", chips: [], send: true, said: "Send" }, "the box is empty again, and Send is dark");
      equal(await untilEmpty(), [], "nothing is left waiting in .tmp");
      const doc = documents()[0];
      check(!!doc && doc.text.includes("---\n\nMeeting notes\nfirst point\nsecond point\n\n")
        && /\n\n\[notes\.txt\]\(\.\/\d{13}-[0-9a-f]{6}-notes\.txt\)\n\n\[plan\.pdf\]\(\.\/\d{13}-[0-9a-f]{6}-plan\.pdf\)\n$/.test(doc.text),
        `one document on disk: the note, then a block for each file — ${doc ? doc.name : "(none)"}`);
      await inPage(() => collapseItems());
    });

    await test("what is in the box outlives a reload — the text and the files are still there, and still send", async () => {
      const before = (await inPage(ROWS)).length;
      await inPage(TYPE, "Still here after a reload");
      await inPage(() => { addFiles([new File(["kept"], "kept.txt", { type: "text/plain" })]); });
      await main.waitFor(SETTLED(1), 15_000);

      // The page goes, and comes back.
      await main.reload(hello => hello.href === `http://localhost:${PORT}/`, 30_000);
      await main.waitFor(`typeof addFiles === "function" && ${SETTLED(1)} && document.getElementById("msg").value === "Still here after a reload"`, 20_000);
      same(await inPage(BOX), { text: "Still here after a reload", chips: [{ state: "ready", name: "kept.txt", said: "4 B", mark: "file-text" }], send: false, said: "Send" }, "the text is in the box, and the file is a chip again");

      const kept = JSON.parse(await main.eval(`localStorage.getItem("instbyte_draft")`, 10_000));
      equal(`${kept.text} | ${kept.files.map(file => `${file.id.length}:${Object.keys(file).sort().join()}`).join(",")}`, "Still here after a reload | 20:id,name,size", "the browser kept the text, and of the file only its id, its name and its size");

      await inPage(PRESS, "Enter");
      await main.waitFor(ENTRY(before + 1, 1), 15_000);
      equal((await inPage(ROWS))[0].line, "Still here after a reload", "sent after all: one entry, the text and the file");
      equal(await untilEmpty(), [], "and .tmp is empty again");
    });

    await test("a file taken back out of the box is gone from the server too", async () => {
      await inPage(() => { addFiles([new File(["x"], "gone.txt", { type: "text/plain" })]); });
      await main.waitFor(SETTLED(1), 15_000);
      same(waiting(), ["gone.txt"], "one file is waiting");
      await inPage(() => document.querySelector("#draftFiles .chip-x").click());
      equal(await inPage(BOX).then(box => box.chips.length), 0, "the chip is gone");
      equal(await untilEmpty(), [], "and so is the file in .tmp");
    });

    await test("nothing is sent while a file is still on its way up: Send waits for it, and says so", async () => {
      const before = (await inPage(ROWS)).length;
      // An upload that takes a moment — the wire is stood in for; the rest is the page's own.
      await inPage(() => {
        window.__realStage = stageFile;
        stageFile = (file, onProgress) => new Promise(resolve => {
          onProgress(0.5);
          setTimeout(() => resolve({ status: 200, staged: { id: "0123456789abcdef0123", name: file.name, size: file.size } }), 1500);
        });
        addFiles([new File(["slow"], "slow.txt", { type: "text/plain" })]);
      });
      const onItsWay = await inPage(BOX);
      same(onItsWay.chips.map(chip => `${chip.state} ${chip.said}`), ["uploading 50%"], "the chip says how far the file is");
      equal(`${onItsWay.send},${onItsWay.said}`, "true,Still uploading", "and Send is dark until it is up");

      await inPage(TYPE, "typed while it uploads");
      equal((await inPage(PRESS, "Enter")).stopped, true, "Enter is taken all the same");
      equal(await main.eval(`(document.querySelector(".notice-toast") || {}).textContent || ""`, 10_000), "Still uploading — it can be sent in a moment.", "and the page says why nothing went");
      equal((await inPage(ROWS)).length, before, "nothing was sent");

      await main.waitFor(SETTLED(1), 15_000);
      equal(await inPage(BOX).then(box => `${box.send}`), "false", "up: Send is lit again");
      await inPage(() => {
        stageFile = window.__realStage;
        document.getElementById("msg").value = "";
        document.getElementById("msg").dispatchEvent(new Event("input", { bubbles: true }));
        removeFile(0);
      });
    });

    await test("a file the server will not take stays in the box, said on its chip — the rest is sent without it", async () => {
      const before = (await inPage(ROWS)).length;
      await inPage(() => {
        addFiles([new File(["not a picture"], "fake.png", { type: "image/png" }), new File(["fine"], "fine.txt", { type: "text/plain" })]);
      });
      await main.waitFor(SETTLED(2), 15_000);
      const held = await inPage(() => ({
        chips: [...document.querySelectorAll("#draftFiles .chip")].map(chip => `${chip.className.replace("chip ", "")} ${chip.querySelector(".chip-name").textContent} ${chip.querySelector(".chip-size").textContent}`),
        said: document.querySelector("#draftFiles .chip.failed").title,
      }));
      same(held.chips, ["failed fake.png not uploaded", "ready fine.txt 4 B"], "one chip refused, one waiting");
      check(/was not uploaded — File content does not match its extension\. Press it to try again\.$/.test(held.said), `and why, on the chip: ${held.said}`);

      await inPage(TYPE, "with what was taken");
      await inPage(PRESS, "Enter");
      await main.waitFor(ENTRY(before + 1, 1), 15_000);
      same((await inPage(BOX)).chips.map(chip => `${chip.state} ${chip.name}`), ["failed fake.png"], "sent: the text and the file that was taken; the refused one is still in the box");
      await inPage(() => document.querySelector("#draftFiles .chip-x").click());
    });

    await test("a paste anywhere on the page goes into the box: files become chips, text joins what is typed", async () => {
      // A paste, as the browser would deliver one.
      const PASTE = (files, text, on) => {
        const data = new DataTransfer();
        if (text) data.setData("text/plain", text);
        files.forEach(file => data.items.add(file));
        const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data });
        on.dispatchEvent(event);
        return event.defaultPrevented;
      };
      // As the Finder copies a file: the file itself, and its name as text.
      const taken = await inPage((paste, files, text) => {
        if (document.activeElement) document.activeElement.blur();
        return new Function("return (" + paste + ")")()(files.map(([content, name, type]) => new File([content], name, { type })), text, document);
      }, PASTE.toString(), [["%PDF-1.4 x", "from-the-clipboard.pdf", "application/pdf"]], "from-the-clipboard.pdf");
      equal(taken, true, "the page takes the paste: the file's name is not dropped into the box as text");
      await main.waitFor(SETTLED(1), 15_000);
      await main.waitFor('!!document.querySelector("#draftFiles .chip svg")', 5_000); // the marks are drawn a frame later
      same(await inPage(BOX), { text: "", chips: [{ state: "ready", name: "from-the-clipboard.pdf", said: "10 B", mark: "book-open" }], send: false, said: "Send" }, "the file is a chip in the box");

      await inPage((paste, text) => {
        if (document.activeElement) document.activeElement.blur();
        return new Function("return (" + paste + ")")()([], text, document);
      }, PASTE.toString(), "pasted text, nothing focused");
      equal(await inPage(BOX).then(box => box.text), "pasted text, nothing focused", "plain text pasted with nothing focused goes into the box");

      // What the browser then does with the paste is the browser's — a made event is not trusted enough for it to insert the text, only that the page left the paste alone can be seen.
      const elsewhere = await inPage((paste, text) => {
        document.getElementById("search").focus();
        const prevented = new Function("return (" + paste + ")")()([], text, document.activeElement);
        document.getElementById("search").blur();
        return `${prevented}`;
      }, PASTE.toString(), "for the search box");
      equal(elsewhere, "false", "a paste into another field is that field's own: the page leaves it to the browser");
      equal(await inPage(BOX).then(box => box.text), "pasted text, nothing focused", "and the box is none the wiser");

      await inPage(() => {
        removeFile(0);
        document.getElementById("msg").value = "";
        document.getElementById("msg").dispatchEvent(new Event("input", { bubbles: true }));
      });
    });

    await test("a note is one line in the list until its row is unfolded — then its line breaks are kept: plain, with markup in it, CRLF, a bare CR", async () => {
      const plainText = "first line\nsecond line";
      const markedText = "Title *important*\nsecond line here";
      await inPage(TYPE, markedText);
      await inPage(PRESS, "Enter");
      const dos = "from Windows one\r\nfrom Windows two";
      const classicMac = "with a bare CR one\rwith a bare CR two";
      await inPage(text => postText(text), dos);
      await inPage(text => postText(text), classicMac);
      await main.waitFor(itemShown(markedText) && itemShown(dos) && itemShown(classicMac), 10_000);

      // Folded: one line each — the first line, with the markup of a note
      // left out — and nothing of a note laid out before its row is unfolded.
      const FOLDED = () => [...document.querySelectorAll("#items .item")]
        .filter(el => el.querySelector(".left") && el.querySelector(".left").dataset.type === "text")
        .map(el => ({
          value: el.querySelector(".left")._value,
          line: el.querySelector(".item-line").textContent,
          open: el.classList.contains("expanded"),
          laidOut: el.querySelector(".item-body").childElementCount,
          height: Math.round(el.getBoundingClientRect().height),
        }));
      await inPage(() => collapseItems());
      const folded = await inPage(FOLDED);
      that(folded.length >= 4 && folded.every(note => !note.open && note.height <= 44), "every row is one line", folded);
      const lineOf = text => (folded.find(note => note.value === text) || {}).line;
      equal(lineOf(markedText), "Title important", "a note with markup in it shows its first line, without the markup");
      equal(lineOf(dos), "from Windows one", "one written with CRLF");
      equal(lineOf(classicMac), "with a bare CR one", "one with a bare CR");
      equal(lineOf(plainText), "first line", "a plain one");
      check([markedText, dos, classicMac].every(text => (folded.find(note => note.value === text) || {}).laidOut === 0), "and nothing of a note is laid out until its row is unfolded");

      // Unfolded: laid out as it was typed.
      const plain = (await inPage(NOTES)).find(note => note.value === plainText);
      that(plain && plain.kind === "item-text" && plain.lines === 2, "unfolded, the plain note is drawn on two lines", JSON.stringify(plain));
      equal(plain.text, plainText);

      const marked = (await inPage(NOTES)).find(note => note.value === markedText);
      that(marked && marked.kind === "markdown-body" && marked.lines === 2, "one with markup in it keeps its line break too, instead of being reflowed", JSON.stringify(marked));
      that(marked.text.startsWith("Title important\nsecond line here"), "bold stays bold, and the second line is a second line", JSON.stringify(marked.text));

      const shown = await inPage(NOTES);
      const windows = shown.find(note => note.value === dos);
      const bare = shown.find(note => note.value === classicMac);
      that(windows && windows.lines === 2, "CRLF reads as one line break, not two", JSON.stringify(windows));
      that(bare && bare.lines === 2, "a bare CR reads as the line break it was meant as", JSON.stringify(bare));
    });
    await test('"+" asks in the page, and the channel is made', async () => {
      equal(await main.eval(`String(prompt("Channel name?"))`), "null", "the webview answers window.prompt with null — why + used to do nothing");
      await inPage(() => document.getElementById("addChannelBtnDesktop").click());
      equal(await main.waitFor(MODAL_TITLE), "New channel");
      await inPage(name => {
        document.querySelector(".modal-input").value = name;
        document.querySelector(".modal-ok").click();
      }, CHANNEL);
      await main.waitFor(channelShown(CHANNEL));
      equal(await main.eval(`!!document.querySelector(".modal-overlay")`), false, "the dialog is gone");
    });

    await test('what cannot be undone asks first, and Cancel keeps it', async () => {
      await inPage(name => {
        window.__deleteChannel = "asking";
        deleteChannel(name).then(() => { window.__deleteChannel = "done"; });
      }, CHANNEL);
      const title = await main.waitFor(MODAL_TITLE);
      that(title === `Delete "${CHANNEL}"?`, "it asks before deleting the channel", title);
      await inPage(() => document.querySelector(".modal-actions .modal-btn").click());
      await main.waitFor(`window.__deleteChannel === "done"`);
      equal(await main.eval(channelShown(CHANNEL)), true, "Cancelled: the channel is still there");

      await inPage(name => {
        window.__deleteChannel = "asking";
        deleteChannel(name).then(() => { window.__deleteChannel = "done"; });
      }, CHANNEL);
      await main.waitFor(MODAL_TITLE);
      equal(await main.eval(`document.querySelector(".modal-danger").textContent`), "Delete");
      await inPage(() => document.querySelector(".modal-danger").click());
      await main.waitFor(`window.__deleteChannel === "done" && !${channelShown(CHANNEL)}`);
      equal(await main.eval(`!!document.querySelector(".modal-overlay")`), false, "the dialog is gone");
    });

    /* ── the trash: the delete icon destroys nothing ── */

    // What the page shows of the trash: whether it is on show, the count on
    // its button, the line at the bottom, the line above the list, and the rows.
    const TRASH = () => ({
      on: document.body.classList.contains("in-trash"),
      button: document.getElementById("trashBtn").classList.contains("active"),
      badge: document.getElementById("trashCount").hidden ? null : document.getElementById("trashCount").textContent,
      line: document.getElementById("undoToast").classList.contains("show") ? document.getElementById("undoMsg").textContent : null,
      box: getComputedStyle(document.getElementById("composerBox")).display !== "none",
      bar: document.getElementById("trashBar").hidden ? null : document.getElementById("trashText").textContent,
      canEmpty: !document.getElementById("emptyTrashBtn").hidden,
      channels: [...document.querySelectorAll(".channels button.active")].map(button => button.id),
      said: (document.querySelector("#items .empty-state") || {}).textContent || null,
      rows: [...document.querySelectorAll("#items .item")].map(el => ({
        value: el.querySelector(".left")._value,
        from: (el.querySelector(".item-channel") || {}).textContent || null,
        files: el._files.length,
        buttons: [...el.querySelectorAll(".item-actions button")].map(button => button.title),
        more: !!el.querySelector(".more-wrapper"),
      })),
    });
    // The server's word on it: the notes in the trash, newest deleted first,
    // and how many entries it holds.
    const trashHolds = async () => {
      const { items } = await (await fetch(`http://127.0.0.1:${PORT}/trash`)).json();
      return items.filter(row => row.type === "text").map(row => row.content);
    };
    const trashTotal = async () => (await (await fetch(`http://127.0.0.1:${PORT}/trash/count`)).json()).total;
    // A real click on a button of one row, found by its note.
    const clickIn = (value, selector) => inPage((value, selector) => {
      const row = [...document.querySelectorAll("#items .item")].find(el => el.querySelector(".left")._value === value);
      if (!row) throw new Error(`no row on the page says "${value}" — ${document.querySelectorAll("#items .item").length} rows there, the trash on show: ${document.body.classList.contains("in-trash")}`);
      row.querySelector(selector).click();
    }, value, selector);
    // True once the list shows the entry of one note, with so many files.
    const IS_ENTRY = (value, files) => `[...document.querySelectorAll("#items .item")].some(el => el.querySelector(".left")._value === ${JSON.stringify(value)} && el._files.length === ${files})`;
    // The documents in the folder that are of one note — a note's own line is in its document.
    const documentsOf = value => documents().filter(doc => doc.text.split("\n").includes(value));
    // The entry's file, where it is on disk.
    const fileOnDisk = () => {
      const out = [];
      const walk = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) walk(path.join(dir, entry.name));
          else if (entry.name.endsWith("with-it.txt")) out.push(entry.name);
        }
      };
      walk(path.join(dataDir, "uploads"));
      return out;
    };
    // What is so, once the server has done it — within a few seconds.
    const soon = async isSo => {
      let seen;
      for (let waited = 0; waited < 50 && !seen; waited++) {
        seen = isSo();
        if (!seen) await sleep(100);
      }
      return seen;
    };
    const where = await main.eval(`document.querySelector("#items .item")._item.channel`);
    const withFile = "gone third, with a file";

    await test("the delete icon destroys nothing: the note goes to the trash — off the page, its document out of the folder — and the line at the bottom takes it back", async () => {
      const value = "off to the trash";
      await inPage(text => postText(text), value);
      await main.waitFor(itemShown(value), 10_000);
      that(await soon(() => documentsOf(value).length === 1), "its document is in the folder", documents().map(doc => doc.name).join(", "));
      equal(await trashTotal(), 0, "and the trash is empty until then");

      await clickIn(value, ".icon-btn.delete");
      await main.waitFor(`!${itemShown(value)} && document.getElementById("undoToast").classList.contains("show") && !document.getElementById("trashCount").hidden`, 10_000);
      const gone = await inPage(TRASH);
      equal(gone.line, "Moved to Trash", "the line at the bottom says where it went");
      equal(gone.badge, "1", "the trash button carries the count");
      that(gone.box && !gone.on && gone.channels.length === 1, "the list is where it was, box and all", JSON.stringify(gone));
      equal(await trashHolds(), [value], "the server has it in the trash");
      equal(documentsOf(value), [], "and its document has left the folder: it is not a note of the channel any more");

      await inPage(() => document.getElementById("undoBtn").click());
      await main.waitFor(itemShown(value), 10_000);
      const back = await inPage(TRASH);
      equal(back.line, null, "the line at the bottom takes it back, and goes");
      equal(back.badge, null, "the count goes with it");
      equal(await trashTotal(), 0, "and the trash is empty again");
      that(await soon(() => documentsOf(value).length === 1), "its document is in the folder again", documents().map(doc => doc.name).join(", "));
    });

    await test("the trash lists what was deleted — newest first, each with the channel it came from — and an entry unfolds there as anywhere else; a row in it can be copied and put back, and nothing else", async () => {
      // Three go: two notes, then a note with a file, sent as one entry.
      for (const value of ["gone first", "gone second"]) {
        await inPage(text => postText(text), value);
        await main.waitFor(itemShown(value), 10_000);
      }
      await inPage(TYPE, withFile);
      await inPage(() => { addFiles([new File(["with it"], "with-it.txt", { type: "text/plain" })]); });
      await main.waitFor(SETTLED(1), 15_000);
      await inPage(PRESS, "Enter");
      await main.waitFor(IS_ENTRY(withFile, 1), 15_000);
      equal(await untilEmpty(), [], "nothing is left waiting in .tmp");
      equal(fileOnDisk().length, 1, "the entry's file is in the folder");

      for (const value of ["gone first", "gone second", withFile]) {
        await clickIn(value, ".icon-btn.delete");
        await main.waitFor(`!${itemShown(value)}`, 10_000);
      }
      equal(await trashHolds(), [withFile, "gone second", "gone first"], "the server has all three in the trash, newest deleted first");

      await inPage(() => document.getElementById("trashBtn").click());
      await main.waitFor(`document.body.classList.contains("in-trash") && document.querySelectorAll("#items .item").length === 3`, 10_000);
      const shown = await inPage(TRASH);
      equal(shown.rows.map(row => row.value), [withFile, "gone second", "gone first"], "newest deleted first");
      equal(shown.rows.map(row => row.from), [where, where, where], "each says which channel it came from");
      equal(shown.rows.map(row => row.files), [1, 0, 0], "an entry is whole there: the note, with the file that came with it");
      same(shown.rows.map(row => row.buttons), [["Copy", "Put back"], ["Copy", "Put back"], ["Copy", "Put back"]], "a row there can be copied and put back — nothing else: no edit, pin, move, or delete");
      check(shown.rows.every(row => !row.more), "and no \"+\" menu");
      that(shown.on && shown.button && shown.badge === "3" && shown.bar === "Trash · 3 items" && shown.canEmpty && !shown.box && shown.channels.length === 0,
        "the trash is on show: the box is not, no channel is marked, and the line above the list says how much it holds, with the way to empty it", JSON.stringify(shown));
      equal(documentsOf(withFile), [], "the entry's note has no document in the folder while it is in the trash");
      equal(fileOnDisk().length, 1, "but its file is where it was — it is what \"put back\" needs");

      const unfolded = await inPage(value => {
        const el = [...document.querySelectorAll("#items .item")].find(row => row.querySelector(".left")._value === value);
        expandItem(el);
        const body = el.querySelector(".item-body");
        return {
          open: el.classList.contains("expanded"),
          text: (body.querySelector(".item-text") || {}).textContent,
          blocks: [...body.querySelectorAll(".file-block")].map(block => block.querySelector("a").textContent + " " + block.querySelector(".size-tag").textContent + " " + (block.querySelector("[data-preview-id]") ? "eye" : "-")),
          buttons: [...el.querySelectorAll(".item-actions button")].map(button => button.title),
        };
      }, withFile);
      equal(unfolded.open, true, "the row unfolds there");
      equal(unfolded.text, withFile, "the note");
      same(unfolded.blocks, ["with-it.txt 7 B eye"], "and under it the file, with a way to look inside");
      same(unfolded.buttons, ["Copy", "Put back"], "and still only the two buttons");
    });

    await test("Put back returns a note to its channel — its document to the folder — and leaves the rest in the trash", async () => {
      await clickIn("gone second", ".icon-btn.restore");
      await main.waitFor(`document.body.classList.contains("in-trash") && document.querySelectorAll("#items .item").length === 2`, 10_000);
      const left = await inPage(TRASH);
      equal(left.rows.map(row => row.value), [withFile, "gone first"], "it is out of the trash");
      equal(left.bar, "Trash · 2 items", "the line above the list counts again");
      equal(left.badge, "2", "and so does the button");
      equal(await trashHolds(), [withFile, "gone first"], "the server has it out");
      that(await soon(() => documentsOf("gone second").length === 1), "its document is in the folder again", documents().map(doc => doc.name).join(", "));

      // Back in the channel: there it is, among the others, and the box with them.
      await inPage(id => document.getElementById(id).click(), "ch-" + where);
      await main.waitFor(`!document.body.classList.contains("in-trash") && ${itemShown("gone second")}`, 10_000);
      const live = await inPage(TRASH);
      that(live.box && !live.on && !live.button && live.bar === null, "the list is on show, with its box", JSON.stringify(live));
      equal(live.channels, ["ch-" + where], "the channel is the one on show again");
    });

    await test("Empty trash asks first — Cancel keeps it — and then removes what is in it for good: the rows, the file, the documents", async () => {
      await inPage(() => document.getElementById("trashBtn").click());
      await main.waitFor(`document.body.classList.contains("in-trash") && document.querySelectorAll("#items .item").length === 2`, 10_000);

      await inPage(() => document.getElementById("emptyTrashBtn").click());
      equal(await main.waitFor(MODAL_TITLE), "Empty the trash?", "it asks first");
      equal(await main.eval(`document.querySelector(".modal-message").textContent`), "Everything in it — 2 items — is deleted for good.", "and says what that means");
      equal(await main.eval(`document.querySelector(".modal-danger").textContent`), "Empty trash", "with the button that does it the one marked as what cannot be undone");
      await inPage(() => document.querySelector(".modal-actions .modal-btn").click());
      await main.waitFor(`!document.querySelector(".modal-overlay")`);
      equal((await inPage(TRASH)).rows.length, 2, "Cancelled: the trash is as it was");
      equal(await trashHolds(), [withFile, "gone first"], "and so says the server");

      await inPage(() => document.getElementById("emptyTrashBtn").click());
      await main.waitFor(MODAL_TITLE);
      await inPage(() => document.querySelector(".modal-danger").click());
      await main.waitFor(`!document.querySelector(".modal-overlay") && document.getElementById("trashText").textContent === "Trash is empty"`, 10_000);
      const emptied = await inPage(TRASH);
      that(emptied.on && emptied.rows.length === 0 && emptied.said === "Trash is empty" && emptied.badge === null && !emptied.canEmpty,
        "nothing in it — said on the page — and no way to empty it again", JSON.stringify(emptied));
      equal(await trashHolds(), [], "the server has nothing in it");
      equal(fileOnDisk(), [], "the file went for good with its entry");
      equal([...documentsOf(withFile), ...documentsOf("gone first")], [], "and no document is left of what was in the trash");
    });

    await test("a paste while the trash is on show goes back to the list first, and into the box there", async () => {
      const PASTE = (text, on) => {
        const data = new DataTransfer();
        data.setData("text/plain", text);
        const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data });
        on.dispatchEvent(event);
        return event.defaultPrevented;
      };
      equal(await main.eval(`document.body.classList.contains("in-trash")`), true, "the trash is on show, as the test before left it");
      const taken = await inPage((paste, text) => {
        if (document.activeElement) document.activeElement.blur();
        return new Function("return (" + paste + ")")()(text, document);
      }, PASTE.toString(), "pasted onto the trash");
      equal(taken, true, "the page takes the paste");
      await main.waitFor(`!document.body.classList.contains("in-trash") && document.getElementById("msg").value === "pasted onto the trash"`, 10_000);
      const back = await inPage(TRASH);
      that(back.box && !back.on && back.channels.length === 1 && back.bar === null, "the list is on show again, with its box", JSON.stringify(back));

      await inPage(() => {
        document.getElementById("msg").value = "";
        document.getElementById("msg").dispatchEvent(new Event("input", { bubbles: true }));
      });
      equal(await inPage(BOX).then(box => box.text), "", "the box is empty again");
    });

    /* ── a note is changed where it lies, and saved as it is typed ── */

    // The pencil of one row, pressed: its note opens as a box in the row.
    const EDIT_OPEN = text => {
      const row = [...document.querySelectorAll("#items .item")].find(el => el.querySelector(".left") && el.querySelector(".left")._value === text);
      if (!row) throw new Error(`no row on the page says "${text}"`);
      row.querySelector('.icon-btn[title="Edit"]').click();
      return !!row.querySelector(".edit-textarea");
    };
    // The box of the edit that is open: what it holds, what is said under it,
    // and which of the ways out are on offer. Nothing, if no box is open.
    const EDIT_BOX = () => {
      const box = document.querySelector("#items .edit-box");
      if (!box) return null;
      const area = box.querySelector(".edit-textarea");
      const foot = box.querySelector(".edit-foot");
      const shown = selector => getComputedStyle(foot.querySelector(selector)).display !== "none";
      return {
        text: area.value,
        said: foot.querySelector(".edit-state").textContent,
        undo: shown(".edit-undo"),
        retry: shown(".edit-retry"),
        done: foot.querySelector(".edit-done").textContent,
        focused: document.activeElement === area,
      };
    };
    // Typed in the box.
    const EDIT_TYPE = text => {
      const area = document.querySelector("#items .edit-box .edit-textarea");
      area.value += text;
      area.dispatchEvent(new Event("input", { bubbles: true }));
      return area.value;
    };
    // The box emptied.
    const EDIT_EMPTY = () => {
      const area = document.querySelector("#items .edit-box .edit-textarea");
      area.value = "";
      area.dispatchEvent(new Event("input", { bubbles: true }));
    };
    // Typed, and a key at once — in one breath, before the pause that saves
    // has had time to pass. Whether the page took the key.
    const EDIT_THEN_KEY = (text, key, flags = {}) => {
      const area = document.querySelector("#items .edit-box .edit-textarea");
      if (text) {
        area.value += text;
        area.dispatchEvent(new Event("input", { bubbles: true }));
      }
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...flags });
      area.dispatchEvent(event);
      return event.defaultPrevented;
    };
    // A button under the box, pressed.
    const EDIT_PRESS = selector => { document.querySelector("#items .edit-box " + selector).click(); };
    // One row, by what its note says — unfolded first, if asked.
    const ROW = (text, unfold) => {
      const row = [...document.querySelectorAll("#items .item")].find(el => el.querySelector(".left") && el.querySelector(".left")._value === text);
      if (!row) return null;
      if (unfold) expandItem(row);
      const mark = row.querySelector(".item-edited");
      const note = row.querySelector(".item-text, .markdown-body");
      return {
        open: row.classList.contains("expanded"),
        editing: !!row.querySelector(".edit-box"),
        note: note ? note.textContent : null,
        edited: mark ? mark.title : null,
        markShown: !!mark && mark.getBoundingClientRect().width > 0,
        focused: document.activeElement === row,
      };
    };
    const NO_BOX = `!document.querySelector("#items .edit-box")`;
    const BOX_SAYS = said => `(document.querySelector("#items .edit-box .edit-state") || {}).textContent === ${JSON.stringify(said)}`;
    // The server's word on the channel's notes: what each one says.
    const serverNotes = async () => {
      const { items } = await (await fetch(`http://127.0.0.1:${PORT}/items/${encodeURIComponent(where)}`)).json();
      return items.filter(row => row.type === "text").map(row => row.content);
    };
    // True once the server has a note that says exactly this — within a few seconds.
    const serverHas = async text => {
      let seen = false;
      for (let waited = 0; waited < 60 && !seen; waited++) {
        seen = (await serverNotes()).includes(text);
        if (!seen) await sleep(100);
      }
      return seen;
    };
    // The first words of every note here.
    const editBase = "a note to put right";

    await test("the pencil opens a note as a box in its row, and what is typed there is saved as it is typed — no key to press, no button to find; Enter is done", async () => {
      await inPage(text => postText(text), editBase);
      await main.waitFor(itemShown(editBase), 10_000);
      equal(await inPage(EDIT_OPEN, editBase), true, "the pencil opens it");
      same(await inPage(EDIT_BOX), { text: editBase, said: "Shift + Enter for a new line", undo: false, retry: false, done: "Done", focused: true }, "the note as it is, in a box that has the keyboard; under it, how the keys work and the way out");

      const fixed = editBase + " — put right";
      equal(await inPage(EDIT_TYPE, " — put right"), fixed, "typed — and nothing else: no key, no click");
      equal(await serverHas(fixed), true, "after a pause, it is on the server");
      await main.waitFor(BOX_SAYS("Saved"), 10_000);
      same(await inPage(EDIT_BOX), { text: fixed, said: "Saved", undo: true, retry: false, done: "Done", focused: true }, "said under the box — with the way back to what it was — and the box stays where it is");

      equal(await inPage(EDIT_THEN_KEY, "", "Enter"), true, "Enter is taken: it is done");
      await main.waitFor(NO_BOX, 10_000);
      const row = await inPage(ROW, fixed);
      that(row && row.open && !row.editing && row.note === fixed, "the box gives way to the note as it is now, the row still unfolded", JSON.stringify(row));
      that(row.edited && /^Edited \d/.test(row.edited) && row.markShown, "the row says that it was edited, and when", JSON.stringify(row));
      equal(row.focused, true, "and the row has the keyboard");
    });

    await test("Shift + Enter is a new line; Escape and Done finish the edit too — and the last thing typed, even a moment before, is kept", async () => {
      const fixed = editBase + " — put right";
      await inPage(EDIT_OPEN, fixed);
      equal(await inPage(EDIT_THEN_KEY, "", "Enter", { shiftKey: true }), false, "Shift + Enter is left to the box: it makes a new line");
      equal(await inPage(EDIT_THEN_KEY, "", "Enter", { isComposing: true }), false, "and so is the Enter that confirms an input method's word");
      const two = fixed + "\nand a line under it";
      await inPage(EDIT_TYPE, "\nand a line under it");
      equal(await inPage(EDIT_THEN_KEY, "", "Enter"), true, "Enter is done");
      await main.waitFor(NO_BOX, 10_000);
      equal(await serverHas(two), true, "the note keeps its new line");

      // Typed, and out at once — before the pause that saves: kept all the same.
      const kept = two + " — kept";
      await inPage(EDIT_OPEN, two);
      equal(await inPage(EDIT_THEN_KEY, " — kept", "Escape"), true, "Escape is taken: it is done, not undone");
      await main.waitFor(NO_BOX, 10_000);
      equal(await serverHas(kept), true, "and what was typed a moment before is on the server");
      equal(await inPage(ROW, kept).then(row => row.note), kept, "and in the row");

      const byDone = kept + ", by Done";
      await inPage(EDIT_OPEN, kept);
      await inPage(EDIT_TYPE, ", by Done");
      await inPage(EDIT_PRESS, ".edit-done");
      await main.waitFor(NO_BOX, 10_000);
      equal(await serverHas(byDone), true, "Done closes the box with what was typed");
      equal(await inPage(ROW, byDone).then(row => row.note), byDone, "and the row shows it");
    });

    await test("Undo changes puts the note back as it was when the pencil was used — and that is saved too", async () => {
      const byDone = editBase + " — put right\nand a line under it — kept, by Done";
      await inPage(EDIT_OPEN, byDone);
      await inPage(EDIT_TYPE, " and a mistake");
      equal(await serverHas(byDone + " and a mistake"), true, "changed, and saved");
      equal(await inPage(EDIT_BOX).then(box => box.undo), true, "and the way back is on offer");
      await inPage(EDIT_PRESS, ".edit-undo");
      equal(await serverHas(byDone), true, "pressed: the server has what it had when the pencil was used");
      await main.waitFor(BOX_SAYS("Shift + Enter for a new line"), 10_000);
      same(await inPage(EDIT_BOX), { text: byDone, said: "Shift + Enter for a new line", undo: false, retry: false, done: "Done", focused: true }, "the box is as it was when it opened, and stays open");
      equal(await inPage(EDIT_THEN_KEY, "", "Enter"), true, "and Enter is done");
      await main.waitFor(NO_BOX, 10_000);
      equal(await inPage(ROW, byDone).then(row => row.note), byDone, "the row shows the note as it was");
    });

    await test("emptied, the box saves nothing — an empty note is not a note — and on the way out the note is as it was when the pencil was used", async () => {
      const byDone = editBase + " — put right\nand a line under it — kept, by Done";
      await inPage(EDIT_OPEN, byDone);
      const wrong = byDone + " and then all of it gone";
      await inPage(EDIT_TYPE, " and then all of it gone");
      equal(await serverHas(wrong), true, "changed, and saved");
      await inPage(EDIT_EMPTY);
      equal(await inPage(EDIT_BOX).then(box => box.said), "A note can’t be empty", "said under the box");
      await sleep(1200); // a pause in the typing, long enough to have saved anything else
      same(await inPage(EDIT_BOX), { text: "", said: "A note can’t be empty", undo: true, retry: false, done: "Done", focused: true }, "still empty, still open");
      equal((await serverNotes()).includes(wrong), true, "and nothing empty went to the server: it still has what it had");
      equal(await inPage(EDIT_THEN_KEY, "", "Enter"), true, "Enter is done");
      await main.waitFor(NO_BOX, 10_000);
      equal(await serverHas(byDone), true, "the note is as it was when the pencil was used");
      equal(await inPage(ROW, byDone).then(row => row.note), byDone, "and the row shows it");
    });

    await test("a save that does not arrive is said — Not saved, with Try again — the box stays open with what was typed, even on the way out", async () => {
      const byDone = editBase + " — put right\nand a line under it — kept, by Done";
      await inPage(() => {
        window.__realFetch = window.fetch;
        // The wire is stood in for: every change of a note is refused.
        window.fetch = (input, options) => (options && options.method === "PATCH")
          ? Promise.resolve(new Response(JSON.stringify({ error: "Update failed" }), { status: 500, headers: { "Content-Type": "application/json" } }))
          : window.__realFetch(input, options);
      });
      const wanted = byDone + " — not saved yet";
      await inPage(EDIT_OPEN, byDone);
      await inPage(EDIT_TYPE, " — not saved yet");
      await main.waitFor(BOX_SAYS("Not saved"), 10_000);
      equal(await inPage(EDIT_BOX).then(box => box.text), wanted, "what was typed is still in the box");
      equal(await inPage(EDIT_THEN_KEY, "", "Enter"), true, "Enter is taken");
      await sleep(1200); // long enough for a save to have gone, and the box to have gone with it
      same(await inPage(EDIT_BOX).then(box => [box.text, box.said, box.retry, box.done]), [wanted, "Not saved", true, "Done"], "but it is not done: the box stays, with what was typed, and says that it is not saved");
      equal((await serverNotes()).includes(wanted), false, "and the server does not have it");

      // The wire is back. Tried again, it is on the server — and then Enter is done.
      await inPage(() => { window.fetch = window.__realFetch; });
      await inPage(EDIT_PRESS, ".edit-retry");
      await main.waitFor(BOX_SAYS("Saved"), 10_000);
      equal(await serverHas(wanted), true, "tried again: it is on the server");
      equal(await inPage(EDIT_THEN_KEY, "", "Enter"), true, "and Enter is done");
      await main.waitFor(NO_BOX, 10_000);
      equal(await inPage(ROW, wanted).then(row => row.note), wanted, "the row shows it");
    });

    await test("drawn again from the server — the page reloaded — the note is as it was changed, and its row still says that it was edited", async () => {
      const wanted = editBase + " — put right\nand a line under it — kept, by Done — not saved yet";
      await main.reload(hello => hello.href === `http://localhost:${PORT}/`, 30_000);
      await main.waitFor(`typeof editContent === "function" && ${itemShown(wanted)}`, 20_000);
      const row = await inPage(ROW, wanted, true);
      that(row && row.open && !row.editing && row.note === wanted, "the note is as it was changed", JSON.stringify(row));
      that(row.edited && /^Edited \d/.test(row.edited) && row.markShown, "and its row says that it was edited, and when — from what the server keeps", JSON.stringify(row));
    });

    await test("the Join button's card says how another device joins, and the page has no box for it", async () => {
      const before = await inPage(() => {
        const button = document.querySelector(".qr-toggle");
        return {
          box: !!document.querySelector("#joinGuide, .join-guide"),
          last: document.querySelector(".container").lastElementChild.id,
          button: { text: button.innerText.trim(), title: button.title, svg: !!button.querySelector("svg"), shown: button.getBoundingClientRect().width > 0 },
          open: document.getElementById("qrCard").classList.contains("open"),
        };
      });
      equal(before.box, false, "no joining box on the page any more");
      equal(before.last, "loadMoreWrapper", "the list is what ends the page");
      that(before.button.shown && before.button.text === "Join" && before.button.svg, "there is a Join button, with an icon", before.button);
      check(/join/i.test(before.button.title), `which says what it is for: "${before.button.title}"`);
      equal(before.open, false, "its card is closed until the button is pressed");

      await inPage(() => toggleQR());
      await main.waitFor(`document.getElementById("qrCard").classList.contains("open") && (document.getElementById("qrImg").getAttribute("src") || "").startsWith("data:image")`, 10_000);
      const card = await inPage(() => ({
        text: document.getElementById("qrCard").innerText.replace(/\s+/g, " ").trim(),
        url: document.getElementById("qrUrl").textContent,
        passphrase: !document.getElementById("qrPassphrase").hidden,
        copy: document.getElementById("qrCopy").innerText.trim(),
        shown: document.getElementById("qrCard").getBoundingClientRect().width > 0,
      }));
      equal(card.shown, true, "pressed: the card is on the page");
      check(/^http:\/\/\d+\.\d+\.\d+\.\d+:\d+$/.test(card.url) && !card.url.startsWith("http://127."), `with the server's address on the network: ${card.url}`);
      check(/same network/i.test(card.text) && /browser/i.test(card.text) && /scan/i.test(card.text), "it says what to do: " + card.text.slice(0, 160));
      equal(card.passphrase, false, "no passphrase is set, so none is mentioned");
      equal(card.copy, "Copy address", "and the address can be copied");

      const copied = await inPage(() => new Promise(resolve => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: text => { window.__copied = text; return Promise.resolve(); } } });
        window.__copied = null;
        document.getElementById("qrCopy").click();
        setTimeout(() => resolve({ text: window.__copied, said: (document.querySelector(".notice-toast") || {}).textContent || "" }), 250);
      }));
      equal(copied.text, card.url, "Copy address puts the address on the clipboard");
      check(/address copied/i.test(copied.said), `and the page says so: ${copied.said}`);

      // A click anywhere else closes the card.
      await inPage(() => document.body.click());
      equal(await main.eval(`document.getElementById("qrCard").classList.contains("open")`), false, "a click elsewhere closes it");
    });

    await test("inside the app, the page carries the button for the app's settings, and it opens them", async () => {
      const gear = await inPage(() => {
        const button = document.getElementById("settingsBtn");
        const box = button.getBoundingClientRect();
        return {
          told: !!window.__INSTBYTE_DESKTOP__,
          marked: document.documentElement.classList.contains("in-desktop"),
          shown: box.width > 0 && box.height > 0,
          svg: !!button.querySelector("svg"),
          title: button.title,
        };
      });
      if (!gear.told) {
        // Not in the app: a browser, or a page standing in for the window.
        that(!gear.marked && !gear.shown, "outside the app the page has no such button", gear);
        return;
      }
      that(gear.marked && gear.shown && gear.svg && /Settings/.test(gear.title), "in the app: the button is on the page, with its icon", gear);

      await inPage(() => document.getElementById("settingsBtn").click());
      await session.page("settings").waitHello(hello => hello.href.includes("settings.html"), 15_000);
      await session.page("settings").waitFor(`!document.getElementById("app").hidden || !document.getElementById("welcome").hidden`, 10_000);
      equal(await main.eval("location.href"), `http://localhost:${PORT}/`, "the page stayed where it was: its link is answered, never followed");
      const opened = await session.app.cmd("windows");
      equal(opened.map(window => window.label).sort(), ["main", "settings"], "the settings window is open");
      check(opened.find(window => window.label === "settings").visible, "and on screen");

      // Pressed again while it is open: the same window comes forward, not a second one.
      await inPage(() => document.getElementById("settingsBtn").click());
      await sleep(400);
      equal((await session.app.cmd("windows")).map(window => window.label).sort(), ["main", "settings"], "still one settings window");
      await session.app.cmd("close_settings");
      await sleep(300);
    });

    await test("Broadcast says what it is before anything is shared", async () => {
      const button = () => inPage(() => {
        const start = document.getElementById("startBroadcastBtn");
        return { text: start.innerText.trim(), svg: !!start.querySelector("svg"), live: start.classList.contains("is-live"), title: start.title };
      });
      const idle = await button();
      equal(idle.text, "Broadcast", "the button says Broadcast");
      that(idle.svg && /screen/i.test(idle.title), "with an icon, and a tooltip that says what it does", idle.title);
      equal(idle.live, false, "nothing is being shared");

      // Pressed: what it is comes first, before anything is asked for.
      await inPage(() => { startBroadcast(); });
      const inApp = await main.eval(`!!window.__INSTBYTE_DESKTOP__`);
      equal(await main.waitFor(MODAL_TITLE), inApp ? "Broadcast" : "Broadcast your screen", "a dialog says what it is");
      const said = await main.eval(`({
        message: document.querySelector(".modal-message").textContent,
        buttons: [...document.querySelectorAll(".modal-actions .modal-btn")].map(b => b.textContent),
      })`);
      check(/shares your screen live/i.test(said.message) && /floating window/i.test(said.message), "what it does: " + said.message.slice(0, 120));
      check(/save a frame/i.test(said.message) && /raise a hand/i.test(said.message), "and what the others can do with it");
      equal(said.buttons.join(","), inApp ? "Cancel,Open in browser" : "Cancel,Start broadcasting", "the way back, and the way on");

      // Cancelled: nothing happens.
      await inPage(() => [...document.querySelectorAll(".modal-actions .modal-btn")].find(b => b.textContent === "Cancel").click());
      await main.waitFor(`!document.querySelector(".modal-overlay")`);
      await sleep(300);
      const cancelled = await button();
      that(cancelled.text === "Broadcast" && !cancelled.live, "cancelled: nothing is shared", cancelled);

      const goOn = async () => {
        await inPage(() => { startBroadcast(); });
        await main.waitFor(MODAL_TITLE);
        await inPage(() => document.querySelector(".modal-ok").click());
        await main.waitFor(`!document.querySelector(".modal-overlay")`);
      };

      if (inApp) {
        // The app's window cannot share a screen; the shell is asked for this
        // page in the default browser. Under the test hook the request is kept
        // for this round to read, and no browser is opened.
        equal(await session.app.cmd("browser_requests"), [], "cancelled: the shell was asked for nothing");
        check(/cannot share a screen/i.test(said.message) && /browser/i.test(said.message), "in the app: that this window cannot, and where to go");
        await goOn();
        let asked = [];
        for (let waited = 0; waited < 20 && asked.length === 0; waited++) {
          asked = await session.app.cmd("browser_requests");
          if (asked.length === 0) await sleep(150);
        }
        equal(asked.map(url => url.replace(/\/$/, "")), [`http://localhost:${PORT}`], "gone on with: the shell was asked for this page in a browser");
        equal(await main.eval("location.href"), `http://localhost:${PORT}/`, "and the page is where it was");
        const after = await button();
        that(after.text === "Broadcast" && !after.live, "nothing is shared from this window", after);
      } else {
        // A browser: the screen is asked for only once the way on is taken.
        check(/the browser asks which screen or window/i.test(said.message) && /until you press Stop/i.test(said.message), "in a browser: what comes next, and how it ends");
        await inPage(() => {
          navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("no microphone here", "NotAllowedError"));
          window.__screenAsks = 0;
          navigator.mediaDevices.getDisplayMedia = () => {
            window.__screenAsks += 1;
            return Promise.resolve({ getTracks: () => [{ stop() {} }], getVideoTracks: () => [{ addEventListener() {} }], getAudioTracks: () => [] });
          };
        });
        const status = async () => (await fetch(`http://127.0.0.1:${PORT}/broadcast/status`)).json();
        equal((await status()).live, false, "nobody is broadcasting");

        await goOn();
        await main.waitFor(`document.getElementById("startBroadcastBtn").classList.contains("is-live")`, 10_000);
        const live = await inPage(() => ({
          asks: window.__screenAsks,
          text: document.getElementById("startBroadcastBtn").innerText.trim(),
          svg: !!document.getElementById("startBroadcastBtn").querySelector("svg"),
          live: document.getElementById("startBroadcastBtn").classList.contains("is-live"),
          bar: document.getElementById("broadcastBar").style.display,
          label: document.getElementById("broadcastLabel").textContent,
          end: document.getElementById("broadcastEndBtn").style.display,
        }));
        equal(live.asks, 1, "gone on with: the screen was asked for, once");
        equal([live.text, live.svg, live.live], ["Stop", true, true], "and the button is the way to stop it");
        equal([live.bar, live.label, live.end], ["block", `${NAME} is broadcasting their screen`, "inline-block"], "the bar at the top says so, with the way to end it");
        equal((await status()).live, true, "and the server knows");

        await inPage(() => stopBroadcast());
        const stopped = await button();
        that(stopped.text === "Broadcast" && !stopped.live && /Broadcast/.test(stopped.title), "stopped: the button is what it was", stopped);
        equal((await status()).live, false, "and the server knows that too");

        // A prompt closed without a choice is a choice: nothing is said, nothing is asked again.
        await inPage(() => {
          navigator.mediaDevices.getDisplayMedia = () => Promise.reject(new DOMException("the prompt was closed", "NotAllowedError"));
        });
        await inPage(() => { startBroadcast(); });
        await main.waitFor(MODAL_TITLE);
        await inPage(() => document.querySelector(".modal-ok").click());
        await sleep(400);
        equal(await main.eval(`!!document.querySelector(".modal-overlay")`), false, "a prompt closed without a choice says nothing");
        equal((await button()).live, false, "and nothing is shared");

        // Anything else that goes wrong is said.
        await inPage(() => {
          navigator.mediaDevices.getDisplayMedia = () => Promise.reject(new DOMException("no screen to be had", "NotReadableError"));
        });
        await inPage(() => { startBroadcast(); });
        await main.waitFor(MODAL_TITLE);
        await inPage(() => document.querySelector(".modal-ok").click());
        equal(await main.waitFor(MODAL_TITLE), "Instbyte", "what went wrong is said");
        check(/could not be shared: no screen to be had/i.test(await main.eval(`document.querySelector(".modal-message").textContent`)), "and why");
        await inPage(() => document.querySelector(".modal-ok").click());
        await main.waitFor(`!document.querySelector(".modal-overlay")`);

        // And where the browser cannot share a screen at all, that is said too.
        await inPage(() => {
          navigator.mediaDevices.getDisplayMedia = undefined;
        });
        await inPage(() => { startBroadcast(); });
        await main.waitFor(MODAL_TITLE);
        await inPage(() => document.querySelector(".modal-ok").click());
        equal(await main.waitFor(MODAL_TITLE), "Instbyte", "a browser with no screen to share says so");
        check(/cannot share a screen/i.test(await main.eval(`document.querySelector(".modal-message").textContent`)), "in as many words");
        await inPage(() => document.querySelector(".modal-ok").click());
        await main.waitFor(`!document.querySelector(".modal-overlay")`);
      }

      // The other side of it — watching. The panel hangs under the header and
      // the bar of the broadcast, which carries the way out of it, and nothing
      // is over its buttons.
      const watching = await inPage(() => new Promise(resolve => {
        window.scrollTo(0, 0);
        showBroadcastBar({ uploader: "amy" });
        joinBroadcast();
        setTimeout(() => {
          const panel = document.getElementById("viewerPanel");
          const bar = document.querySelector(".topbar").getBoundingClientRect();
          const leave = panel.querySelector(".viewer-close-btn");
          const box = leave.getBoundingClientRect();
          const seen = {
            shown: panel.style.display,
            label: document.getElementById("viewerLabel").textContent,
            below: panel.getBoundingClientRect().top >= bar.bottom,
            leaveOnTop: leave.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)),
            joinHidden: document.getElementById("broadcastJoinBtn").style.display === "none",
            icons: [...panel.querySelectorAll(".viewer-panel-actions button")].every(button => button.querySelector("svg")),
          };
          leaveBroadcast();
          document.getElementById("broadcastBar").style.display = "none";
          resolve(seen);
        }, 250);
      }));
      that(watching.shown === "flex" && watching.label === "amy is broadcasting their screen", "watching: the panel is on, named for who is broadcasting", watching);
      that(watching.below && watching.leaveOnTop && watching.joinHidden, "under the header and the bar, with its buttons on top of everything under them", watching);
      equal(watching.icons, true, "its buttons drawn with icons");
    });
  } finally {
    await session.dispose();
  }
}