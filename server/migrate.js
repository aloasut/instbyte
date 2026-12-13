"use strict";

/**
 * server/migrate.js
 *
 * Startup maintenance. Runs once, right after the server starts listening —
 * never before — so an upgrade can neither delay nor block the service.
 *
 *   1. legacy uploads   files from before monthly folders move into YYYY/MM
 *   2. text mirrors     every text item gets an up-to-date .md copy on disk
 *   3. orphan scan      files Instbyte wrote that no longer have a row go away
 *
 * Each step is idempotent, so an interrupted run simply finishes on the next
 * start. The orphan scan only ever deletes files that carry an Instbyte name;
 * anything a user put in the uploads folder themselves is left alone.
 */

const fs = require("fs");
const path = require("path");
const storage = require("./storage");

function all(db, sql, params) {
  return new Promise((resolve, reject) => {
    db.all(sql, params || [], (err, rows) => (err ? reject(err) : resolve(rows)));
  });
}

function run(db, sql, params) {
  return new Promise((resolve, reject) => {
    db.run(sql, params || [], err => (err ? reject(err) : resolve()));
  });
}

/* STEP 1 — LEGACY UPLOADS
 Older items point at a flat file in the uploads root. Move each one into the
 month folder of its creation time and record the new relative path. */
async function migrateLegacyFiles(db) {
  const rows = await all(db,
    `SELECT * FROM items
     WHERE type='file' AND filename IS NOT NULL AND (file_path IS NULL OR file_path='')`);

  let moved = 0;

  for (const item of rows) {
    const rel = storage.monthBucket(item.created_at) + "/" +
      path.posix.basename(storage.toPosix(item.filename));
    const dst = storage.resolveStoredPath(rel);
    if (!dst) continue;

    const src = storage.resolveStoredPath(item.filename);
    if (src && src !== dst && fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      try {
        fs.renameSync(src, dst);
      } catch (e) {
        if (e.code !== "EXDEV") {
          console.warn("Could not move legacy upload " + item.filename + ":", e.message);
          continue;
        }
        // different volume: copy, then drop the original
        fs.copyFileSync(src, dst);
        fs.unlinkSync(src);
      }
      moved++;
    }

    // Also recorded when the file itself is already gone — the item was broken
    // before the migration and this stops it being retried on every start.
    await run(db, "UPDATE items SET file_path=? WHERE id=?", [rel, item.id]);
  }

  return { found: rows.length, moved };
}

/* STEP 2 — TEXT MIRRORS
 Write a mirror for text items that never had one, and rewrite any that no
 longer match their row. Compares the full document, so a mirror that is
 already current costs one small read and no write. Only what is shared is
 mirrored: the document of an entry in the trash is written when it is put
 back. */
async function reconcileTextMirrors(db) {
  // What is shared: an entry in the trash has no document in the folder until
  // it is put back.
  const rows = await all(db, `SELECT * FROM items WHERE type='text' AND deleted_at IS NULL`);
  return storage.resyncTextMirrors(db, rows);
}

/* STEP 3 — ORPHAN SCAN
 Removes files Instbyte wrote that have no matching row — ghosts left by
 aborted uploads or deletes that lost the file. Walks the whole tree. */
async function scanOrphans(db) {
  const rows = await all(db, `SELECT file_path, filename FROM items`);
  const known = new Set();

  for (const row of rows) {
    const rel = row.file_path || row.filename;
    if (rel) known.add(storage.toPosix(rel));
  }

  let removed = 0;

  for (const abs of storage.walkFiles(storage.UPLOADS_DIR)) {
    if (known.has(storage.pathFromUploads(abs))) continue;
    if (!storage.isManagedName(path.basename(abs))) continue;

    try {
      fs.unlinkSync(abs);
      storage.pruneEmptyMonthDirs(path.dirname(abs));
      removed++;
      console.log("Orphan removed:", storage.pathFromUploads(abs));
    } catch (e) {
      console.warn("Could not remove orphan " + abs + ":", e.message);
    }
  }

  return removed;
}

/* ========================
   ENTRY POINT
============================ */

async function runStartupMaintenance(db) {
  const legacy = await migrateLegacyFiles(db);
  const mirrors = await reconcileTextMirrors(db);
  const orphans = await scanOrphans(db);

  if (legacy.moved) console.log(`Moved ${legacy.moved} legacy upload(s) into monthly folders`);
  if (mirrors.written) console.log(`Text mirrors: ${mirrors.written} of ${mirrors.scanned} written`);
  if (orphans) console.log(`Removed ${orphans} orphan file(s)`);

  return { legacy, mirrors, orphans };
}

module.exports = {
  runStartupMaintenance,
  migrateLegacyFiles,
  reconcileTextMirrors,
  scanOrphans,
};