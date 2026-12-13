<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" alt="Instbyte" width="112" height="112">
</p>

<h1 align="center">Instbyte</h1>

<p align="center">
  <strong>A local app for sharing notes, files and your screen with every device on your network.</strong><br>
  It runs on your Mac and keeps everything in a folder you choose.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/macOS-11%2B%20%C2%B7%20Apple%20Silicon-1d1d21?style=flat-square" alt="macOS 11 or later, Apple Silicon">
  <img src="https://img.shields.io/badge/license-MIT-2563eb?style=flat-square" alt="License: MIT">
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<img src="docs/screenshots/hero.webp" alt="The Instbyte app on a Mac. A timeline of days sits on the left. A box to type in sits above the list; below it, one record is unfolded: a note, the picture sent with it, and two files.">

## It is a local app

Instbyte is a Mac app you double-click. The server is part of the app and runs on your Mac, in the background. There is no account, and no cloud service in between.

- **Your data is a folder.** Notes, files and the index live in a directory you pick — `~/Documents/Instbyte` by default. Copy it to back it up, delete it to forget it: nothing is kept anywhere else. Every note is also written to disk as a Markdown file, next to the uploads; the files sent with it are links in that file.
- **The main window is the whole app.** Type, paste or drop into the box, then send: it is shared. Close the window and the server keeps running from the menu bar; `⌘Q` stops it.
- **Other devices need only a browser.** Nothing to install, nothing to pair.

## Any device on the network can join

<img src="docs/screenshots/lan.webp" alt="The Instbyte window with the Join card open — a QR code and the address http://192.168.1.8:3000 — two files waiting in the box above the list, and, on a phone beside it, the same list.">

On the same network, any device opens one address in its browser, or scans the code under **Join**.

1. Open Instbyte on a Mac. The first time, macOS may ask whether it may reach the local network and accept incoming connections: choose **Allow**.
2. On another device, scan the QR code or open the address shown — `http://192.168.1.8:3000`, for instance.
3. Type or paste something into the box, then send it. It appears on every open page at once.

Phones and tablets get a layout of their own and can be added to the home screen like an app. Devices do have to be able to reach each other: a guest network, or a router with client isolation turned on, keeps them apart.

## What you can do

- **A box, as a chat has it.** Type a note; paste or drop files and pictures anywhere on the page, and each waits in the box as a small chip. Nothing is shared until you send — and send waits for a file that is still arriving. What is in the box is still there after the page reloads; take a chip out to drop that file.
- **One line each.** A note shows its first line, a file its name and size, so a long history stays scannable. A click unfolds the whole of it.
- **A note and the files sent with it are one record.** Folded, it is one line: the note's first line and a small icon for each file. Unfolded, it shows the whole record: the note (as Markdown when it is written that way), its pictures, and a line for each file that opens or previews it. Deleting, pinning or moving it takes the whole record.
- **A timeline of days.** Every day that has items, under its month. A click brings a whole day into the list; **Latest** goes back to the newest items. On a narrow screen the timeline is a drawer behind the clock icon.
- **Read it in place.** Markdown, syntax-highlighted code, images, video, audio, PDFs and text files open in the page, with nothing to download first.
- **Find it again.** Full-text search across all channels. Channels in any language, with optional titles. Pinned items survive *Clear channel* and automatic cleanup.
- **Share from the terminal as well.** `instbyte send` and `instbyte watch` reach the app's server with `--server http://localhost:<port>`.
- **Change your mind.** The delete icon sends a record to the trash, not away: undo it from the line at the bottom for a few seconds, or open the trash — the button at the end of the channel bar, with a count — to look at what is in there, copy it, or put it back. A note is changed where it lies: its pencil opens it as a box in its row, and what you type is saved as you type it — *Saved* says so underneath. Enter is done, Shift+Enter is a new line, and Esc or *Done* finish as well; nothing typed is thrown away, *Undo changes* takes the note back to what it was, and the row says *edited*, on every device.
- **Broadcast your screen**, live, to everyone who has the page open.
- **See who is there.** How many devices are connected, and how many have read an item.

<img src="docs/screenshots/day.webp" alt="A day opened from the timeline — Friday, 11 December 2026, with twelve items — the first of them unfolded to show highlighted TypeScript code.">

<img src="docs/screenshots/trash.webp" alt="The trash, opened from its button at the end of the channel bar — the count is on the button: eight deleted records, each with the channel it came from; one note unfolded, and every row with Copy and Put back. Empty trash sits above the list.">

<img src="docs/screenshots/edit.webp" alt="A note changed where it lies: the pencil on its row has opened it as a box, with a second line typed in; under the box it says Saved, with Undo changes and Done — and the row is marked edited.">

## Dark mode

<img src="docs/screenshots/dark.webp" alt="The Instbyte window in dark mode, with the same record unfolded: its note, picture and files.">

It follows the system. The button in the header sets it by hand.

## Settings

<img src="docs/screenshots/settings.webp" width="760" alt="The settings window, in Chinese: the server is running at http://192.168.1.8:3000 on port 3000, and the data directory is /Users/alex/Documents/Instbyte.">

The settings window is in Chinese. The gear at the top right of the main window opens it, and so do **Instbyte → Settings…** and `⌘,`.

| Tab | What it covers |
|---|---|
| 常规<br>General | Server on or off, its address on the network, the port, the data directory, start at login, keep running after the window is closed |
| 共享<br>Sharing | An access passphrase, how long items are kept (24 hours by default; up to 30 days, or never), the maximum file size (2 GB) |
| 外观<br>Branding | Name, primary colour, logo |
| 高级<br>Advanced | The WebRTC ICE servers, and the config file as JSON |
| 关于<br>About | Versions |

## Get the app

### Build it

You need a Mac with Apple Silicon, [Node.js](https://nodejs.org) 18 or later, Rust (`rustup`) and the Xcode Command Line Tools.

```bash
npm ci
npm run desktop:build
```

The first build fetches a pinned Node runtime and compiles the shell. At the end it says where the app and the disk image are:

```
…/bundle/macos/Instbyte.app
…/bundle/dmg/Instbyte_<version>_aarch64.dmg
```

Drag `Instbyte.app` into `/Applications`. It is signed for the Mac that built it. On any other Mac, macOS asks for it to be allowed once, under *System Settings → Privacy & Security* — sign and notarize the app first to spare people that.

### First run

<img src="docs/screenshots/welcome.webp" width="520" alt="The first-run window, in Chinese: a welcome, the data directory /Users/alex/Documents/Instbyte, port 3000, and a button that says Start sharing.">

1. Open **Instbyte** and choose a folder for your data and a port. If the port is taken, the next free one is used and remembered.
2. Click **开始共享**.
3. From then on, opening the app starts the server and goes straight to the main window.

### Without the app

The same server runs on any machine with Node.js 18 or later:

```bash
npx instbyte
```

Data and settings live in the folder you run it from. For a passphrase, retention, branding, Docker and reverse proxies, see the [Deployment Guide](docs/deployment.md) and the [upstream README](https://github.com/mohitgauniyal/instbyte#configuration).

## Where the data lives

```
~/Documents/Instbyte/
├── db.sqlite               index of every item
├── instbyte.config.json    sharing settings
├── .runtime.json           address of the running server
├── .tmp/                   files in the box, waiting to be sent
└── uploads/
    └── 2026/12/
        ├── 1765432101234-a1b2c3-report.pdf        an uploaded file
        └── instbyte-20261211-101500-42-notes.md   a note, with a header
```

Files are filed by year and month. Files in `uploads/` that Instbyte did not write are never touched. A file pasted or dropped into the box is written to `.tmp/` at once, and moved into `uploads/` when it is sent.

A record in the trash is still in the folder. Its note's `.md` leaves `uploads/` when it is deleted — the folder holds what is shared — and is written again when the record is put back; its files stay where they are, so putting it back is a moment's work.

## How it works

```
Instbyte.app
├── Tauri shell (Rust)      the windows, the menu bar, the settings; starts and watches the server
├── Node runtime            bundled, so there is nothing to install
└── server/ + client/       the same code as `npx instbyte`
```

The main window shows the web UI from `http://localhost:<port>`. Every other device gets that same page over the network:

```
        +------------------------------+
        |  Mac                         |
        |  Instbyte.app - server :3000 |
        +---------------+--------------+
                        |   your network
        +---------------+----------------+
        |               |                |
     phone           laptop           tablet
    browser         browser          browser
```

## Keyboard shortcuts

| Key | Action |
|---|---|
| `Enter` | Send. `Shift + Enter` starts a new line |
| `Ctrl/Cmd + Enter` | Send |
| `Ctrl/Cmd + K` | Jump to the box |
| `/` | Search, outside text fields |
| `Enter` or `Space` on a row | Unfold it, or fold it |
| `Ctrl/Cmd + C` | Copy the unfolded note, when nothing is selected |
| `Tab` | Next channel |
| `Esc` | Fold the open row; close a preview, a menu or a dialog |

## Good to know

- **It is plain HTTP, for a network you trust.** Notes and files go only between your Mac and the devices that connect to it. To reach it from outside, put it behind a reverse proxy — see the [Deployment Guide](docs/deployment.md#reverse-proxy).
- **Broadcast opens your browser.** The app's own window cannot capture a screen, so **Broadcast** opens the page at `http://localhost:<port>` in your default browser, where it can. Everyone else watches from their browser.
- **A file in the box is already on your Mac.** The browser does not keep it: a pasted or dropped file goes to `.tmp/` in the data folder at once, and into `uploads/` only when it is sent, so nothing is shared before you send. A chip taken out of the box deletes its file. One left in a box that is never sent goes with the next cleanup, after the retention time. The box is remembered by the browser it was typed in: a reload loses nothing, but a draft does not show on other devices.
- **The trash is emptied by you, or by time.** *Empty trash* asks first, then removes what is in it for good. The retention time applies to the trash as to everything else: a record goes when it is as old as the retention time, however recently it was deleted — with the default 24 hours, that can be soon after. *Clear channel* is not the trash: it removes at once, keeps what is pinned, and leaves what is already in the trash. For scripts, `DELETE /item/<id>` sends a record to the trash and `POST /item/<id>/restore` brings it back; `DELETE /item/<id>?forever=1` removes it at once, as before.
- **Broadcast uses a public STUN server** by default, to find its way across subnets. On a network with no way out, set the ICE servers to `[]` under 高级.
- **Built and tested on macOS 26 with Apple Silicon.** The bundle declares macOS 11 or later. Intel needs an `x86_64` build of the bundled server.
- **The page has no bridge into the app.** It is served to every device on the network, so it is given none: what it can do is follow a link such as `instbyte://settings`, which the app answers and never navigates to.

## Development

```bash
npm run desktop:dev      # the app, rebuilt as you edit
npm run desktop:test     # rounds that drive the real app windows
npm test                 # the server
```

How the shell is put together, how it is tested and what it cannot do is in the [Desktop App Guide](docs/desktop-app.md). The terminal side is in [Terminal Usage](docs/terminal-usage.md).

## Credits

A fork of [Instbyte](https://github.com/mohitgauniyal/instbyte) by Mohit Gauniyal, with the macOS app on top. MIT — see [LICENSE](LICENSE).