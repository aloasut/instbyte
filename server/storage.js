"use strict";

/**
 * server/storage.js
 *
 * Everything that touches the uploads directory on disk.
 *
 *   <uploads>/YYYY/MM/<ts>-<id>-<name>                       uploaded files, bucketed by month
 *   <uploads>/YYYY/MM/instbyte-<date>-<time>-<id>-<slug>.md  text mirrors
 *
 * SQLite stays the source of truth for reads (listing, search, pagination).
 * The disk is a mirror that every write path keeps in step — create, edit,
 * move, pin, rename, delete and expiry all come through here.
 *
 * This module never opens the database itself: callers hand it rows, or pass
 * the db handle into the sync helpers.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const UPLOADS_DIR = process.env.INSTBYTE_UPLOADS
  || path.join(__dirname, "../uploads");

// Create the uploads folder if it doesn't exist yet.
// Needed for Docker — the volume mount replaces anything created during build.
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// A name has to fit in one APFS directory entry (255 UTF-8 bytes). Leave room
// for the prefix we put in front of the user's original name.
const MAX_NAME_BYTES = 240;
const MAX_SLUG_BYTES = 60;

// Uploaded files: "<13-digit timestamp>-<6 hex>-<original name>". Uploads from
// before monthly folders were "<13-digit timestamp>-<original name>" and still
// match, which is what lets the orphan scan recognise them.
const UPLOAD_NAME_RE = /^\d{13}-/;
// Text mirrors: "instbyte-YYYYMMDD-HHmmss-<item id>-<slug>.md"
const MIRROR_NAME_RE = /^instbyte-\d{8}-\d{6}-\d+-[^/]*\.md$/;
// Leftovers of an atomic write that was cut short ("<name>.<pid>.tmp")
const TEMP_NAME_RE = /\.\d+\.tmp$/;
// Only these two levels of folder are ours to prune when they empty out.
const YEAR_DIR_RE = /^\d{4}$/;
const MONTH_DIR_RE = /^\d{2}$/;

// ========================
// PATHS
// ========================

function pad2(n) {
  return String(n).padStart(2, "0");
}

// "YYYY/MM" in the machine's local time — the clock the user reads in Finder
function monthBucket(ts) {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return monthBucket(Date.now());
  return String(d.getFullYear()).padStart(4, "0") + "/" + pad2(d.getMonth() + 1);
}

// Relative paths are always stored with "/" so they round-trip on every platform
function toPosix(rel) {
  return String(rel).replace(/\\/g, "/");
}

function byteLength(str) {
  return Buffer.byteLength(str, "utf8");
}

// Cut a string down to a UTF-8 byte budget without splitting a character
function truncateBytes(str, maxBytes) {
  if (byteLength(str) <= maxBytes) return str;
  let out = "";
  for (const ch of str) {
    if (byteLength(out + ch) > maxBytes) break;
    out += ch;
  }
  return out;
}

// Absolute path of a stored file, or null when the path would lead outside the
// uploads directory. Accepts both the current "YYYY/MM/name" form and the flat
// bare filenames older rows still carry.
function resolveStoredPath(rel) {
  if (!rel || typeof rel !== "string" || path.isAbsolute(rel)) return null;

  const normalized = path.posix.normalize(toPosix(rel));
  if (!normalized || normalized === "." ||
      normalized === ".." || normalized.startsWith("../")) {
    return null;
  }

  const root = path.resolve(UPLOADS_DIR);
  const abs = path.resolve(root, normalized);
  if (abs === root || !abs.startsWith(root + path.sep)) return null;
  return abs;
}

// Relative "YYYY/MM/name" path for a file that lives under the uploads dir
function pathFromUploads(abs) {
  return toPosix(path.relative(UPLOADS_DIR, abs));
}

// ========================
// NAMES
// ========================

// Strips everything that must not appear in a stored name. Length is left to
// uploadBasename, which measures in bytes and keeps the extension.
function sanitiseFilename(name) {
  return String(name || "")
    .replace(/[/\\?%*:|"<>\x00]/g, "_") // strip path separators and dangerous chars
    .replace(/\.{2,}/g, ".")            // collapse .. sequences
    .trim();
}

// Stored name for a new upload. The random middle section keeps two uploads
// that land in the same millisecond from overwriting each other.
function uploadBasename(originalname) {
  const prefix = Date.now() + "-" + crypto.randomBytes(3).toString("hex") + "-";

  let safe = sanitiseFilename(originalname);
  if (!safe) safe = "file";

  // Long names (CJK ones especially) can blow past the byte limit once the
  // prefix is added — trim the stem, keep as much of the extension as fits.
  const budget = MAX_NAME_BYTES - byteLength(prefix);
  if (byteLength(safe) > budget) {
    const ext = truncateBytes(path.extname(safe), 16);
    const stem = truncateBytes(safe, Math.max(1, budget - byteLength(ext))).trim();
    safe = stem + ext;
  }

  return prefix + safe;
}

function firstLine(text) {
  return String(text || "").split(/\r?\n/, 1)[0].trim();
}

// Short, filesystem-safe label taken from the title, or the first line of the
// content when the item has no title. Fixed at creation — renaming an item
// later only rewrites the file header, never the file name.
function textMirrorSlug(item) {
  const source = (item.title && item.title.trim())
    || firstLine(item.content).replace(/^[#>\s]+/, "")
    || "text";

  let slug = source
    .replace(/[\\/\x00-\x1f\x7f]/g, " ") // separators and control chars
    .replace(/\s+/g, "-")
    .replace(/^[.\-\s]+/, "")
    .replace(/[.\-\s]+$/, "");

  slug = truncateBytes(slug, MAX_SLUG_BYTES).replace(/[.\-\s]+$/, "");
  return slug || "text";
}

function textMirrorBasename(item) {
  const d = new Date(item.created_at);
  const t = isNaN(d.getTime()) ? new Date() : d;
  const date = String(t.getFullYear()).padStart(4, "0") + pad2(t.getMonth() + 1) + pad2(t.getDate());
  const time = pad2(t.getHours()) + pad2(t.getMinutes()) + pad2(t.getSeconds());

  return `instbyte-${date}-${time}-${item.id}-${textMirrorSlug(item)}.md`;
}

// "YYYY/MM/instbyte-…-<id>-<slug>.md" for a text row that has no mirror yet
function textMirrorRel(item) {
  return monthBucket(item.created_at) + "/" + textMirrorBasename(item);
}

// True only for files Instbyte itself wrote. Anything else in the uploads tree
// was put there by the user and is never touched by cleanup or the orphan scan.
function isManagedName(name) {
  return UPLOAD_NAME_RE.test(name) || MIRROR_NAME_RE.test(name) || TEMP_NAME_RE.test(name);
}

// ========================
// TEXT MIRRORS
// ========================

function isoDate(ts) {
  const d = new Date(ts);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

// The on-disk form of a text item: a metadata header followed by the content
// exactly as it was shared. Each header value is JSON-quoted, which is also a
// valid YAML double-quoted scalar, so titles and names containing quotes or
// newlines cannot break the header.
function renderTextDocument(item) {
  const header = {
    id: item.id,
    type: "text",
    channel: item.channel || "",
    uploader: item.uploader || "",
    title: item.title || "",
    pinned: !!item.pinned,
    created_at: isoDate(item.created_at),
    edited_at: item.edited_at ? isoDate(item.edited_at) : null,
    generator: "Instbyte",
  };

  const lines = Object.entries(header)
    .map(([key, value]) => key + ": " + JSON.stringify(value));

  return "---\n" + lines.join("\n") + "\n---\n\n" + (item.content || "");
}

// Write via a sibling temp file + rename so a reader never sees a half-written
// mirror and an interrupted write cannot destroy the previous copy.
function atomicWrite(abs, data) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = abs + "." + process.pid + ".tmp";
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, abs);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* nothing to clean up */ }
    throw e;
  }
}

// Bring the .md mirror of one text row in line with the row.
// Returns { rel, assigned, changed }, or null when there is nothing to write
// (not a text item, unusable path, or the write failed).
//   assigned — the row had no file_path yet, so the caller should persist rel
//   changed  — the file on disk was missing or out of date and got rewritten
function syncTextMirror(item) {
  if (!item || item.type !== "text") return null;

  const assigned = !item.file_path;
  const rel = toPosix(assigned ? textMirrorRel(item) : item.file_path);
  const abs = resolveStoredPath(rel);
  if (!abs) return null;

  const doc = renderTextDocument(item);

  let changed = true;
  try {
    if (fs.existsSync(abs)) {
      changed = fs.readFileSync(abs, "utf8") !== doc;
    }
    if (changed) atomicWrite(abs, doc);
  } catch (e) {
    console.warn("Text mirror not written for item " + item.id + ":", e.message);
    return null;
  }

  return { rel, assigned, changed };
}

// Sync many text rows without stalling the event loop — a channel rename can
// touch every text item in a large channel.
function resyncTextMirrors(db, rows) {
  const list = Array.isArray(rows) ? rows.slice() : [];

  return new Promise(resolve => {
    let scanned = 0;
    let written = 0;

    function batch() {
      const slice = list.splice(0, 50);
      if (!slice.length) return resolve({ scanned, written });

      let pending = slice.length;
      const done = () => {
        if (--pending === 0) setImmediate(batch);
      };

      slice.forEach(item => {
        const result = syncTextMirror(item);
        scanned++;
        if (!result) return done();
        if (result.changed) written++;

        if (!result.assigned) return done();
        db.run("UPDATE items SET file_path=? WHERE id=?", [result.rel, item.id], () => done());
      });
    }

    batch();
  });
}

// Re-read one row and sync its mirror. Always works from what the database
// holds right now, so callers can fire it straight after any UPDATE.
// Resolves to the mirror's relative path, or null. Never rejects.
function syncTextMirrorRow(db, id) {
  return new Promise(resolve => {
    db.get("SELECT * FROM items WHERE id=?", [id], (err, item) => {
      if (err || !item) return resolve(null);

      const result = syncTextMirror(item);
      if (!result) return resolve(null);
      if (!result.assigned) return resolve(result.rel);

      db.run("UPDATE items SET file_path=? WHERE id=?", [result.rel, id], err => {
        resolve(err ? null : result.rel);
      });
    });
  });
}

// ========================
// DELETE
// ========================

// Remove the YYYY and MM folders above a deleted file once they are empty.
// Only folders that match our own naming are candidates.
function pruneEmptyMonthDirs(startDir) {
  const root = path.resolve(UPLOADS_DIR);
  let dir = path.resolve(startDir);

  while (dir.startsWith(root + path.sep)) {
    const parent = path.dirname(dir);
    const name = path.basename(dir);
    const isBucket = (YEAR_DIR_RE.test(name) && parent === root) ||
      (MONTH_DIR_RE.test(name) && YEAR_DIR_RE.test(path.basename(parent)) && path.dirname(parent) === root);
    if (!isBucket) return;

    // Removing it is the emptiness test: the call fails on a folder that
    // still holds something. Reading the folder to find that out cost a pass
    // over every name in it, after each of thousands of deletions.
    try {
      fs.rmdirSync(dir);
    } catch (e) {
      return; // not empty, already gone, or not ours to remove
    }
    dir = parent;
  }
}

// Delete the stored file of an item (upload or text mirror). Returns true when
// a file was removed. A missing file is not an error.
function deleteStoredFile(item) {
  const abs = resolveStoredPath(item && (item.file_path || item.filename));
  if (!abs) return false;

  try {
    fs.unlinkSync(abs);
  } catch (e) {
    if (e.code !== "ENOENT") {
      console.warn("Could not delete stored file " + abs + ":", e.message);
    }
    return false;
  }

  pruneEmptyMonthDirs(path.dirname(abs));
  return true;
}

// Remove the stored files of many items — a channel being cleared or deleted,
// a retention pass — and let the server breathe in between. The folders are
// looked at once at the end, not after every file.
// Resolves to the number of files removed.
function deleteStoredFiles(items, batchSize = 100) {
  const queue = Array.isArray(items) ? items.slice() : [];
  const folders = new Set();
  let removed = 0;

  return new Promise(resolve => {
    const step = () => {
      for (const item of queue.splice(0, batchSize)) {
        const abs = resolveStoredPath(item && (item.file_path || item.filename));
        if (!abs) continue;
        try {
          fs.unlinkSync(abs);
          folders.add(path.dirname(abs));
          removed++;
        } catch (e) {
          if (e.code !== "ENOENT") {
            console.warn("Could not delete stored file " + abs + ":", e.message);
          }
        }
      }
      if (queue.length) return setImmediate(step);
      for (const folder of folders) pruneEmptyMonthDirs(folder);
      resolve(removed);
    };
    step();
  });
}

// Every regular file under dir, depth-first. Symlinks are skipped rather than
// followed so a link to somewhere else on disk can't pull in foreign files.
function walkFiles(dir) {
  let out = [];

  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return out;
  }

  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      out = out.concat(walkFiles(abs));
    } else if (entry.isFile()) {
      out.push(abs);
    }
  }
  return out;
}

module.exports = {
  UPLOADS_DIR,
  monthBucket,
  toPosix,
  truncateBytes,
  resolveStoredPath,
  pathFromUploads,
  sanitiseFilename,
  uploadBasename,
  textMirrorSlug,
  textMirrorBasename,
  textMirrorRel,
  isManagedName,
  renderTextDocument,
  syncTextMirror,
  resyncTextMirrors,
  syncTextMirrorRow,
  deleteStoredFiles,
  deleteStoredFile,
  pruneEmptyMonthDirs,
  walkFiles,
};