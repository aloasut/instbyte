# Desktop App (macOS)

Instbyte as a double-clickable Mac app: open it, pick a folder, share. No terminal, no Node.js to install.

```
Instbyte.app
├── Tauri shell (Rust)          windows, menu bar, settings, starts and watches the server
├── Node runtime                bundled, nothing to install
└── server/ + client/           the same code as `npx instbyte`
```

The **main window is the web UI**, served on `http://localhost:<port>` by a server process the app runs in the background. Everything configurable lives in the **settings window** — the gear at the top right of the main window, **Instbyte → Settings…**, or `⌘,`. Other devices connect over the LAN exactly as they always do.

## Build

Requirements: Node.js 18+, Rust (`rustup`) and Xcode Command Line Tools. Only macOS on Apple Silicon is exercised so far.

```bash
npm ci
npm run desktop:build
```

The first build downloads the pinned Node runtime and compiles the shell, which takes a few minutes. Tauri prints the output paths at the end:

```
…/release/bundle/macos/Instbyte.app
…/release/bundle/dmg/Instbyte_1.14.0_aarch64.dmg
```

Drag `Instbyte.app` into `/Applications`. With a shared Cargo target directory (common on development machines) the paths are under that directory instead of the project — go by what the build prints.

The app is ad-hoc signed for the Mac it was built on. To hand the `.dmg` to someone else, sign and notarize it first; otherwise macOS asks them to allow it in *System Settings → Privacy & Security*.

### What the build does

`npm run desktop:prepare` runs automatically before `tauri dev` / `tauri build`:

1. Downloads Node **v22.23.5** (SHA-256 verified, cached) → `src-tauri/binaries/instbyte-server-<target>`
2. Stages `server/`, `client/`, the sidecar entry and `package.json` → `desktop-runtime/app/`
3. Installs production dependencies into that folder

Both locations are build output and git-ignored. `npm run desktop:clean` removes them.

## First run

1. Open **Instbyte**. The settings window opens in its welcome form.
2. Choose a **data directory** — `~/Documents/Instbyte` is suggested — and a **port** (3000 by default).
3. Click **开始共享**.

macOS may then ask whether to allow incoming network connections. Choose **Allow**; that is what lets other devices reach the server.

From then on, opening the app starts the server and the main window goes straight to the web UI.

## Settings

The gear at the top right of the main window; **Instbyte → Settings…** (`⌘,`); or **设置…** in the menu bar icon's menu. The first two open the same window.

| Section | What it covers |
|---|---|
| 常规 (General) | Server state, LAN address, **port**, **data directory**, start at login, keep running after the window is closed, open in browser at start, config file and logs |
| 共享 (Sharing) | Access password, retention, max file size — written to `instbyte.config.json` |
| 外观 (Branding) | App name, primary colour, logo |
| 高级 (Advanced) | WebRTC ICE servers, the raw `instbyte.config.json` |
| 关于 (About) | Versions, links |

Changes to sharing, branding and advanced settings restart the server, because it reads `instbyte.config.json` once at start. A new port takes effect on the next restart too; the settings window says so.

### Ports

If the preferred port is taken — another Instbyte, a dev server, anything — the app moves to the next free one and remembers it, so the address does not drift again. The address shown in the settings window and under the menu bar icon is always the one in use.

### Data directory

Everything the server persists lives in the folder you chose:

```
<data>/
├── db.sqlite               index of every shared item
├── instbyte.config.json    sharing settings
├── .runtime.json           address of the running server
├── branding/               a custom logo, when one was chosen
├── .tmp/                   files put in the box, waiting to be sent
└── uploads/
    └── 2026/12/
        ├── 1765432101234-a1b2c3-report.pdf       uploaded file
        └── instbyte-20261211-101500-42-notes.md  text item
```

A file put in the box is written to `.tmp/` the moment it is pasted or dropped — the browser keeps nothing of it — and moved into `uploads/` when the entry is sent. One taken back out of the box is deleted at once; one never sent goes with the next cleanup, by the same retention time.

The delete icon sends an entry to the trash rather than away. In the folder, a note in the trash has no `.md` in `uploads/` — the folder holds what is shared — and gets it back, written again, when the entry is put back; its files never move. What is in the trash goes for good with *Empty trash*, with the retention time (by the entry's own age), with the deletion of its channel, or when a script asks for it: `DELETE /item/<id>?forever=1`. An older `db.sqlite` gains the one column the trash needs, `deleted_at`, the first time the server opens it.

To move to another folder: **常规 → 数据目录 → 更改…**. The existing content can be copied over; the old folder is left in place as a backup.

Two small files are kept outside it, where macOS expects them:

- `~/Library/Application Support/com.instbyte.desktop/settings.json` — data directory, port, launch options
- `~/Library/Logs/com.instbyte.desktop/server.log` — what the server printed

## Window behaviour

- **Closing the main window** hides it; the server keeps running and the menu bar icon stays. Click the icon (or the Dock icon) to bring the window back. Can be changed in settings.
- **Closing the settings window** only closes it, as the first run does once a folder is chosen. The gear in the main window, the icon's menu in the menu bar, the Dock icon and **⌘,** bring it back; before a folder has been chosen, that is the welcome.
- **The web UI has no bridge into the app.** It is served to every device on the network, so it is given none. What it can do is follow a link, and the shell answers two: `instbyte://settings` opens the settings window, `instbyte://open-in-browser` opens `http://localhost:<port>` in the default browser. Neither is ever navigated to. The page shows its settings button only when the shell has said it is in the app (`window.__INSTBYTE_DESKTOP__`, set before the page is read); in any other browser there is no such button.
- **⌘Q, or Quit in the Dock's menu** stops the server and quits — with a window open, with the window closed, on first run, with no window at all. Stopping is a matter of milliseconds; the server ends the pages' connections itself instead of waiting for them.
- **When the server cannot start** — a folder that cannot be written, a port range that is taken — the main window comes forward and says why, with **重试** and **打开设置**.
- **Start at login** launches the app in the background without showing a window.
- Files you click in the UI are saved to `~/Downloads` and revealed in Finder.
- Links to other sites open in your default browser.

## Develop

```bash
npm run desktop:dev     # prepares the payload, then `tauri dev`
```

The shell's code is in `src-tauri/src`:

| File | Role |
|---|---|
| `server.rs` | Starts the sidecar, picks the port, watches `/health`, restarts after a crash, keeps the log |
| `windows.rs` | Main window (the web UI), settings window, downloads, external links |
| `menu.rs` | Menu bar and menu bar icon |
| `commands.rs` | Everything the settings window can ask the shell to do |
| `settings.rs`, `data.rs`, `paths.rs` | App settings, the data directory and `instbyte.config.json`, locating the bundled payload |
| `util.rs` | Writing files safely, and the guard that keeps a panic inside the system's callbacks from taking the app down |
| `test_hook.rs` | The test hook of debug builds; nothing in a release build |

The local pages the shell shows are plain HTML/JS in `desktop/ui/` — no bundler.

The system's own callbacks — a click on the Dock icon, which is an Apple event; a window closing; a page's command — are made from inside AppKit and WebKit, where nothing catches a Rust panic: one there aborts the process, the server with it. So those callbacks run inside `util::guard`, and the app prints through `log_line!`, which does not mind a stderr that cannot be written to (`eprintln!` panics then). That was a real crash: a debug build that had outliven the test that launched it aborted the moment the Dock icon was clicked.

To change the icons, edit the geometry in `scripts/make-icons.py`, run it (needs Pillow), then regenerate the bundle icons:

```bash
python3 scripts/make-icons.py
npx tauri icon src-tauri/icons/app-icon.png -o src-tauri/icons
```

## Test the app

```bash
npm run desktop:prepare            # once: stage what the app runs
cd src-tauri && cargo build && cd ..   # once: the debug build the tests drive
npm run desktop:test               # every round
npm run desktop:test -- boundaries # one round
```

The rounds live in `desktop/test/`. Each one starts the app — or just its server — on a throwaway HOME, so real settings and data are never touched. The app's windows appear on screen while a round runs; they have to, to be real. A clean run removes its HOMEs; a failed one keeps them, each with its `server.log`.

No round runs while another Instbyte is open: the script stops before the first round and says so. The app keeps to one instance, so a launch of the test's own would only reach that one — and its server is not a test's to touch. A round finds the servers it acts on as the children of the app it started itself, never by name.

A crash report written while a round runs is named under that round, in `~/Library/Logs/DiagnosticReports`: an app that crashed shows as checks failing one after another, and the report says what happened.

| Round | What it asks of it |
|---|---|
| `smoke` | The shell: first run, quit and reopen, a port that is taken, a server that crashes, files it cannot make sense of, start and stop in quick succession |
| `boundaries` | The server over HTTP and websockets: values of the wrong type, messages that used to take it down, names in any script, search wildcards, size limits, the rate limit, a passphrase, config that makes no sense |
| `preview` | The web UI in the real app window (WebKit): a 400-megapixel picture, files that lie or did not finish, text in other encodings, notes with markup in them, 5 MB of text, every preview button |
| `volume` | A data directory with a history: 4,000 notes (200 of them 100 KB), 200 files, mirrors missing or out of date, orphans — coming up on it, listing, search, edits, clearing the channel |
| `compose` | Typing in the app window: the box grows with the text, Enter sends and Shift+Enter starts a new line; a file put in the box waits there — on the server, in its `.tmp` — and nothing is shared until Send, which sends the text and the files as one entry: one row in the list, one document on disk; what is in the box outlives a reload; a file taken back out of the box is gone from the server too; nothing is sent while a file is still on its way up; a file the server will not take stays on its chip, and the rest is sent without it; a paste anywhere on the page goes into the box; notes keep their line breaks once their row is unfolded, "+" for a channel asks in the page (the webview answers `window.prompt` with null), what cannot be undone asks first; the delete icon destroys nothing — a note goes to the trash, off the page and with its document out of the folder, and the line at the bottom takes it back; the trash lists what was deleted, newest first and with the channel each came from, an entry unfolds there, Put back returns one to its channel, Empty trash asks first and then removes rows, files and documents, and a paste while the trash is on show goes back to the list, into the box; a note is changed where it lies — the pencil opens it as a box in its row, what is typed there is saved as it is typed and said so, Shift+Enter is a new line, Enter, Escape and Done keep the last thing typed, Undo changes puts the note back, an empty note is never saved, a save that does not arrive keeps the box open until Try again, and after a reload the row still says that it was edited; the Join button's card says how another device joins and the page has no box for it; inside the app the gear opens the settings window; Broadcast says what it is before anything is shared — in the app it offers a browser, elsewhere it asks for the screen |
| `timeline` | The timeline beside the list and rows of one line, in the real app window: notes on thirty-three days across a year and a half are listed newest first under their months, an entry brings its whole day into the list, the day on top of the window is the one marked while the list scrolls and the timeline follows along, a month folds away; a row unfolds on a click and folds on a click anywhere else; a copy — button, click on the open note, ⌘C — gives the text as it was shared |
| `lifecycle` | The system talking to the app: the Dock icon clicked, ⌘Q, a quit from outside (as from the Dock's menu) — with the window shown, closed, the settings open, on first run — and an app that has outlived the process that launched it. Every one ends with the server gone and the port free |
| `packaged` | Not one of the default rounds: `npm run desktop:test -- packaged` runs the release bundle from `npm run desktop:build` as it is handed over — complete, signed, serving, the trash of its server at work, no test hook in it |

`preview` and `volume` use files made when they run: `desktop/test/make-fixtures.py` (needs Pillow; ffmpeg adds the video and audio) writes into the round's temporary folder, so nothing large is kept in the repository. `lifecycle` compiles `desktop/test/quittool.m` with `cc` on its first run: a six-line tool that asks another app to quit the way the Dock does, which needs no Automation permission, unlike `osascript`.
A debug build carries a test hook: when it is started with `INSTBYTE_DESKTOP_TEST_CONTROLLER=http://127.0.0.1:<port>`, it runs the JavaScript a test sends inside its windows and reports back — and lets a test do what otherwise only the system does: ⌘Q, the click on the Dock icon. On first run the page asks for a name before it shows anything; the harness answers it when a page comes up, unless the round asks to see the question. A release build has none of it, and a debug build started normally never opens the connection either.

To see why the app did something, start a debug build with `INSTBYTE_DESKTOP_TEST_TRACE=1` and read its stderr: every page load and every window event is printed there.

## Limits

- Apple Silicon only has been tested; Intel needs the `x86_64-apple-darwin` sidecar and a `--target x86_64-apple-darwin` build.
- Screen broadcast relies on `getDisplayMedia`, which the webview does not support: WebKit has it behind a private switch only. **Broadcast** in the main window says so, and offers to open the page in the default browser, where it works. **在浏览器中打开** in the menu does the same.
- The app is not notarized. It runs without warnings on the Mac it was built on.