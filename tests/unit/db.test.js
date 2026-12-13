/**
 * tests/unit/db.test.js
 *
 * A database from an earlier version opens as it is. server/db.js adds what
 * is missing the moment it opens the file — before the first request, since
 * its statements are queued ahead of anything a handler asks for — so an
 * upgrade is a matter of starting the new version on the old data directory:
 * nothing is exported, converted or started over by hand.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import os from 'os'
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)

const run = (db, sql, params = []) => new Promise((resolve, reject) => {
  db.run(sql, params, err => err ? reject(err) : resolve())
})
const all = (db, sql, params = []) => new Promise((resolve, reject) => {
  db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows))
})
const close = db => new Promise(resolve => db.close(() => resolve()))

// db.js queues its own statements; these have landed once the channels can be read.
async function opened(db) {
  const start = Date.now()
  while (Date.now() - start < 5000) {
    try {
      return await all(db, 'SELECT COUNT(*) AS n FROM channels')
    } catch (e) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  throw new Error('db.js did not open the database in time')
}

// The items table as the version before entries left it: no group_id.
async function writeOldDatabase(dir) {
  const sqlite3 = require('sqlite3').verbose()
  const old = new sqlite3.Database(path.join(dir, 'db.sqlite'))

  await run(old, `CREATE TABLE items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT,
      content TEXT,
      filename TEXT,
      size INTEGER DEFAULT 0,
      channel TEXT,
      uploader TEXT,
      pinned INTEGER DEFAULT 0,
      created_at INTEGER
  )`)
  await run(old, `CREATE TABLE channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE,
      pinned INTEGER DEFAULT 0
  )`)
  // The columns that version had added along the way.
  for (const sql of [
    'ALTER TABLE items ADD COLUMN size INTEGER DEFAULT 0',
    'ALTER TABLE channels ADD COLUMN pinned INTEGER DEFAULT 0',
    `ALTER TABLE items ADD COLUMN file_path TEXT DEFAULT NULL`,
    `ALTER TABLE items ADD COLUMN title TEXT DEFAULT ''`,
    'ALTER TABLE items ADD COLUMN edited_at INTEGER DEFAULT NULL'
  ]) {
    await new Promise(resolve => old.run(sql, () => resolve()))
  }

  // A user's channels — not the four defaults — and what they shared.
  await run(old, `INSERT INTO channels (name, pinned) VALUES ('general', 0), ('设计稿', 1)`)
  await run(old, `INSERT INTO items (type, content, channel, uploader, created_at, file_path, title)
                  VALUES ('text', 'an old note', 'general', 'Alice', 1760000000000, '2025/10/instbyte-20251009-093320-1-an-old-note.md', 'Kept')`)
  await run(old, `INSERT INTO items (type, filename, file_path, size, channel, uploader, pinned, created_at)
                  VALUES ('file', '1760000000001-old.txt', '2025/10/1760000000001-old.txt', 12, '设计稿', 'Bob', 1, 1760000000001)`)

  await close(old)
}

let tmpDir
let db

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'instbyte-db-'))
  process.env.INSTBYTE_DATA = tmpDir
  await writeOldDatabase(tmpDir)

  db = require('../../server/db.js')
  await opened(db)
})

afterAll(async () => {
  if (db) await close(db)
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('a database from an earlier version', () => {
  it('gains the columns of the versions after it as it is opened', async () => {
    const columns = await all(db, 'PRAGMA table_info(items)')

    expect(columns.map(column => column.name)).toEqual([
      'id', 'type', 'content', 'filename', 'size', 'channel', 'uploader', 'pinned', 'created_at',
      'file_path', 'title', 'edited_at', 'group_id', 'deleted_at'
    ])
    expect(columns.find(column => column.name === 'group_id')).toMatchObject({ type: 'TEXT', dflt_value: 'NULL', notnull: 0 })
    // What was there is shared, not in the trash: NULL on every old row.
    expect(columns.find(column => column.name === 'deleted_at')).toMatchObject({ type: 'INTEGER', dflt_value: 'NULL', notnull: 0 })
    expect(await all(db, 'SELECT COUNT(*) AS n FROM items WHERE deleted_at IS NULL')).toEqual([{ n: 2 }])
  })

  it('keeps what was there: the rows, as they were, each an entry of its own', async () => {
    const rows = await all(db, 'SELECT id, type, content, filename, channel, uploader, pinned, file_path, title, group_id FROM items ORDER BY id')

    expect(rows).toEqual([
      { id: 1, type: 'text', content: 'an old note', filename: null, channel: 'general', uploader: 'Alice', pinned: 0, file_path: '2025/10/instbyte-20251009-093320-1-an-old-note.md', title: 'Kept', group_id: null },
      { id: 2, type: 'file', content: null, filename: '1760000000001-old.txt', channel: '设计稿', uploader: 'Bob', pinned: 1, file_path: '2025/10/1760000000001-old.txt', title: '', group_id: null }
    ])
  })

  it('keeps the channels, and does not seed the defaults over a user\'s own', async () => {
    expect(await all(db, 'SELECT name, pinned FROM channels ORDER BY id')).toEqual([
      { name: 'general', pinned: 0 },
      { name: '设计稿', pinned: 1 }
    ])
  })

  it('takes what is sent now beside what was there, and reads both the way the server does', async () => {
    // What /publish writes for a note with two files.
    await run(db, `INSERT INTO items (type, content, channel, uploader, group_id, created_at) VALUES ('text', 'new note', 'general', 'Alice', 'abc123def4567890', 1766000000000)`)
    await run(db, `INSERT INTO items (type, filename, file_path, size, channel, uploader, group_id, created_at) VALUES ('file', '1766000000000-a1b2c3-a.txt', '2026/12/1766000000000-a1b2c3-a.txt', 1, 'general', 'Alice', 'abc123def4567890', 1766000000000)`)
    await run(db, `INSERT INTO items (type, filename, file_path, size, channel, uploader, group_id, created_at) VALUES ('file', '1766000000000-a1b2c3-b.txt', '2026/12/1766000000000-a1b2c3-b.txt', 1, 'general', 'Alice', 'abc123def4567890', 1766000000000)`)

    // The expression the server tells entries apart by.
    const entries = await all(db, `SELECT CASE WHEN group_id IS NULL OR group_id = '' THEN 'i' || id ELSE 'g' || group_id END AS entry,
                                        COUNT(*) AS rows_in_entry
                                 FROM items GROUP BY entry ORDER BY entry`)

    expect(entries).toEqual([
      { entry: 'gabc123def4567890', rows_in_entry: 3 },
      { entry: 'i1', rows_in_entry: 1 },
      { entry: 'i2', rows_in_entry: 1 }
    ])
  })

  it('opens again on the next start without complaint, and with the same columns', async () => {
    const before = await all(db, 'PRAGMA table_info(items)')
    await close(db)

    delete require.cache[require.resolve('../../server/db.js')]
    db = require('../../server/db.js')
    await opened(db)

    expect(await all(db, 'PRAGMA table_info(items)')).toEqual(before)
    expect((await all(db, 'SELECT COUNT(*) AS n FROM items'))[0].n).toBe(5)
  })
})
