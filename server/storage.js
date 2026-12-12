"use strict";

/**
 * server/storage.js
 *
 * Everything that touches the uploads directory on disk.
 *
 *   <uploads>/YYYY/MM/<ts>-<id>-<name>                       uploaded files, bucketed by month
 *   <uploads>/YYYY/MM/instbyte-<date>-<time>-<id>-<slug>.md  text mirrors
 *   <data>/.tmp/<id>-<name>                                     pasted files, waiting to be sent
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

// A stored name: `prefix`, then the user's own name, made to fit beside it.
function storedName(prefix, originalname) {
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

// What stands in front of every uploaded file's stored name. The random
// middle section keeps two uploads that land in the same millisecond from
// overwriting each other.
const uploadPrefix = () => Date.now() + "-" + crypto.randomBytes(3).toString("hex") + "-";

// Stored name for a new upload: "<time>-<id>-<original name>".
function uploadBasename(originalname) {
  return storedName(uploadPrefix(), originalname);
}

// Where a new upload is written: its month folder, under a stored name that
// nothing there has. The random part of a stored name keeps two uploads of
// one millisecond apart as a rule; this makes sure of it instead of trusting
// the dice, so that a file is never written over another — whatever their
// names.
function newUploadPath(originalname) {
  const dir = path.join(UPLOADS_DIR, monthBucket(Date.now()));
  let abs;
  do {
    abs = path.join(dir, uploadBasename(originalname));
  } while (fs.existsSync(abs));
  return abs;
}

// The name a file was shared under: its stored name without the prefix that
// keeps the stored names apart on disk. Files from before monthly folders
// carry only the timestamp.
function sharedName(stored) {
  return String(stored || "")
    .replace(/^\d{13}-[0-9a-f]{6}-/, "")
    .replace(/^\d{13}-/, "") || "file";
}

// ========================
// STAGED FILES
// ========================
// A file pasted into the box is not shared yet. It goes to the server at
// once — it may be far too large for a browser to keep — and waits in the
// data directory's ".tmp" as "<id>-<name>" until it is sent; the page keeps
// only the id. The send moves it into the month folder, which is a rename
// when both are on one disk, so a file of a gigabyte is sent as fast as a
// small one. Nothing is served from there, nothing is in the database, and
// what is never sent goes with the retention pass.

const STAGE_DIR = process.env.INSTBYTE_DATA
  ? path.join(process.env.INSTBYTE_DATA, ".tmp")
  : path.join(path.dirname(UPLOADS_DIR), ".tmp");

// 20 hex characters — as long as the prefix a stored name carries, so a name
// cut to fit beside this one fits the stored name as well. Not a pattern
// Instbyte gives its own files, so nothing mistakes a staged file for one.
const STAGED_ID_RE = /^[0-9a-f]{20}$/;

function newStageId() {
  return crypto.randomBytes(10).toString("hex");
}

// The name a staged file waits under.
function stagedBasename(id, originalname) {
  return storedName(id + "-", originalname);
}

// The name a staged file was shared under.
function stagedName(basename) {
  return String(basename).replace(/^[0-9a-f]{20}-/, "");
}

// The staged file with this id — { abs, name, size } — or null when there is
// none: never sent and already swept, taken back, or no id of ours at all.
function findStaged(id) {
  if (typeof id !== "string" || !STAGED_ID_RE.test(id)) return null;
  let entries;
  try {
    entries = fs.readdirSync(STAGE_DIR);
  } catch (e) {
    return null; // nothing has been staged yet
  }
  const hit = entries.find(entry => entry.startsWith(id + "-"));
  if (!hit) return null;

  const abs = path.join(STAGE_DIR, hit);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (e) {
    return null;
  }
  return stat.isFile() ? { abs, name: stagedName(hit), size: stat.size } : null;
}

// Move a staged file into the month folder of now, under a stored name of
// its own. Resolves to the file fields of its row — { filename, file_path,
// size } — or null when there was no file to move or it would not move.
function promoteStaged(id) {
  const hit = findStaged(id);
  if (!hit) return null;

  const abs = newUploadPath(hit.name);
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.renameSync(hit.abs, abs);
  } catch (e) {
    if (e.code !== "EXDEV") {
      console.warn("Could not move staged file " + hit.abs + ":", e.message);
      try { fs.unlinkSync(abs); } catch (_) { /* nothing of ours there */ }
      return null;
    }
    // Another disk: copy it across, then drop the original.
    try {
      fs.copyFileSync(hit.abs, abs);
      fs.unlinkSync(hit.abs);
    } catch (err) {
      console.warn("Could not move staged file " + hit.abs + ":", err.message);
      try { fs.unlinkSync(abs); } catch (_) { /* nothing of ours there */ }
      return null;
    }
  }
  return {
    filename: path.basename(abs),
    file_path: pathFromUploads(abs),
    size: hit.size,
  };
}

// A staged file taken back out of the box before it was sent. Returns true
// when a file was removed.
function discardStaged(id) {
  const hit = findStaged(id);
  if (!hit) return false;
  try {
    fs.unlinkSync(hit.abs);
  } catch (e) {
    return false;
  }
  return true;
}

// Staged files last touched before `cutoff` — pasted and never sent — go the
// way of what was shared and grew too old. Resolves to how many were removed.
function purgeStaged(cutoff) {
  let entries;
  try {
    entries = fs.readdirSync(STAGE_DIR, { withFileTypes: true });
  } catch (e) {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    // Not a link: where it points is not ours to remove.
    if (!entry.isFile()) continue;
    const abs = path.join(STAGE_DIR, entry.name);
    try {
      if (fs.statSync(abs).mtimeMs >= cutoff) continue;
      fs.unlinkSync(abs);
      removed++;
    } catch (e) {
      /* gone already, or not ours to remove */
    }
  }
  return removed;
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

// A link whose text may hold brackets, and whose target may hold spaces.
function markdownLink(text, target) {
  return `[${String(text).replace(/[[\]]/g, "\\$&")}](${target.split("/").map(encodeURIComponent).join("/")})`;
}

// A file as it stands in the document of the entry it belongs to: a picture
// is shown, anything else is a link by its name. The link is relative to the
// document, which lies in the same month's folder as a rule.
function fileBlock(file, documentRel) {
  const rel = toPosix(file.file_path || file.filename);
  let link = path.posix.relative(path.posix.dirname(toPosix(documentRel)), rel);
  if (!link.startsWith(".")) link = "./" + link;
  const name = sharedName(file.filename);
  return /\.(jpe?g|png|gif|webp|bmp|svg)$/i.test(name)
    ? "!" + markdownLink(name, link)
    : markdownLink(name, link);
}

// The on-disk form of an entry: a metadata header — each value JSON-quoted,
// which is also a valid YAML double-quoted scalar, so titles and names
// containing quotes or newlines cannot break it — then the content exactly
// as it was shared. A note sent with files is one document: the text, and
// after it a block for each file, pictures shown and the rest linked by name.
function renderTextDocument(item, files = []) {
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

  const head = "---\n" + lines.join("\n") + "\n---\n\n";
  if (!Array.isArray(files) || !files.length) return head + (item.content || "");

  const blocks = [String(item.content || "").replace(/\n+$/, ""),
    ...files.map(file => fileBlock(file, item.file_path || textMirrorRel(item)))]
    .filter(block => block !== "");
  return head + blocks.join("\n\n") + "\n";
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

// Bring the .md mirror of one text row in line with the row. `files` are the
// file rows of its entry, for the blocks after the note.
// Returns { rel, assigned, changed }, or null when there is nothing to write
// (not a text item, unusable path, or the write failed).
//   assigned — the row had no file_path yet, so the caller should persist rel
//   changed  — the file on disk was missing or out of date and got rewritten
function syncTextMirror(item, files = []) {
  if (!item || item.type !== "text") return null;

  const assigned = !item.file_path;
  const rel = toPosix(assigned ? textMirrorRel(item) : item.file_path);
  const abs = resolveStoredPath(rel);
  if (!abs) return null;

  const doc = renderTextDocument(item, files);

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

// The files sent with the notes among these rows, by the entry they belong
// to. A group is told apart within its channel, as it is everywhere else.
function groupFiles(db, items) {
  const groups = [...new Set(items.map(item => item.group_id).filter(Boolean))];
  if (!groups.length) return Promise.resolve(new Map());
  return new Promise(resolve => db.all(
    `SELECT * FROM items WHERE type='file' AND group_id IN (${groups.map(() => "?").join(",")}) ORDER BY id`,
    groups,
    (err, rows) => {
      const byGroup = new Map();
      if (!err) {
        for (const row of rows) {
          const key = row.channel + "\u0000" + row.group_id;
          if (!byGroup.has(key)) byGroup.set(key, []);
          byGroup.get(key).push(row);
        }
      }
      resolve(byGroup);
    }));
}

const filesKey = item => item.channel + "\u0000" + item.group_id;

// Write the mirror of one text row from what the database holds right now,
// the files of its entry included. Always { rel, assigned, changed }, or null
// when there is nothing to write. Never rejects.
function writeMirror(db, item) {
  if (!item || item.type !== "text") return Promise.resolve(null);
  const files = item.group_id
    ? groupFiles(db, [item]).then(byGroup => byGroup.get(filesKey(item)) || [])
    : Promise.resolve([]);
  return files.then(list => {
    const result = syncTextMirror(item, list);
    if (!result || !result.assigned) return result;

    return new Promise(resolve => db.run(
      "UPDATE items SET file_path=? WHERE id=?", [result.rel, item.id],
      err => resolve(err ? null : result)));
  });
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

      // The files of these rows' entries, read once for the batch.
      groupFiles(db, slice).then(byGroup => {
        let pending = slice.length;
        const done = () => {
          if (--pending === 0) setImmediate(batch);
        };

        slice.forEach(item => {
          const files = item.group_id ? byGroup.get(filesKey(item)) || [] : [];
          const result = syncTextMirror(item, files);
          scanned++;
          if (!result) return done();
          if (result.changed) written++;

          if (!result.assigned) return done();
          db.run("UPDATE items SET file_path=? WHERE id=?", [result.rel, item.id], () => done());
        });
      });
    }

    batch();
  });
}

// Re-read one row and sync its mirror. Works from what the database holds
// right now, so callers can fire it straight after any UPDATE — of the row,
// or of a file that joined its entry.
// Resolves to the mirror's relative path, or null. Never rejects.
function syncTextMirrorRow(db, id) {
  return new Promise(resolve => {
    db.get("SELECT * FROM items WHERE id=?", [id], (err, item) => {
      if (err || !item) return resolve(null);
      writeMirror(db, item).then(result => resolve(result ? result.rel : null));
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
  newUploadPath,
  sharedName,
  STAGE_DIR,
  STAGED_ID_RE,
  newStageId,
  stagedBasename,
  stagedName,
  findStaged,
  promoteStaged,
  discardStaged,
  purgeStaged,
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