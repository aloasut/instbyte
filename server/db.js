const sqlite3 = require("sqlite3").verbose();
const path = require("path");

const dbPath = process.env.INSTBYTE_DATA
  ? path.join(process.env.INSTBYTE_DATA, "db.sqlite")
  : path.join(__dirname, "../db.sqlite");

const db = new sqlite3.Database(dbPath);
db.configure("busyTimeout", 5000);

db.serialize(() => {

  // ITEMS TABLE
  db.run(`
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT,
      content TEXT,
      filename TEXT,
      size INTEGER DEFAULT 0,
      channel TEXT,
      uploader TEXT,
      pinned INTEGER DEFAULT 0,
      created_at INTEGER
    )
  `);

  // CHANNELS TABLE
  db.run(`
    CREATE TABLE IF NOT EXISTS channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE,
      pinned INTEGER DEFAULT 0
    )
  `);

  db.run(`ALTER TABLE items ADD COLUMN size INTEGER DEFAULT 0`, () => { });
  db.run(`ALTER TABLE channels ADD COLUMN pinned INTEGER DEFAULT 0`, () => { });

  // "YYYY/MM/<name>" — where the item's file sits inside the uploads dir.
  // Text items have one too: their .md mirror. NULL on rows not migrated yet.
  db.run(`ALTER TABLE items ADD COLUMN file_path TEXT DEFAULT NULL`, () => { });
  db.run(`ALTER TABLE items ADD COLUMN title TEXT DEFAULT ''`, () => { });
  db.run(`ALTER TABLE items ADD COLUMN edited_at INTEGER DEFAULT NULL`, () => { });

  // What one Send sends is one entry: a note and the files that came with it
  // share a group id. NULL on every row that is an entry of its own.
  db.run(`ALTER TABLE items ADD COLUMN group_id TEXT DEFAULT NULL`, () => { });

  // When an entry was moved to the trash. NULL while it is shared; the moment
  // the delete icon sent it there while it waits — to be put back, or removed
  // for good when the trash is emptied.
  db.run(`ALTER TABLE items ADD COLUMN deleted_at INTEGER DEFAULT NULL`, () => { });

  // Insert default channels if empty
  db.get("SELECT COUNT(*) as count FROM channels", (err, row) => {
    if (err) {
      console.error("Channel count error:", err);
      return;
    }

    if (err) {
      console.error("Could not read the channel table:", err.message);
      return;
    }

    if (row.count === 0) {
      // One statement, so the order is the one written here. Separate
      // statements run side by side in the thread pool and land in
      // whatever order they finish — the first channel is the one a new
      // visitor is shown.
      const defaults = ["general", "projects", "assets", "temp"];
      db.run(
        `INSERT INTO channels (name) VALUES ${defaults.map(() => "(?)").join(", ")}`,
        defaults,
        err => {
          if (err) console.error("Could not create the default channels:", err.message);
        }
      );
    }
  });

});

module.exports = db;
