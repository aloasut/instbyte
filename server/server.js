const cleanup = require("./cleanup");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const cookieParser = require("cookie-parser");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");

let sharp = null;
try { sharp = require("sharp"); } catch (e) { }

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const multer = require("multer");
const path = require("path");
const db = require("./db");
const { pickLanIP } = require("./netutil");

const config = require("./config");


const storage = require("./storage");
const { runStartupMaintenance } = require("./migrate");

const UPLOADS_DIR = storage.UPLOADS_DIR;

const CLIENT_DIR = path.join(__dirname, "../client");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
// A pass that took something out of the trash tells the pages, so that the
// count on the trash's button does not show what is no longer there.
cleanup.onTrashChanged(() => io.emit("trash-changed"));

// Every connection the server accepted, websockets included, for the day it
// shuts down (see there).
const liveSockets = new Set();
server.on("connection", socket => {
  liveSockets.add(socket);
  socket.once("close", () => liveSockets.delete(socket));
});

app.use(helmet({
  contentSecurityPolicy: false  // disable CSP for now — it would block CDN scripts
}));

app.use((req, res, next) => {
  if (req.path === '/upload' || req.path === '/stage') return next();

  const ct = req.headers['content-type'] || '';

  if (ct.startsWith('text/plain')) {
    return express.text({ limit: '10mb' })(req, res, next);
  }

  express.json()(req, res, next);
});

app.use(cookieParser());
app.use(requireAuth);
app.use("/uploads", (req, res, next) => {
  const ext = req.path.split('.').pop().toLowerCase();
  if (FORCE_DOWNLOAD_EXTENSIONS.has(ext)) {
    const filename = path.basename(req.path);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  }
  next();
}, express.static(UPLOADS_DIR));
app.use(express.static(CLIENT_DIR));

// Uploads land in uploads/YYYY/MM, bucketed by the moment they arrive.
const upload = multer({
  // Browsers and the CLI send the file name as raw UTF-8. multer defaults to
  // latin1, which turns "文档.txt" into mojibake on disk and in the UI.
  defParamCharset: "utf8",
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = path.join(UPLOADS_DIR, storage.monthBucket(Date.now()));
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      // Not over a file that is already there, whatever its name.
      cb(null, path.basename(storage.newUploadPath(file.originalname)));
    },
  }),
  limits: { fileSize: config.storage.maxFileSize },
});

// A file pasted into the box waits to be sent: it lands in the staging
// folder under the id the route hands out (see /stage and /publish).
const stage = multer({
  defParamCharset: "utf8",
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      fs.mkdirSync(storage.STAGE_DIR, { recursive: true });
      cb(null, storage.STAGE_DIR);
    },
    filename: (req, file, cb) => {
      cb(null, storage.stagedBasename(req.stageId, file.originalname));
    },
  }),
  limits: { fileSize: config.storage.maxFileSize },
});

// Drop a file multer already wrote (failed upload) along with the month
// folder it created if that is now empty.
function discardUpload(file) {
  try { fs.unlinkSync(file.path); } catch (e) { /* already gone */ }
  storage.pruneEmptyMonthDirs(path.dirname(file.path));
}

// FILE SECURITY

// Extensions that must never be rendered inline by a browser.
// These are served with Content-Disposition: attachment always.
const FORCE_DOWNLOAD_EXTENSIONS = new Set([
  'svg', 'html', 'htm', 'xml', 'xhtml', 'js', 'mjs', 'php',
  'sh', 'bash', 'py', 'rb', 'pl', 'ps1', 'bat', 'cmd', 'exe',
  'dll', 'jar', 'vbs', 'ws', 'hta'
]);

// Magic number signatures — first bytes that identify real file types.
// Key = expected extension group, value = array of valid byte signatures.
const MAGIC_NUMBERS = {
  jpg: [Buffer.from([0xFF, 0xD8, 0xFF])],
  png: [Buffer.from([0x89, 0x50, 0x4E, 0x47])],
  gif: [Buffer.from([0x47, 0x49, 0x46, 0x38])],
  webp: [Buffer.from([0x52, 0x49, 0x46, 0x46])],
  pdf: [Buffer.from([0x25, 0x50, 0x44, 0x46])],
  zip: [Buffer.from([0x50, 0x4B, 0x03, 0x04]), Buffer.from([0x50, 0x4B, 0x05, 0x06])],
  // mp4 is handled separately in checkMagicNumber — its signature is the
  // "ftyp" marker at bytes 4-7, not a fixed sequence at the start.
};

// Extension → magic group mapping
const EXT_TO_MAGIC = {
  jpg: 'jpg', jpeg: 'jpg',
  png: 'png',
  gif: 'gif',
  webp: 'webp',
  pdf: 'pdf',
  zip: 'zip',
  mp4: 'mp4',
};

function checkMagicNumber(filePath, ext) {
  const group = EXT_TO_MAGIC[ext.toLowerCase()];
  if (!group) return true; // no check defined for this type — allow through

  let buf;
  try {
    const fd = fs.openSync(filePath, 'r');
    buf = Buffer.alloc(8);
    fs.readSync(fd, buf, 0, 8, 0);
    fs.closeSync(fd);
  } catch (e) {
    return false; // can't read → reject
  }

  // MP4: bytes 0-3 are the atom size (which varies between files), so the real
  // file-type signature is the "ftyp" marker at bytes 4-7. Check that instead.
  if (group === 'mp4') {
    return buf.slice(4, 8).toString('latin1') === 'ftyp';
  }

  const signatures = MAGIC_NUMBERS[group];
  if (!signatures) return true;
  return signatures.some(sig => buf.slice(0, sig.length).equals(sig));
}

function hexToHsl(hex) {
  let r = parseInt(hex.slice(1, 3), 16) / 255;
  let g = parseInt(hex.slice(3, 5), 16) / 255;
  let b = parseInt(hex.slice(5, 7), 16) / 255;

  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h, s, l = (max + min) / 2;

  if (max === min) {
    h = s = 0;
  } else {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = ((g - b) / d + (g < b ? 6 : 0)) / 6; break;
      case g: h = ((b - r) / d + 2) / 6; break;
      case b: h = ((r - g) / d + 4) / 6; break;
    }
  }
  return [Math.round(h * 360), Math.round(s * 100), Math.round(l * 100)];
}

function hslToHex(h, s, l) {
  s /= 100; l /= 100;
  const k = n => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return "#" + [f(0), f(8), f(4)]
    .map(x => Math.round(x * 255).toString(16).padStart(2, "0"))
    .join("");
}

function getLuminance(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const toLinear = c => c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function buildPalette(hex) {
  // Fallback if hex is invalid
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) hex = "#111827";

  const [h, s, l] = hexToHsl(hex);

  // Derive secondary as complementary (180° opposite on color wheel)
  const secondaryHex = hslToHex((h + 180) % 360, Math.min(s, 60), Math.max(l, 35));

  // Text on primary — white or dark based on contrast
  const onPrimary = getLuminance(hex) > 0.179 ? "#111827" : "#ffffff";
  const onSecondary = getLuminance(secondaryHex) > 0.179 ? "#111827" : "#ffffff";

  return {
    primary: hex,
    primaryHover: hslToHex(h, s, Math.max(l - 10, 10)),
    primaryLight: hslToHex(h, Math.min(s, 80), Math.min(l + 40, 96)),
    primaryDark: hslToHex(h, s, Math.max(l - 20, 5)),
    onPrimary,
    secondary: secondaryHex,
    secondaryHover: hslToHex((h + 180) % 360, Math.min(s, 60), Math.max(l - 10, 10)),
    secondaryLight: hslToHex((h + 180) % 360, Math.min(s, 60), Math.min(l + 40, 96)),
    onSecondary,
  };
}

const COOKIE_NAME = "instbyte_auth";
const COOKIE_MAX_AGE = 7 * 24 * 60 * 60 * 1000; // 7 days

// Active sessions — token → expiry timestamp (ms). Mirrors the cookie's 7-day
// lifetime so a session is valid for exactly as long as its cookie. Cleared on
// restart, which is intentional.
const sessions = new Map();

// A session is valid only while unexpired. Lazily evicts on access so an
// expired token is removed the moment it's next presented.
function isValidSession(token) {
  if (!token) return false;
  const expiry = sessions.get(token);
  if (expiry === undefined) return false;
  if (Date.now() >= expiry) {
    sessions.delete(token);
    return false;
  }
  return true;
}

// Periodic sweep of expired sessions so they don't accumulate on a long-running
// server even if those tokens are never presented again.
function sweepSessions() {
  const now = Date.now();
  for (const [token, expiry] of sessions) {
    if (now >= expiry) sessions.delete(token);
  }
}
const sessionSweep = setInterval(sweepSessions, 60 * 60 * 1000); // hourly
sessionSweep.unref(); // never keep the process alive just for the sweep

// Constant-time comparison for secrets — avoids leaking the passphrase via
// response timing. Returns false (never throws) for length mismatch or
// non-string input, so behaviour matches a plain === for correct/incorrect.
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// A name as it is stored and shown: trimmed, without control characters,
// and no longer than `max` UTF-16 units. Anything that is not a string — a
// number, an object, a missing field — is empty, so handlers can lean on it
// without checking types first.
function cleanName(value, max) {
  if (typeof value !== "string") return "";
  return cut(value.replace(/[\u0000-\u001f\u007f]/g, " ").trim(), max);
}

// Cut without leaving half a character behind: an emoji or a rare CJK
// character takes two UTF-16 units and must not be split.
function cut(text, max) {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  return /[\ud800-\udbff]$/.test(head) ? head.slice(0, -1) : head;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, ch =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}

// One cookie out of a Cookie header, without a parser of its own.
function cookieValue(header, name) {
  for (const part of String(header || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return ""; // not percent-encoded: not a cookie this app issued
    }
  }
  return "";
}

// Channel names are 1–32 letters, digits, spaces, hyphens or underscores, in
// any script — 设计 and Проект are names too. Everything else (quotes,
// markup, path separators, control characters, emoji) is refused.
const CHANNEL_NAME_RE = /^[\p{L}\p{N} _-]+$/u;

// `q` as a LIKE pattern. % and _ are wildcards to SQLite: a search for
// "50%" or "a_b" has to match that text, not everything.
function likePattern(q) {
  return "%" + String(q).replace(/[\\%_]/g, "\\$&") + "%";
}

function requireAuth(req, res, next) {
  if (!config.auth.passphrase) return next();
  if (req.path === "/login" || req.path === "/info" || req.path === "/health") return next();

  // Terminal / API clients — accept passphrase via header
  const headerPass = req.headers["x-passphrase"];
  if (safeEqual(headerPass, config.auth.passphrase)) return next();

  // Browser clients — check session cookie
  const cookie = req.cookies[COOKIE_NAME];
  if (isValidSession(cookie)) return next();

  // Return JSON 401 for any non-browser request
  const ct = req.headers["content-type"] || "";
  const isApiRequest = ct.startsWith("application/json") ||
    ct.startsWith("text/plain") ||
    req.xhr ||
    req.headers["x-passphrase"] !== undefined;

  if (isApiRequest) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  res.redirect("/login");
}


/* LOGIN PAGE */
app.get("/login", (req, res) => {
  if (!config.auth.passphrase) return res.redirect("/");
  if (sessions.has(req.cookies[COOKIE_NAME])) return res.redirect("/");

  const loginPalette = buildPalette(config.branding.primaryColor);
  const appName = escapeHtml(config.branding.appName || "Instbyte");
  const loginBrandingStyle = `
    button { background: ${loginPalette.primary}; color: ${loginPalette.onPrimary}; }
    button:hover { background: ${loginPalette.primaryHover}; }
`;

  res.send(`<!DOCTYPE html>
<html>
<head>
  <title>${appName} — Login</title>
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: system-ui;
      background: #f3f4f6;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
    }
    .box {
      background: #fff;
      border-radius: 12px;
      padding: 36px;
      width: 100%;
      max-width: 360px;
      box-shadow: 0 4px 24px rgba(0,0,0,0.08);
      text-align: center;
    }
    .logo { font-size: 22px; font-weight: 700; color: #111827; margin-bottom: 6px; }
    .sub  { font-size: 13px; color: #9ca3af; margin-bottom: 28px; }
    input {
      width: 100%;
      padding: 11px 14px;
      border: 1px solid #e5e7eb;
      border-radius: 8px;
      font-size: 14px;
      margin-bottom: 12px;
      outline: none;
    }
    input:focus { border-color: #9ca3af; }
    button {
      width: 100%;
      padding: 11px;
      background: #111827;
      color: #fff;
      border: none;
      border-radius: 8px;
      font-size: 14px;
      cursor: pointer;
    }
    button:hover { background: #1f2937; }
    .error {
      color: #b91c1c;
      font-size: 13px;
      margin-top: 10px;
      display: none;
    }
    
    ${loginBrandingStyle}

  </style>
</head>
<body>
  <div class="box">
    <div class="logo">${appName}</div>
    <div class="sub">Enter passphrase to continue</div>
    <input type="password" id="pass" placeholder="Passphrase" autofocus
      onkeydown="if(event.key==='Enter') submit()">
    <button onclick="submit()">Continue</button>
    <div class="error" id="err">Incorrect passphrase</div>
  </div>
  <script>
    async function submit() {
      const pass = document.getElementById("pass").value;
      const res = await fetch("/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase: pass })
      });
      if (res.ok) {
        window.location.href = "/";
      } else {
        document.getElementById("err").style.display = "block";
        document.getElementById("pass").value = "";
        document.getElementById("pass").focus();
      }
    }
  </script>
</body>
</html>`);
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: "Too many attempts, try again later" }
});

const dropLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 60,
  skip: () => process.env.NODE_ENV === 'test',
  message: { error: "Too many requests,  try again later" }
});

const channelLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 20,
  skip: () => process.env.NODE_ENV === 'test',
  message: { error: "Too many requests,  try again later" }
});

const broadcastLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  skip: () => process.env.NODE_ENV === 'test',
  message: { error: "Too many broadcast attempts, slow down" }
});

/* LOGIN POST */
app.post("/login", loginLimiter, (req, res) => {
  if (!config.auth.passphrase) return res.redirect("/");

  const { passphrase } = req.body;
  if (safeEqual(passphrase, config.auth.passphrase)) {
    const token = crypto.randomBytes(32).toString("hex");
    sessions.set(token, Date.now() + COOKIE_MAX_AGE); // expiry mirrors the cookie
    res.cookie(COOKIE_NAME, token, {
      maxAge: COOKIE_MAX_AGE,
      httpOnly: true,
      sameSite: "strict"
    });
    return res.json({ ok: true });
  }

  res.status(401).json({ error: "Incorrect passphrase" });
});

/* LOGOUT */
app.post("/logout", (req, res) => {
  const token = req.cookies[COOKIE_NAME];
  if (token) sessions.delete(token);
  res.clearCookie(COOKIE_NAME);
  res.redirect("/login");
});


/* FILE UPLOAD */
app.post("/upload", dropLimiter, upload.single("file"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file received" });
  }

  // Magic number check — verify file content matches its extension
  const ext = req.file.originalname.split('.').pop().toLowerCase();
  if (!checkMagicNumber(req.file.path, ext)) {
    discardUpload(req.file); // delete the suspicious file immediately
    return res.status(400).json({ error: "File content does not match its extension" });
  }

  // Metadata arrives as form fields, so it can be anything at all. Keep
  // short plain text; an upload that names no channel lands in "general",
  // the same as the terminal path.
  const channel = cleanName(req.body.channel, 64) || "general";
  const uploader = cleanName(req.body.uploader, 64);

  const item = {
    type: "file",
    filename: req.file.filename,
    // "YYYY/MM/<stored name>" — where the file sits inside the uploads dir
    file_path: storage.toPosix(path.relative(UPLOADS_DIR, req.file.path)),
    size: req.file.size,
    channel,
    uploader,
    created_at: Date.now(),
  };

  db.run(
    `INSERT INTO items (type, filename, file_path, size, channel, uploader, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ["file", item.filename, item.file_path, item.size, channel, uploader, item.created_at],
    function (dbErr) {
      if (dbErr) {
        discardUpload(req.file);
        return res.status(500).json({ error: "Failed to save item" });
      }
      item.id = this.lastID;
      io.emit("new-item", item);
      res.json(item);
    }
  );
});

/* STAGE — a file waits to be sent */
// The box on the page holds what is pasted into it until Send. A file cannot
// wait in the browser — it may be a gigabyte — so it is sent at once and
// waits on the server, in the data directory's .tmp, under an id the page
// keeps. Nothing is listed and nothing is in the database until /publish.
// Answers { id, name, size }: what the page shows while it waits.
app.post("/stage", dropLimiter, (req, res, next) => {
  req.stageId = storage.newStageId();
  next();
}, stage.single("file"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file received" });
  }

  // The content is what the name says it is — the check every upload gets.
  const ext = req.file.originalname.split('.').pop().toLowerCase();
  if (!checkMagicNumber(req.file.path, ext)) {
    discardUpload(req.file);
    return res.status(400).json({ error: "File content does not match its extension" });
  }

  res.json({ id: req.stageId, name: storage.stagedName(req.file.filename), size: req.file.size });
});

// Taken back out of the box.
app.delete("/stage/:id", (req, res) => {
  storage.discardStaged(req.params.id);
  res.sendStatus(200);
});
// Where a request ends when something throws: a body that is not the JSON
// it claims to be, an upload over the limit, a value a handler did not
// expect. The client gets a status and one sentence — the stack, with the
// paths of this machine in it, stays in the log.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);

  if (err && err.code === "LIMIT_FILE_SIZE") {
    if (req.file) discardUpload(req.file);
    return res.status(413).json({ error: "File exceeds limit" });
  }

  // multer only says "code"; body-parser sets a status of its own. A body
  // that will not parse as the multipart it claims to be is the client's
  // doing as well — unless the file system is what gave up.
  const multipart = String((req.headers && req.headers["content-type"]) || "").startsWith("multipart/");
  const status = err instanceof multer.MulterError ? (err.code === "LIMIT_FILE_SIZE" ? 413 : 400)
    : multipart && !err.syscall ? 400
      : Number.isInteger(err && err.status) ? err.status
        : 500;
  if (status >= 500) console.error("Request failed:", err);
  const message = status === 413 ? "Payload exceeds limit"
    : status < 500 && typeof err.message === "string" ? err.message
      : "Internal error";
  res.status(status).json({ error: message });
});

/* TEXT/LINK — accepts application/json and text/plain */
function handleTextPost(req, res) {
  let content, channel, uploader;

  if (req.is("text/plain")) {
    // Terminal path — body is raw string, metadata comes from headers
    content = typeof req.body === "string" ? req.body : String(req.body);
    channel = (req.headers["x-channel"] || "general").trim();
    uploader = (req.headers["x-uploader"] || "terminal").trim();
  } else {
    // Browser / JSON path — existing behaviour unchanged
    ({ content, channel, uploader } = req.body || {});
  }

  if (typeof content !== "string" || !content.trim()) {
    return res.status(400).json({ error: "Content is required" });
  }

  if (typeof channel !== "string" || !channel.trim()) {
    return res.status(400).json({ error: "Channel is required" });
  }

  channel = cleanName(channel, 64);
  uploader = cleanName(uploader, 64);

  const item = {
    type: "text",
    content,
    channel,
    uploader,
    created_at: Date.now(),
  };

  db.run(
    `INSERT INTO items (type, content, channel, uploader, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    ["text", content, channel, uploader, item.created_at],
    function (err) {
      if (err) return res.status(500).json({ error: "Failed to save item" });
      item.id = this.lastID;
      // Mirror the item to uploads/YYYY/MM/*.md before announcing it
      storage.syncTextMirrorRow(db, item.id).then(rel => {
        if (rel) item.file_path = rel;
        io.emit("new-item", item);
        res.json(item);
      });
    }
  );
}

app.post("/text", dropLimiter, handleTextPost);
app.post("/push", dropLimiter, handleTextPost); // terminal-friendly alias

/* PUBLISH — what Send sends, as one entry */
// The text, if any, and the staged files by their ids go as one request. Each
// file is moved out of .tmp into the month folder — a rename, so a file of a
// gigabyte is sent as fast as a small one — and the rows are written note
// first, then the files in the order they were pasted, all under one group
// id: to the page they are one entry. The note's document on disk gets a
// block for each file.
// Answers { items, missing }: the rows as the list shows them, and the ids
// of files no longer waiting — swept, or taken back out of the box. Those
// are not sent; the rest of the entry is.
const MAX_PUBLISHED_FILES = 100;

const newGroupId = () => crypto.randomBytes(8).toString("hex");

// One row of an entry. Resolves to its id.
function insertRow(row) {
  const columns = row.type === "text"
    ? ["type", "content", "channel", "uploader", "group_id", "created_at"]
    : ["type", "filename", "file_path", "size", "channel", "uploader", "group_id", "created_at"];
  return new Promise((resolve, reject) => db.run(
    `INSERT INTO items (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    columns.map(column => row[column]),
    function (err) { err ? reject(err) : resolve(this.lastID); }
  ));
}

app.post("/publish", dropLimiter, async (req, res) => {
  const body = req.body || {};
  const channel = cleanName(body.channel, 64);
  const uploader = cleanName(body.uploader, 64);
  const content = typeof body.content === "string" ? body.content : "";
  const note = content.trim() ? content : "";

  if (!channel) return res.status(400).json({ error: "Channel is required" });
  if (body.files !== undefined && !Array.isArray(body.files)) {
    return res.status(400).json({ error: "files must be a list of staged ids" });
  }
  const asked = [...new Set((Array.isArray(body.files) ? body.files : []).filter(id => typeof id === "string"))]
    .slice(0, MAX_PUBLISHED_FILES);
  if (!note && !asked.length) return res.status(400).json({ error: "Nothing to send" });

  // Out of .tmp first. A file that is no longer there is not sent; the rest is.
  const missing = [];
  const moved = [];
  for (const id of asked) {
    const file = storage.promoteStaged(id);
    if (file) moved.push(file);
    else missing.push(id);
  }

  // One id for the entry when it has more than one part.
  const group = (note ? moved.length > 0 : moved.length > 1) ? newGroupId() : null;
  const now = Date.now();
  const rows = [];
  if (note) rows.push({ type: "text", content: note, channel, uploader, group_id: group, created_at: now });
  moved.forEach(file => rows.push({ type: "file", ...file, channel, uploader, group_id: group, created_at: now }));

  try {
    for (const row of rows) row.id = await insertRow(row);
  } catch (err) {
    console.error("Publish failed:", err);
    // Not half an entry, and no file without a row.
    storage.deleteStoredFiles(rows.filter(row => row.type === "file"));
    return res.status(500).json({ error: "Failed to save the entry" });
  }

  // The note's document on disk, with a block for each file it came with.
  if (note) {
    const rel = await storage.syncTextMirrorRow(db, rows[0].id);
    if (rel) rows[0].file_path = rel;
  }

  rows.forEach(row => io.emit("new-item", row));
  res.json({ items: rows, missing });
});

/* ── ENTRIES ─────────────────────────────────────────────────────
   What one Send sends is one entry: a note and the files that came with it
   share a group id, and the page shows them as one row — as one document,
   once it is unfolded. So they are read as one: whole, never split over two
   pages, and counted once. A row without a group is an entry of its own. */

// Tells the rows of an entry apart in a query: a group by its id, a lone row by its own.
const ENTRY_OF = "CASE WHEN group_id IS NULL OR group_id = '' THEN 'i' || id ELSE 'g' || group_id END";

// Which rows a change to one row reaches: those of its entry. A group is
// told apart within its channel, so one id used in two channels is two entries.
function scopeOf(item) {
  return item.group_id
    ? { sql: "group_id=? AND channel=?", args: [item.group_id, item.channel] }
    : { sql: "id=?", args: [item.id] };
}

const entryMark = row => (row.group_id ? "g" + row.group_id : "i" + row.id);

// What the delete icon sent to the trash carries a time; what is shared does not.
const IN_TRASH = "deleted_at IS NOT NULL";
const LIVE = "deleted_at IS NULL";

// The rows of one entry as the page shows them: the note, then the files in
// the order they were sent.
function inEntryOrder(rows) {
  const notes = rows.filter(row => row.type === "text");
  const files = rows.filter(row => row.type !== "text").sort((a, b) => a.id - b.id);
  return [...notes, ...files];
}

// The rows of the first `count` entries of a list that is in entry order.
function cutEntries(rows, count) {
  const kept = [];
  let seen = 0;
  let mark = null;
  for (const row of rows) {
    const next = entryMark(row);
    if (next !== mark) {
      if (seen === count) break;
      seen++;
      mark = next;
    }
    kept.push(row);
  }
  return kept;
}

function queryAll(sql, params) {
  return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));
}

// One statement, run to its end.
function run(sql, params) {
  return new Promise((resolve, reject) => db.run(sql, params || [], err => (err ? reject(err) : resolve())));
}

// No more placeholders than this in one IN (…): a build of SQLite from before
// 3.32 takes 999.
const IN_CHUNK = 500;

/* The rows of the entries named by their marks. `channel` is one channel; null
 when the marks carry their own — the channel, a line break, the entry's mark —
 as they do where every channel is read at once, the trash. */
async function rowsOfEntries(channel, marks) {
  const wanted = new Map();
  for (const mark of marks) {
    const owner = channel === null ? mark.slice(0, mark.indexOf("\n")) : channel;
    const entry = channel === null ? mark.slice(mark.indexOf("\n") + 1) : mark;
    if (!wanted.has(owner)) wanted.set(owner, []);
    wanted.get(owner).push(entry);
  }

  const rows = [];
  for (const [owner, entries] of wanted) {
    for (let i = 0; i < entries.length; i += IN_CHUNK) {
      const part = entries.slice(i, i + IN_CHUNK);
      rows.push(...await queryAll(
        `SELECT * FROM items WHERE channel=? AND ${ENTRY_OF} IN (${part.map(() => "?").join(",")})`,
        [owner, ...part]));
    }
  }
  return rows;
}

/* The entries of a channel with the rows of each — or, `channel` null, of
 every channel at once, as the trash is read.
     where, args         — narrows the rows first, as "AND pinned=0" does
     having, havingArgs  — keeps entries by what they hold, as a day does by its first row
     order               — over the entries: MAX(pinned), MIN(created_at), MIN(id)
     limit, offset       — a page of entries; neither, for all of them
     most                — counts no further than this; the total is a floor then
     trashed             — reads what the delete icon sent away, not what is shared
   Resolves to { rows, total }: the rows of those entries, in the order the page
   shows them, and how many entries matched altogether. */
async function readEntries(channel, { where = "", args = [], having = "", havingArgs = [], order = "", limit, offset = 0, most, trashed = false } = {}) {
  const everywhere = channel === null;
  const place = everywhere ? "1=1" : "channel=?";
  // An entry is told apart by its mark — and by its channel too, where every channel is read.
  const group = everywhere ? `channel, ${ENTRY_OF}` : ENTRY_OF;
  const key = everywhere ? `channel || char(10) || ${ENTRY_OF}` : ENTRY_OF;
  const of = everywhere ? [] : [channel];
  // What is shared, or what is in the trash — never both in one list.
  const rowsWhere = `WHERE ${place} AND ${trashed ? IN_TRASH : LIVE} ${where}`;

  const counted = await queryAll(
    `SELECT COUNT(*) AS total FROM (
     SELECT 1 FROM items ${rowsWhere} GROUP BY ${group} ${having} ${Number.isInteger(most) ? "LIMIT ?" : ""})`,
    [...of, ...args, ...havingArgs, ...(Number.isInteger(most) ? [most] : [])]);
  const total = counted[0].total;
  if (!total) return { rows: [], total: 0 };

  const paged = Number.isInteger(limit);
  const entries = await queryAll(
    `SELECT ${key} AS entry FROM items ${rowsWhere}
     GROUP BY ${group} ${having} ${order} ${paged ? "LIMIT ? OFFSET ?" : ""}`,
    [...of, ...args, ...havingArgs, ...(paged ? [limit, offset] : [])]);

  const marks = entries.map(entry => entry.entry);
  const byEntry = new Map();
  for (const row of await rowsOfEntries(channel, marks)) {
    const mark = everywhere ? row.channel + "\n" + entryMark(row) : entryMark(row);
    if (!byEntry.has(mark)) byEntry.set(mark, []);
    byEntry.get(mark).push(row);
  }
  return { rows: marks.flatMap(mark => inEntryOrder(byEntry.get(mark) || [])), total };
}

/* DELETE ITEM */
// The delete icon destroys nothing. The entry goes to the trash — in no list
// from now on, its files kept — where it can be looked at and put back until
// the trash is emptied, or it reaches the retention time. What a script wants
// gone at once, files and all, asks for that: `?forever=1`. Either way an
// entry goes as a whole: a note takes the files it was sent with.
app.delete("/item/:id", (req, res) => {
  const id = req.params.id;
  const forever = req.query.forever === "1";

  db.get(`SELECT * FROM items WHERE id=?`, [id], (err, item) => {
    if (!item) return res.sendStatus(404);
    const scope = scopeOf(item);

    const done = () => res.sendStatus(200);
    const failed = () => res.sendStatus(500);
    if (forever) return removeForGood(scope).then(done, failed);
    if (item.deleted_at) return res.sendStatus(200); // there already
    return moveToTrash(scope).then(done, failed);
  });
});

// An entry to the trash: unseen from now on and unpinned — a pin is a promise
// to keep, and this one was deleted on purpose — and its note's document
// leaves the folder with it. The files stay: they are what "put back" needs.
async function moveToTrash(scope) {
  const members = await queryAll(`SELECT * FROM items WHERE ${scope.sql}`, scope.args);
  await run(`UPDATE items SET deleted_at=?, pinned=0 WHERE ${scope.sql}`, [Date.now(), ...scope.args]);
  const notes = members.filter(member => member.type === "text");
  if (notes.length) await storage.deleteStoredFiles(notes);
  members.forEach(member => seenBy.delete(member.id));
  members.forEach(member => io.emit("delete-item", member.id));
  io.emit("trash-changed");
  return members;
}

// Remove for good what a scope names: the files, the rows, and what the pages
// show of them.
async function removeForGood(scope) {
  const members = await queryAll(`SELECT id, file_path, filename, deleted_at FROM items WHERE ${scope.sql}`, scope.args);
  await storage.deleteStoredFiles(members);
  await run(`DELETE FROM items WHERE ${scope.sql}`, scope.args);
  members.forEach(member => seenBy.delete(member.id));
  if (members.some(member => member.deleted_at)) io.emit("trash-changed");
  else members.forEach(member => io.emit("delete-item", member.id));
  return members;
}

/* PUT BACK */
// Out of the trash as a whole, to the channel it came from — and its note's
// document is written again.
app.post("/item/:id/restore", (req, res) => {
  const id = req.params.id;

  db.get(`SELECT * FROM items WHERE id=?`, [id], (err, item) => {
    if (!item || !item.deleted_at) return res.sendStatus(404);

    const scope = scopeOf(item);
    db.run(`UPDATE items SET deleted_at=NULL WHERE ${scope.sql}`, scope.args, err => {
      if (err) return res.sendStatus(500);
      db.all(`SELECT * FROM items WHERE ${scope.sql}`, scope.args, (err, members) => {
        if (err || !members) return res.sendStatus(500);
        storage.resyncTextMirrors(db, members.filter(member => member.type === "text")).then(() => {
          io.emit("item-restored", { id: item.id, channel: item.channel });
          io.emit("trash-changed");
          res.sendStatus(200);
        });
      });
    });
  });
});

/* TRASH */
// How many entries the trash holds, for the count on its button.
app.get("/trash/count", (req, res) => {
  db.get(`SELECT COUNT(*) AS total FROM (SELECT 1 FROM items WHERE ${IN_TRASH} GROUP BY channel, ${ENTRY_OF})`, (err, row) => {
    if (err || !row) return res.status(500).json({ error: "DB error" });
    res.json({ total: row.total });
  });
});

// What the delete icon sent there: every channel, an entry at a time, newest
// deleted first, a page at a time — read as a channel is.
app.get("/trash", async (req, res) => {
  // Page 1 whenever the number is missing or nonsense, as for a channel.
  const page = Math.min(Math.max(Math.floor(parseInt(req.query.page, 10) || 1), 1), 1000000);
  const limit = 10;
  const offset = (page - 1) * limit;

  try {
    const found = await readEntries(null, {
      trashed: true,
      order: "ORDER BY MIN(deleted_at) DESC, MIN(id) DESC",
      limit, offset,
    });
    res.json({ items: found.rows, hasMore: offset + limit < found.total, page, total: found.total });
  } catch (err) {
    return res.status(500).json({ error: "DB error" });
  }
});

// Empty the trash: everything in it for good, files and all. What is shared
// is not touched.
app.delete("/trash", async (req, res) => {
  try {
    const rows = await queryAll(`SELECT id, file_path, filename FROM items WHERE ${IN_TRASH}`);
    await storage.deleteStoredFiles(rows);
    // By id, not "whatever is in the trash by now": an entry sent there while
    // the files were being removed keeps its own.
    for (let i = 0; i < rows.length; i += IN_CHUNK) {
      const part = rows.slice(i, i + IN_CHUNK);
      await run(`DELETE FROM items WHERE id IN (${part.map(() => "?").join(",")})`, part.map(row => row.id));
    }
    rows.forEach(row => seenBy.delete(row.id));
    if (rows.length) io.emit("trash-changed");
    res.json({ removed: rows.length });
  } catch (err) {
    return res.status(500).json({ error: "DB error" });
  }
});

/* PIN */
// An entry is pinned as a whole.
app.post("/pin/:id", (req, res) => {
  const id = req.params.id;

  db.get(`SELECT * FROM items WHERE id=?`, [id], (err, item) => {
    if (!item || item.deleted_at) return res.sendStatus(200);

    const scope = scopeOf(item);
    db.run(`UPDATE items SET pinned=? WHERE ${scope.sql}`, [item.pinned ? 0 : 1, ...scope.args], () => {
      // The header of a note's document says whether it is pinned.
      db.all(`SELECT * FROM items WHERE type='text' AND ${scope.sql}`, scope.args, (err, notes) => {
        const sync = err ? Promise.resolve() : storage.resyncTextMirrors(db, notes);
        sync.then(() => {
          io.emit("pin-update");
          res.sendStatus(200);
        });
      });
    });
  });
});
/* GET ITEMS */
// Without `day`: a page of the newest unpinned entries — 10 at a time — with
// the pinned ones in front of the first page. With `day` (YYYY-MM-DD): all
// that one day holds, on this machine's clock, pinned first and newest first.
// An entry is of the day its first row is of, and is never cut in two: the
// day's limit is on entries. `total` counts entries; `items` holds their rows,
// the note of an entry first and its files after it.
app.get("/items/:channel", async (req, res) => {
  const channel = req.params.channel;

  try {
    if (typeof req.query.day === "string") {
      const bounds = dayBounds(req.query.day);
      if (!bounds) return res.status(400).json({ error: "day must be a real date, written YYYY-MM-DD" });

      const found = await readEntries(channel, {
        having: "HAVING MIN(created_at) >= ? AND MIN(created_at) < ?", havingArgs: [bounds.start, bounds.end],
        order: "ORDER BY MAX(pinned) DESC, MIN(created_at) DESC, MIN(id) DESC",
        limit: DAY_LIMIT + 1, most: DAY_LIMIT + 1,
      });
      // A day with more entries than a page can show still opens; the rest is said.
      const truncated = found.total > DAY_LIMIT;
      if (truncated) res.set("X-Day-Truncated", "1");
      const items = truncated ? cutEntries(found.rows, DAY_LIMIT) : found.rows;
      return res.json({ items, hasMore: false, page: 1, total: truncated ? DAY_LIMIT : found.total, day: req.query.day, truncated });
    }

    // Page 1 whenever the number is missing or nonsense, and never so large
    // that the offset stops being an integer.
    const page = Math.min(Math.max(Math.floor(parseInt(req.query.page, 10) || 1), 1), 1000000);
    const limit = 10;
    const offset = (page - 1) * limit;

    const newest = await readEntries(channel, {
      where: "AND pinned=0",
      order: "ORDER BY MIN(created_at) DESC, MIN(id) DESC",
      limit, offset,
    });
    let items = newest.rows;
    if (page === 1) {
      const pinned = await readEntries(channel, { where: "AND pinned=1", order: "ORDER BY MIN(created_at) DESC, MIN(id) DESC" });
      items = [...pinned.rows, ...items];
    }
    return res.json({ items, hasMore: offset + limit < newest.total, page, total: newest.total });
  } catch (err) {
    return res.status(500).json({ error: "DB error" });
  }
});

/* TIMELINE */
// The first and the last instant of a day written YYYY-MM-DD on this machine's
// clock — or null for a date that does not exist, such as 2026-02-30.
function dayBounds(day) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const [year, month, date] = match.slice(1).map(Number);
  const start = new Date(year, month - 1, date);
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== date) return null;
  return { start: start.getTime(), end: new Date(year, month - 1, date + 1).getTime() };
}

// How much of one day the list opens at most.
const DAY_LIMIT = 1000;

// One bucket per day that has entries, newest first, with a count. It is what
// the timeline beside the list is drawn from; pinned entries count too. An
// entry is of the day its first row is of, and counts once.
app.get("/timeline/:channel", (req, res) => {
  const channel = req.params.channel;
  db.all(
    `SELECT strftime('%Y-%m-%d', first_at / 1000, 'unixepoch', 'localtime') AS day,
            COUNT(*) AS count
     FROM (SELECT MIN(created_at) AS first_at FROM items
           WHERE channel=? AND deleted_at IS NULL AND typeof(created_at) = 'integer' AND created_at > 0
           GROUP BY ${ENTRY_OF})
     GROUP BY day
     ORDER BY day DESC`,
    [channel],
    (err, rows) => {
      if (err) return res.status(500).json({ error: "DB error" });
      res.json({ days: rows, total: rows.reduce((sum, row) => sum + row.count, 0) });
    }
  );
});

/* SEARCH */

// A search answers with its newest matches only, never with everything a short
// query happens to touch: a common word in a long-lived channel matched four
// thousand items here — 28 MB to send, and half a minute before the page came
// back. What matches is an entry when any part of it does — a file found by
// its name comes with the note it was sent with — and it comes whole. The
// limit is on entries, and one more is asked for, so that the header is set
// only when something really was left out.
const SEARCH_LIMIT = 100;

app.get("/search/:channel/:q", async (req, res) => {
  const { channel, q } = req.params;

  try {
    const found = await readEntries(channel, {
      where: "AND (content LIKE ? ESCAPE '\\' OR filename LIKE ? ESCAPE '\\')",
      args: [likePattern(q), likePattern(q)],
      order: "ORDER BY MAX(pinned) DESC, MIN(created_at) DESC, MIN(id) DESC",
      limit: SEARCH_LIMIT + 1, most: SEARCH_LIMIT + 1,
    });
    const truncated = found.total > SEARCH_LIMIT;
    if (truncated) res.set("X-Search-Truncated", "1");
    res.json(cutEntries(found.rows, SEARCH_LIMIT));
  } catch (err) {
    res.status(500).json({ error: "DB error" });
  }
});

/* GLOBAL SEARCH */
// What the box finds in every channel at once: the first SEARCH_LIMIT entries,
// each whole. The entries are found in one read, and their rows in one read a
// channel — a read per entry made a search that matched a hundred of them take
// the better part of a second on a long history.
app.get("/search/:q", async (req, res) => {
  const q = req.params.q;

  try {
    const found = await queryAll(
      `SELECT channel, ${ENTRY_OF} AS entry FROM items
       WHERE deleted_at IS NULL AND (content LIKE ? ESCAPE '\\' OR filename LIKE ? ESCAPE '\\')
       GROUP BY channel, entry
       ORDER BY channel ASC, MAX(pinned) DESC, MIN(created_at) DESC, MIN(id) DESC
       LIMIT ?`,
      [likePattern(q), likePattern(q), SEARCH_LIMIT + 1]);

    const truncated = found.length > SEARCH_LIMIT;
    const kept = truncated ? found.slice(0, SEARCH_LIMIT) : found;
    // An entry is told apart by its channel and its mark, as every channel is read at once.
    const key = (channel, mark) => channel + "\n" + mark;
    const ofEntry = new Map();
    for (const row of await rowsOfEntries(null, kept.map(entry => key(entry.channel, entry.entry)))) {
      const at = key(row.channel, entryMark(row));
      if (!ofEntry.has(at)) ofEntry.set(at, []);
      ofEntry.get(at).push(row);
    }
    const rows = kept.flatMap(entry => inEntryOrder(ofEntry.get(key(entry.channel, entry.entry)) || []));
    if (truncated) res.set("X-Search-Truncated", "1");
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: "DB error" });
  }
});

app.get("/channels", (req, res) => {
  db.all("SELECT * FROM channels ORDER BY pinned DESC, id ASC", (err, rows) => {
    if (err) return res.status(500).json({ error: "DB error" });
    res.json(rows);
  });
});

/* ADD CHANNEL */
app.post("/channels", channelLimiter, (req, res) => {

  const { name } = req.body;
  if (typeof name !== "string" || !name.trim()) return res.status(400).json({ error: "Name required" });

  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 32) {
    return res.status(400).json({ error: "Channel name must be 1–32 characters" });
  }
  if (!CHANNEL_NAME_RE.test(trimmed)) {
    return res.status(400).json({ error: "Only letters, numbers, spaces, hyphens, and underscores allowed" });
  }

  db.get("SELECT COUNT(*) as count FROM channels", (err, row) => {
    if (err || !row) return res.status(500).json({ error: "DB error" });

    if (row.count >= 10) {
      return res.status(400).json({ error: "Max 10 channels allowed" });
    }

    db.run("INSERT INTO channels (name) VALUES (?)", [trimmed], function (err) {

      if (err) {
        return res.status(400).json({ error: "Channel exists" });
      }
      // Every connected page adds the channel from this message: it reads
      // `name`, so a channel created elsewhere used to show up as "undefined".
      io.emit("channel-added", { id: this.lastID, name: trimmed, trimmed });
      res.json({ id: this.lastID, name: trimmed });

    });

  });

});


/* DELETE CHANNEL */
app.delete("/channels/:name", (req, res) => {
  const name = req.params.name;

  db.get("SELECT * FROM channels WHERE name=?", [name], (err, ch) => {
    if (!ch) return res.status(404).json({ error: "Channel not found" });

    if (ch.pinned) {
      return res.status(403).json({ error: "Unpin this channel before deleting" });
    }

    db.get("SELECT COUNT(*) as count FROM channels", (err, row) => {
      if (err || !row) return res.status(500).json({ error: "DB error" });
      if (row.count <= 1) {
        return res.status(400).json({ error: "At least one channel required" });
      }

      // The same batched removal as a clear: many items, one folder.
      db.all("SELECT id, file_path, filename FROM items WHERE channel=?", [name], (err, rows) => {
        if (err || !rows) return res.status(500).json({ error: "DB error" });
        storage.deleteStoredFiles(rows).then(() => {
          db.run("DELETE FROM items WHERE channel=?", [name], () => {
            db.run("DELETE FROM channels WHERE name=?", [name], () => {
              // What it held in the trash went with it.
              io.emit("trash-changed");
              io.emit("channel-deleted", { name });
              res.sendStatus(200);
            });
          });
        });
      });
    });
  });
});

/* CLEAR CHANNEL — delete every non-pinned item, keep pins */
app.post("/channels/:name/clear", channelLimiter, (req, res) => {
  const name = req.params.name;

  // Grab the non-pinned rows first so we can clean up their files, mirroring
  // the file-cleanup pattern used by single-item and whole-channel delete.
  // Only what finds the files is read — not the text of four thousand notes —
  // and they go in batches, so the server keeps answering while it is done.
  db.all("SELECT id, file_path, filename FROM items WHERE channel=? AND pinned=0 AND deleted_at IS NULL", [name], (err, rows) => {
    if (err) return res.status(500).json({ error: "DB error" });

    storage.deleteStoredFiles(rows).then(() => {
      db.run("DELETE FROM items WHERE channel=? AND pinned=0 AND deleted_at IS NULL", [name], function (err) {
        if (err) return res.status(500).json({ error: "Clear failed" });

        rows.forEach(item => seenBy.delete(item.id));
        io.emit("channel-cleared", { name, count: rows.length });
        res.json({ cleared: rows.length });
      });
    });
  });
});

/* MOVE ROW */
// An entry moves as a whole.
app.patch("/item/:id/move", (req, res) => {
  const { id } = req.params;
  const { channel } = req.body;

  if (typeof channel !== "string" || !channel.trim()) {
    return res.status(400).json({ error: "Channel required" });
  }

  // A channel nobody can select would make the item disappear.
  db.get("SELECT name FROM channels WHERE name=?", [channel], (err, row) => {
    if (err) return res.status(500).json({ error: "Move failed" });
    if (!row) return res.status(404).json({ error: "Channel not found" });

    db.get("SELECT * FROM items WHERE id=?", [id], (err, item) => {
      if (err) return res.status(500).json({ error: "Move failed" });
      // By group alone: the channel a scope carries is the one they are leaving.
      const scope = item && item.group_id ? { sql: "group_id=?", args: [item.group_id] } : { sql: "id=?", args: [id] };

      db.run(`UPDATE items SET channel=? WHERE ${scope.sql} AND deleted_at IS NULL`, [channel, ...scope.args], function (err) {
        if (err) return res.status(500).json({ error: "Move failed" });
        // Read again: they are in the new channel now, which is where the scope finds them.
        db.all(`SELECT * FROM items WHERE channel=? AND ${scope.sql}`, [channel, ...scope.args], (err, members) => {
          if (err || !members) return res.status(500).json({ error: "Move failed" });
          // The channel sits in the header of every note's document.
          storage.resyncTextMirrors(db, members.filter(member => member.type === "text")).then(() => {
            members.forEach(member => io.emit("item-moved", { id: member.id, channel }));
            res.json({ id, channel });
          });
        });
      });
    });
  });
});
/* UPDATE ITEM TITLE */
app.patch("/item/:id/title", (req, res) => {
  const { id } = req.params;
  const { title } = req.body;

  if (typeof title !== "string") return res.status(400).json({ error: "Title required" });
  // The title input stops at 100; anything longer is cut, not refused.
  const trimmed = cut(title.trim(), 100);

  db.run(
    "UPDATE items SET title=? WHERE id=? AND deleted_at IS NULL",
    [trimmed, id],
    function (err) {
      if (err) return res.status(500).json({ error: "Update failed" });
      if (this.changes === 0) return res.status(404).json({ error: "Item not found" });
      storage.syncTextMirrorRow(db, id).then(() => {
        io.emit("item-updated", { id: parseInt(id), title: trimmed });
        res.json({ id, title: trimmed });
      });
    }
  );
});

/* UPDATE ITEM CONTENT */
app.patch("/item/:id/content", (req, res) => {
  const { id } = req.params;
  const { content } = req.body;

  if (typeof content !== "string") return res.status(400).json({ error: "Content required" });
  if (content.trim() === "") return res.status(400).json({ error: "Content cannot be empty" });

  const editedAt = Date.now();
  db.run(
    "UPDATE items SET content=?, edited_at=? WHERE id=? AND type='text' AND deleted_at IS NULL",
    [content.trim(), editedAt, id],
    function (err) {
      if (err) return res.status(500).json({ error: "Update failed" });
      if (this.changes === 0) return res.status(404).json({ error: "Item not found or not editable" });
      storage.syncTextMirrorRow(db, id).then(() => {
        io.emit("item-updated", { id: parseInt(id), content: content.trim(), edited_at: editedAt });
        res.json({ id, content: content.trim() });
      });
    }
  );
});

/* RENAME CHANNEL */
app.patch("/channels/:name", (req, res) => {
  const oldName = req.params.name;
  const { name: newName } = req.body;
  if (typeof newName !== "string" || !newName.trim()) return res.status(400).json({ error: "Name required" });

  const trimmed = newName.trim();
  if (trimmed.length < 1 || trimmed.length > 32) {
    return res.status(400).json({ error: "Channel name must be 1–32 characters" });
  }
  if (!CHANNEL_NAME_RE.test(trimmed)) {
    return res.status(400).json({ error: "Only letters, numbers, spaces, hyphens, and underscores allowed" });
  }

  db.get("SELECT * FROM channels WHERE name=?", [oldName], (err, row) => {
    if (!row) return res.status(404).json({ error: "Channel not found" });

    db.run("UPDATE channels SET name=? WHERE name=?", [trimmed, oldName], (err) => {
      if (err) return res.status(400).json({ error: "Channel name already exists" });

      db.run("UPDATE items SET channel=? WHERE channel=?", [trimmed, oldName], () => {
        // The channel name sits in the header of every text mirror
        db.all("SELECT * FROM items WHERE channel=? AND type='text'", [trimmed], (err, rows) => {
          const sync = err ? Promise.resolve() : storage.resyncTextMirrors(db, rows);
          sync.then(() => {
            io.emit("channel-renamed", { oldName, newName: trimmed });
            res.json({ oldName, newName: trimmed });
          });
        });
      });
    });
  });
});

/* PIN CHANNEL */
app.post("/channels/:name/pin", (req, res) => {
  db.run(
    `UPDATE channels SET pinned = CASE WHEN pinned=1 THEN 0 ELSE 1 END WHERE name=?`,
    [req.params.name],
    function (err) {
      if (err) return res.status(500).json({ error: "Pin failed" });
      db.get("SELECT pinned FROM channels WHERE name=?", [req.params.name], (err, row) => {
        if (err || !row) {
          return res.status(err ? 500 : 404).json({ error: err ? "Pin failed" : "Channel not found" });
        }
        io.emit("channel-pin-update", { name: req.params.name, pinned: row.pinned });
        res.json({ pinned: row.pinned });
      });
    }
  );
});


/*  */
app.get("/info", (req, res) => {
  res.json({
    url: `http://${localIP}:${PORT}`,
    hasAuth: !!config.auth.passphrase,
    retention: config.storage.retention,  // null means "never"
    iceServers: config.broadcast.iceServers  // WebRTC ICE config for broadcast
  });
});


/* BRAND */
app.get("/branding", (req, res) => {
  const b = config.branding;
  const palette = buildPalette(b.primaryColor);

  res.json({
    appName: b.appName || "Instbyte",
    hasLogo: !!b.logoPath,
    palette
  });
});

/* PWA MANIFEST */
app.get("/manifest.json", (req, res) => {
  const b = config.branding;
  const name = b.appName || "Instbyte";
  const color = b.primaryColor || "#111827";

  res.json({
    name,
    short_name: name.length > 12 ? name.slice(0, 12) : name,
    description: "Real-time LAN sharing — no cloud, no accounts",
    start_url: "/",
    display: "standalone",
    background_color: "#f3f4f6",
    theme_color: color,
    icons: [
      {
        src: "/logo-dynamic.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any maskable"
      },
      {
        src: "/logo-dynamic.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any maskable"
      }
    ]
  });
});

/* HEALTH MONITOR */
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    uptime: Math.floor(process.uptime()),
    version: require("../package.json").version,
    connected: connectedUsers
  });
});

/*   BROADCAST*/
/* GET /broadcast/status — returns current broadcast or null */
app.get("/broadcast/status", (req, res) => {
  if (!currentBroadcast) return res.json({ live: false });
  res.json({
    live: true,
    uploader: currentBroadcast.uploader,
    channel: currentBroadcast.channel,
    startedAt: currentBroadcast.startedAt
  });
});

/* POST /broadcast/start */
app.post("/broadcast/start", broadcastLimiter, (req, res) => {

  if (currentBroadcast) {
    return res.status(409).json({
      error: "Broadcast already in progress",
      uploader: currentBroadcast.uploader
    });
  }

  let { uploader, channel, socketId } = req.body;
  if (typeof uploader !== "string" || !uploader.trim() || typeof channel !== "string" || !channel.trim()) {
    return res.status(400).json({ error: "uploader and channel required" });
  }
  uploader = cleanName(uploader, 64);
  channel = cleanName(channel, 64);

  // Owner token is generated server-side and returned only to the starter.
  // Ending a broadcast requires presenting it, so a non-owner cannot end it.
  const ownerToken = crypto.randomBytes(24).toString("hex");

  currentBroadcast = {
    uploader,
    channel,
    startedAt: Date.now(),
    socketId,
    ownerToken
  };

  io.emit("broadcast-started", {
    uploader: currentBroadcast.uploader,
    channel: currentBroadcast.channel,
    startedAt: currentBroadcast.startedAt
  });

  console.log(`Broadcast started by ${uploader}`);
  res.json({
    ok: true,
    ownerToken,
    uploader,
    channel,
    startedAt: currentBroadcast.startedAt
  });
});

/* POST /broadcast/end */
app.post("/broadcast/end", (req, res) => {
  if (!currentBroadcast) return res.status(400).json({ error: "No broadcast in progress" });

  // Only the broadcaster (who holds the server-issued owner token) may end it.
  const token = req.headers["x-broadcast-token"] || (req.body && req.body.ownerToken);
  if (!token || token !== currentBroadcast.ownerToken) {
    return res.status(403).json({ error: "Only the broadcaster can end this broadcast" });
  }

  const uploader = currentBroadcast.uploader;
  currentBroadcast = null;

  io.emit("broadcast-ended", { uploader });
  console.log(`Broadcast ended by ${uploader}`);
  res.json({ ok: true });
});

/* FAVICON */
app.get("/favicon-dynamic.png", async (req, res) => {
  const b = config.branding;

  // User provided their own favicon — serve it directly
  if (b.faviconPath) {
    const fp = path.resolve(process.cwd(), b.faviconPath);
    if (fs.existsSync(fp)) return res.sendFile(fp);
  }

  // Try to generate favicon from logo using sharp
  if (b.logoPath && sharp) {
    const lp = path.resolve(process.cwd(), b.logoPath);
    if (fs.existsSync(lp)) {
      try {
        const buf = await sharp(lp).resize(32, 32).png().toBuffer();
        res.set("Content-Type", "image/png");
        return res.send(buf);
      } catch (e) { }
    }
  }

  // Fall back to default favicon
  const defaultFavicon = path.join(__dirname, "../client/assets/favicon.png");
  if (fs.existsSync(defaultFavicon)) return res.sendFile(defaultFavicon);

  res.sendStatus(404);
});



/* LOGO */
app.get("/logo-dynamic.png", (req, res) => {
  const b = config.branding;

  if (b.logoPath) {
    const lp = path.resolve(process.cwd(), b.logoPath);
    if (fs.existsSync(lp)) return res.sendFile(lp);
  }

  // Fall back to default logo
  const defaultLogo = path.join(__dirname, "../client/assets/logo.png");
  if (fs.existsSync(defaultLogo)) return res.sendFile(defaultLogo);

  res.sendStatus(404);
});

/* ============================
   SOCKET CONNECTION LOGGING
============================ */
// in-memory seen tracking — item id → Set of viewer names.
// Shared with cleanup.js so expired items get purged from it too.
const seenBy = require("./seen");

// Broadcast state — null when IDLE, populated when LIVE
let currentBroadcast = null;

let connectedUsers = 0;

// Register a handler that cannot take the process down. The payload is an
// object before anything destructures it, and an exception it throws is
// logged instead of escaping: inside a socket callback an exception is an
// uncaught exception, and Node exits.
function listen(socket, event, handler) {
  socket.on(event, data => {
    try {
      handler(data !== null && typeof data === "object" ? data : {});
    } catch (e) {
      console.warn(`Socket handler "${event}" failed:`, e.message);
    }
  });
}

// The socket of another client, looked up by the id the server handed out.
function peer(id) {
  return typeof id === "string" ? io.sockets.sockets.get(id) : undefined;
}

// A WebRTC description or candidate is passed on only as the small JSON
// object the browsers produce — never as a primitive or a megabyte.
function relayable(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    return JSON.stringify(value).length <= 64 * 1024;
  } catch {
    return false;
  }
}
// The websocket carries every item as it is shared, so it gets the same door
// as the HTTP routes. engine.io answers the handshake itself — requireAuth
// never sees it — which is why the check has to live here.
io.use((socket, next) => {
  if (!config.auth.passphrase) return next();

  if (safeEqual(socket.handshake.headers["x-passphrase"], config.auth.passphrase)) return next();

  if (isValidSession(cookieValue(socket.handshake.headers.cookie, COOKIE_NAME))) return next();

  next(new Error("Unauthorized"));
});

io.on("connection", (socket) => {
  connectedUsers++;
  io.emit("user-count", connectedUsers);

  let username = "Unknown";

  listen(socket, "join", name => {
    username = cleanName(name, 64) || "Unknown";
    console.log(username + " connected | total:", connectedUsers);
  });

  listen(socket, "seen", ({ id, name }) => {
    // What the web client sends: the item's numeric id and the viewer's name.
    if (!Number.isInteger(id) || id <= 0) return;
    const viewer = cleanName(name, 64);
    if (!viewer) return;
    if (!seenBy.has(id)) seenBy.set(id, new Set());
    seenBy.get(id).add(viewer); // name instead of socket.id
    const count = seenBy.get(id).size;
    console.log(`seen: item ${id} | count: ${count}`);
    io.emit("seen-update", { id, count });
  });

  // WebRTC — viewer joins, notify broadcaster to initiate peer connection
  listen(socket, "broadcast-join", () => {
    if (!currentBroadcast) return;
    // tell broadcaster a new viewer has joined, pass viewer's socket id
    const broadcasterSocket = peer(currentBroadcast.socketId);
    if (broadcasterSocket) {
      broadcasterSocket.emit("webrtc-viewer-joined", { viewerId: socket.id });
    }
  });

  // WebRTC — broadcaster sends offer to a specific viewer
  listen(socket, "webrtc-offer", ({ offer, viewerId }) => {
    if (!relayable(offer)) return;
    const viewerSocket = peer(viewerId);
    if (viewerSocket) {
      viewerSocket.emit("webrtc-offer", { offer, broadcasterId: socket.id });
    }
  });

  // WebRTC — viewer sends answer back to broadcaster
  listen(socket, "webrtc-answer", ({ answer, broadcasterId }) => {
    if (!relayable(answer)) return;
    const broadcasterSocket = peer(broadcasterId);
    if (broadcasterSocket) {
      broadcasterSocket.emit("webrtc-answer", { answer, viewerId: socket.id });
    }
  });

  // WebRTC — ICE candidate exchange, both directions
  listen(socket, "webrtc-ice", ({ candidate, targetId }) => {
    if (!relayable(candidate)) return;
    const targetSocket = peer(targetId);
    if (targetSocket) {
      targetSocket.emit("webrtc-ice", { candidate, fromId: socket.id });
    }
  });

  // Broadcast — raise hand, relay to broadcaster
  listen(socket, "broadcast-reaction", ({ from }) => {
    if (!currentBroadcast || typeof from !== "string") return;
    io.emit("broadcast-reaction-received", { from: cleanName(from, 64) });
  });
  socket.on("disconnect", () => {
    connectedUsers--;
    console.log(username + " disconnected | total:", connectedUsers);
    io.emit("user-count", connectedUsers);

    if (currentBroadcast && currentBroadcast.socketId === socket.id) {
      currentBroadcast = null;
      io.emit("broadcast-ended");
      console.log("Broadcast ended — broadcaster disconnected");
    }
  });
});


/* ============================
   SHOW LOCAL + LAN URL
============================ */

function getLocalIP() {
  return pickLanIP(os.networkInterfaces());
}


function listenOnFreePort(server, preferredPort) {
  return new Promise((resolve, reject) => {
    if (!Number.isInteger(preferredPort) || preferredPort < 1 || preferredPort > 65535) {
      return reject(new Error("No free port left to try"));
    }
    server.listen(preferredPort, () => resolve(server.address().port));
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        server.removeAllListeners('error');
        listenOnFreePort(server, preferredPort + 1).then(resolve).catch(reject);
      } else {
        reject(err);
      }
    });
  });
}

function writeRuntimeConfig(ip, port) {
  const dataDir = process.env.INSTBYTE_DATA;
  if (!dataDir) return;

  const runtimePath = path.join(dataDir, ".runtime.json");
  const payload = JSON.stringify({
    url: `http://${ip}:${port}`,
    passphrase: config.auth.passphrase
  }, null, 2);

  try {
    fs.writeFileSync(runtimePath, payload, "utf-8");
  } catch (e) {
    console.warn("Warning: could not write CLI runtime config:", e.message);
  }
}

const PREFERRED = parseInt(process.env.PORT) || config.server.port;

const localIP = getLocalIP();

let PORT;

if (process.env.INSTBYTE_BOOT === '1') {
  listenOnFreePort(server, PREFERRED).then(async p => {
    PORT = p;
    console.log("\nInstbyte running");
    console.log("Local:   http://localhost:" + PORT);
    console.log("Network: http://" + localIP + ":" + PORT);
    if (PORT !== PREFERRED) {
      console.log(`(port ${PREFERRED} was busy, switched to ${PORT})`);
    }

    console.log("");
    writeRuntimeConfig(localIP, PORT);

    // Already serving. Bring the disk layout up to date behind the request
    // path: move legacy uploads into monthly folders, refresh text mirrors,
    // then remove files that no longer have a row.
    runStartupMaintenance(db).catch(err => {
      console.warn("Storage maintenance failed:", err.message);
    });
  }).catch(err => {
    console.error("Failed to start server:", err.message);
    process.exit(1);
  });
}

module.exports = { app, server, sessions, sweepSessions, shutdown };


// ========================
// GRACEFUL SHUTDOWN
// ========================
let shuttingDown = false;

function shutdown(signal) {
  // A second Ctrl-C, or the desktop shell's deadline on top of its own signal.
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal} received — shutting down gracefully...`);

  // Every open page holds a connection to the live feed, and server.close()
  // waits for each one: with a tab open anywhere — the desktop app's own
  // window always is — it was the timeout below that ended the process, not
  // a clean stop. Closing the feed ends them; it closes the HTTP server too.
  io.close(() => {
    console.log("HTTP server closed");

    // close database connection
    db.close((err) => {
      if (err) console.error("Error closing database:", err);
      else console.log("Database connection closed");
      console.log("Shutdown complete");
      process.exit(0);
    });
  });

  // The two closes above end every connection that is still in order. One
  // that is not — a peer that went away without closing its end, a proxy in
  // between that keeps its own — never leaves by itself, and while it stays
  // the HTTP server is not closed. A second later it is cut off.
  setTimeout(() => {
    if (!liveSockets.size) return;
    console.log(`Closing ${liveSockets.size} connection(s) that did not go`);
    for (const socket of liveSockets) socket.destroy();
  }, 1000).unref();

  // force exit after 10 seconds if something hangs
  setTimeout(() => {
    console.error("Forced shutdown after timeout");
    process.exit(1);
  }, 10000);
}

// Nothing above should let an error escape, but this process is the whole
// app when it runs behind the desktop shell or `npx instbyte`. Log it and
// carry on — and only give up if it keeps happening, which is a state a
// restart can mend and this cannot.
if (process.env.INSTBYTE_BOOT === "1") {
  let escaped = 0;
  setInterval(() => { escaped = 0; }, 60000).unref();
  for (const event of ["uncaughtException", "unhandledRejection"]) {
    process.on(event, (err) => {
      console.error(`[${event}]`, err);
      if (++escaped < 5) return;
      console.error("Five errors in one minute — exiting so the app can start a fresh server.");
      process.exit(1);
    });
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));