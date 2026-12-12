const db = require("./db");
const config = require("./config");
const seenBy = require("./seen");
const storage = require("./storage");

// One retention pass: delete expired, unpinned items along with their files
// and any stale in-memory seenBy entries. Returns a promise so tests can await
// a single pass; the interval below just fires it and ignores the result.
function purgeExpired() {
  return new Promise((resolve) => {
    if (config.storage.retention === null) return resolve();
    const cutoff = Date.now() - config.storage.retention;

    // Only what finds the files, and they go in batches: a night's worth of
    // expired items must not hold the server up while it is done. An entry
    // goes as a whole: what expired takes the files it was sent with.
    db.all(
      `SELECT id, file_path, filename FROM items
       WHERE pinned = 0 AND (created_at < ? OR group_id IN
         (SELECT group_id FROM items WHERE created_at < ? AND pinned = 0 AND group_id IS NOT NULL))`,
      [cutoff, cutoff],
      (err, rows) => {
        if (err || !rows) return resolve();
        storage.deleteStoredFiles(rows).then(() => {
          rows.forEach((item) => {
            db.run(`DELETE FROM items WHERE id=?`, [item.id]);
            seenBy.delete(item.id); // drop stale in-memory seen tracking
          });
          // Pasted into a box and never sent: old enough to go as well.
          storage.purgeStaged(cutoff);
          resolve();
        });
      }
    );
  });
}

const interval = setInterval(purgeExpired, 10 * 60 * 1000);
interval.unref(); // don't keep the process alive just for cleanup

module.exports = { purgeExpired };
