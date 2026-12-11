/**
 * desktop/test/compose.mjs
 *
 * Typing in the app window: the web UI in WebKit, used as it is every day.
 * The box grows with what is typed, Enter sends and Shift+Enter starts a new
 * line, the list keeps those line breaks — once a row is unfolded, for a row
 * shows one line until then. "+" for a channel works there —
 * the webview answers window.prompt with null, so the page asks in itself —
 * and what cannot be undone asks first. The bottom of the page says how
 * another device joins.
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
  seedSettings(home, { port: PORT });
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

    await test("the box is one line, grows with the text, and stops at half the window", async () => {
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
        return {
          one,
          six,
          many,
          overflow,
          limit: Math.round(window.innerHeight / 2),
          after: type(""),
          button: Math.round(document.querySelector(".composer button").getBoundingClientRect().height),
        };
      });
      check(sizes.one < 48, `one line is ${sizes.one}px`);
      check(sizes.six > sizes.one + 4 * 19 && sizes.six < sizes.one + 6 * 21, `six lines are ${sizes.six}px`);
      equal(sizes.many, sizes.limit, "no taller than half the window");
      equal(sizes.overflow, "auto", "and it scrolls there");
      equal(sizes.after, sizes.one, "empty again: one line");
      check(Math.abs(sizes.button - sizes.one) <= 3, `Send is as tall as the line beside it (${sizes.button}px against ${sizes.one}px)`);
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
      check(folded.length >= 4 && folded.every(note => !note.open && note.height <= 44), "every row is one line", JSON.stringify(folded));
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

    await test("the bottom of the page says how another device joins", async () => {
      const guide = await inPage(() => {
        const el = document.getElementById("joinGuide");
        const page = document.documentElement;
        const qr = document.getElementById("joinQr");
        return {
          present: !!el,
          text: el ? el.innerText.replace(/\s+/g, " ").trim() : "",
          url: document.getElementById("joinUrl").textContent,
          passphrase: !document.getElementById("joinPassphrase").hidden,
          qr: (qr.getAttribute("src") || "").slice(0, 22),
          last: el ? el.nextElementSibling === null && Math.abs(document.querySelector(".container").getBoundingClientRect().bottom - el.getBoundingClientRect().bottom) <= 2 : false,
        };
      });
      that(guide.present && guide.last, "the guide is there, as the last thing on the page", { present: guide.present, last: guide.last });
      check(/^http:\/\/\d+\.\d+\.\d+\.\d+:\d+$/.test(guide.url) && !guide.url.startsWith("http://127."), `with the server's address on the network: ${guide.url}`);
      check(/same network/i.test(guide.text) && /browser/i.test(guide.text) && /scan/i.test(guide.text) && /nothing to install/i.test(guide.text), "it says what to do: " + guide.text.slice(0, 160));
      that(guide.qr.startsWith("data:image"), "and a QR code of it", guide.qr);
      equal(guide.passphrase, false, "no passphrase is set, so none is mentioned");
    });
  } finally {
    await session.dispose();
  }
}