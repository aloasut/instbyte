/**
 * desktop/test/compose.mjs
 *
 * Typing in the app window: the web UI in WebKit, used as it is every day.
 * The box grows with what is typed, Enter sends and Shift+Enter starts a new
 * line, the list keeps those line breaks — once a row is unfolded, for a row
 * shows one line until then. "+" for a channel works there —
 * the webview answers window.prompt with null, so the page asks in itself —
 * and what cannot be undone asks first.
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