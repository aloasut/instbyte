/**
 * tests/integration/cleanup.test.js
 *
 * Tests the retention job in server/cleanup.js — specifically that expiring an
 * item purges its entry from the shared in-memory seenBy map, not just the DB.
 *
 * This suite does NOT use helpers/setup.js: that helper stubs out cleanup.js so
 * its interval never fires. Here we need the real module, so we wire up our own
 * isolated temp DB and load db.js / seen.js / cleanup.js directly.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import os from 'os'
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)

let db, seenBy, cleanup, purgeExpired, tmpDir

function dbRun(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) { err ? reject(err) : resolve(this) })
  })
}
function dbGet(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row))
  })
}

async function waitForDbReady(maxWaitMs = 5000) {
  const start = Date.now()
  while (Date.now() - start < maxWaitMs) {
    try {
      const row = await dbGet('SELECT COUNT(*) as count FROM channels')
      if (row && row.count >= 4) return
    } catch (e) { /* table not ready yet */ }
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error('DB did not become ready in time')
}

const HOUR = 60 * 60 * 1000

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'instbyte-cleanup-'))
  fs.mkdirSync(path.join(tmpDir, 'uploads'))
  process.env.INSTBYTE_DATA = tmpDir
  process.env.INSTBYTE_UPLOADS = path.join(tmpDir, 'uploads')

  // Load fresh with our env — never reuse a cached instance from another suite.
  delete require.cache[require.resolve('../../server/db.js')]
  delete require.cache[require.resolve('../../server/seen.js')]
  delete require.cache[require.resolve('../../server/cleanup.js')]

  db = require('../../server/db.js')
  seenBy = require('../../server/seen.js')
  cleanup = require('../../server/cleanup.js')
  purgeExpired = cleanup.purgeExpired

  await waitForDbReady()
})

afterAll(async () => {
  if (db) await new Promise(resolve => db.close(() => resolve()))
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true })
})

beforeEach(async () => {
  await dbRun('DELETE FROM items')
  seenBy.clear()
})

describe('cleanup — seenBy purge on expiry', () => {
  it('removes seenBy entries for items that expire', async () => {
    // Item created far in the past → older than any retention window.
    const { lastID: id } = await dbRun(
      `INSERT INTO items (type, content, channel, pinned, created_at)
       VALUES ('text', 'old', 'general', 0, ?)`,
      [1000]
    )
    seenBy.set(id, new Set(['alice']))
    expect(seenBy.has(id)).toBe(true)

    await purgeExpired()

    // gone from the DB...
    const row = await dbGet('SELECT * FROM items WHERE id=?', [id])
    expect(row).toBeUndefined()
    // ...and gone from the in-memory map (the leak this fix closes)
    expect(seenBy.has(id)).toBe(false)
  })

  it('keeps seenBy entries for items that are still fresh', async () => {
    const { lastID: id } = await dbRun(
      `INSERT INTO items (type, content, channel, pinned, created_at)
       VALUES ('text', 'fresh', 'general', 0, ?)`,
      [Date.now()]
    )
    seenBy.set(id, new Set(['bob']))

    await purgeExpired()

    expect(seenBy.has(id)).toBe(true)
  })

  it('does not purge seenBy for pinned expired items', async () => {
    const { lastID: id } = await dbRun(
      `INSERT INTO items (type, content, channel, pinned, created_at)
       VALUES ('text', 'pinned old', 'general', 1, ?)`,
      [1000]
    )
    seenBy.set(id, new Set(['carol']))

    await purgeExpired()

    // pinned items survive retention, so their seen tracking stays too
    expect(seenBy.has(id)).toBe(true)
  })

  it('deletes the stored file of an expired item and keeps the file of a pinned one', async () => {
    const uploads = process.env.INSTBYTE_UPLOADS
    const expired = '2020/01/instbyte-20200101-000000-7-expired.md'
    const pinned = '2020/01/instbyte-20200101-000000-8-pinned.md'
    for (const rel of [expired, pinned]) {
      fs.mkdirSync(path.dirname(path.join(uploads, rel)), { recursive: true })
      fs.writeFileSync(path.join(uploads, rel), 'mirror')
    }

    await dbRun(
      `INSERT INTO items (type, content, channel, pinned, created_at, file_path)
       VALUES ('text', 'expired', 'general', 0, ?, ?)`,
      [1000, expired]
    )
    await dbRun(
      `INSERT INTO items (type, content, channel, pinned, created_at, file_path)
       VALUES ('text', 'pinned', 'general', 1, ?, ?)`,
      [1000, pinned]
    )

    await purgeExpired()

    expect(fs.existsSync(path.join(uploads, expired))).toBe(false)
    expect(fs.existsSync(path.join(uploads, pinned))).toBe(true)
  })
})

describe('cleanup — an entry goes as a whole, and so does what was never sent', () => {
  it('takes the files of an expired entry, and a staged file that grew too old', async () => {
    const uploads = process.env.INSTBYTE_UPLOADS
    const group = 'abc123def4567890'
    const mirror = '2020/01/instbyte-20200101-000000-9-note.md'
    const first = '2020/01/1577836800000-a1b2c3-one.bin'
    const second = '2020/01/1577836800001-d4e5f6-two.bin'
    for (const rel of [mirror, first, second]) {
      fs.mkdirSync(path.dirname(path.join(uploads, rel)), { recursive: true })
      fs.writeFileSync(path.join(uploads, rel), 'x')
    }
    for (const [type, filename, file_path] of [
      ['text', null, mirror],
      ['file', path.basename(first), first],
      ['file', path.basename(second), second]
    ]) {
      await dbRun(
        `INSERT INTO items (type, content, filename, file_path, channel, pinned, created_at, group_id)
         VALUES (?, 'old', ?, ?, 'general', 0, 1000, ?)`,
        [type, filename, file_path, group]
      )
    }

    // One pasted long ago and never sent, one pasted just now.
    const stageDir = path.join(tmpDir, '.tmp')
    fs.mkdirSync(stageDir, { recursive: true })
    const stale = path.join(stageDir, '0123456789abcdef0123-stale.txt')
    const fresh = path.join(stageDir, 'fedcba9876543210fedc-fresh.txt')
    fs.writeFileSync(stale, 'x')
    fs.writeFileSync(fresh, 'x')
    const longAgo = new Date(Date.now() - 48 * 3600 * 1000)
    fs.utimesSync(stale, longAgo, longAgo)

    await purgeExpired()

    expect(await dbGet('SELECT COUNT(*) AS n FROM items WHERE group_id=?', [group])).toEqual({ n: 0 })
    for (const rel of [mirror, first, second]) {
      expect(fs.existsSync(path.join(uploads, rel))).toBe(false)
    }
    expect(fs.existsSync(stale)).toBe(false)
    expect(fs.existsSync(fresh)).toBe(true)
  })
})
describe('cleanup — the trash is kept no longer than anything else', () => {
  // Read when a test runs: beforeAll is what points them at the temp folder.
  const uploads = () => process.env.INSTBYTE_UPLOADS
  const file = '2020/01/1577836800000-a1b2c3-old.txt'
  const told = []

  beforeAll(() => {
    // What the server does: a pass that took something out of the trash says so.
    cleanup.onTrashChanged(() => told.push('trash'))
  })

  beforeEach(() => {
    fs.rmSync(path.join(uploads(), '2020'), { recursive: true, force: true })
    told.length = 0
  })

  // A deleted entry — a note and its file — created and deleted at the given times.
  async function deletedEntry(createdAt, deletedAt) {
    fs.mkdirSync(path.dirname(path.join(uploads(), file)), { recursive: true })
    fs.writeFileSync(path.join(uploads(), file), 'old')
    await dbRun(
      `INSERT INTO items (type, content, channel, pinned, created_at, deleted_at)
       VALUES ('text', 'deleted', 'general', 0, ?, ?)`,
      [createdAt, deletedAt]
    )
    await dbRun(
      `INSERT INTO items (type, filename, file_path, channel, pinned, created_at, deleted_at)
       VALUES ('file', 'old.txt', ?, 'general', 0, ?, ?)`,
      [file, createdAt, deletedAt]
    )
  }

  it('takes a deleted entry that grew too old, its file with it, and says so', async () => {
    await deletedEntry(1000, Date.now() - 1000)

    await purgeExpired()

    expect(await dbGet('SELECT COUNT(*) AS n FROM items')).toEqual({ n: 0 })
    expect(fs.existsSync(path.join(uploads(), file))).toBe(false)
    expect(told).toEqual(['trash'])
  })

  it('keeps a deleted entry that is still within the retention time, and says nothing', async () => {
    const now = Date.now()
    await deletedEntry(now, now)

    await purgeExpired()

    expect(await dbGet('SELECT COUNT(*) AS n FROM items')).toEqual({ n: 2 })
    expect(fs.existsSync(path.join(uploads(), file))).toBe(true)
    expect(told).toEqual([])
  })

  it('says nothing for what expired that was never in the trash', async () => {
    await dbRun(
      `INSERT INTO items (type, content, channel, pinned, created_at)
       VALUES ('text', 'expired and shared to the end', 'general', 0, 1000)`
    )

    await purgeExpired()

    expect(await dbGet('SELECT COUNT(*) AS n FROM items')).toEqual({ n: 0 })
    expect(told).toEqual([])
  })
})
