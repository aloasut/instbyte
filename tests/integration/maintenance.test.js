/**
 * tests/integration/maintenance.test.js
 *
 * Startup maintenance in server/migrate.js — the three steps that bring an
 * existing data folder up to date once the server is already listening:
 *
 *   migrateLegacyFiles     flat uploads → uploads/YYYY/MM, file_path recorded
 *   reconcileTextMirrors   every text item gets a current .md mirror
 *   scanOrphans            Instbyte's own files without a row are removed
 *
 * The rule that matters most: the uploads folder belongs to the user. Only
 * files carrying an Instbyte name are ever deleted.
 */

import { describe, it, expect, beforeEach, beforeAll } from 'vitest'
import request from 'supertest'
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { setup, resetDb, getApp, getDb, insertItem, listUploadTree } from '../helpers/setup.js'

const require = createRequire(import.meta.url)

// ── wire up the isolated server + DB ─────────────────────────────────────────
setup()

// Loaded after setup() has pointed INSTBYTE_UPLOADS at the temp dir — storage.js
// reads that variable once, when it is first required.
let maintenance
beforeAll(() => {
    maintenance = require('../../server/migrate.js')
})

const uploadsDir = () => process.env.INSTBYTE_UPLOADS
const abs = rel => path.join(uploadsDir(), ...rel.split('/'))

function write(rel, content) {
    fs.mkdirSync(path.dirname(abs(rel)), { recursive: true })
    fs.writeFileSync(abs(rel), content)
    return abs(rel)
}

function currentRow(id) {
    return new Promise((resolve, reject) => {
        getDb().get('SELECT * FROM items WHERE id=?', [id], (err, row) => err ? reject(err) : resolve(row))
    })
}

beforeEach(async () => {
    await resetDb()
})

// ─────────────────────────────────────────────────────────────────────────────
// Step 1 — legacy uploads
// ─────────────────────────────────────────────────────────────────────────────

describe('migrateLegacyFiles', () => {
    it('moves a flat file into the YYYY/MM folder of its creation time', async () => {
        const legacy = '1700000000000-old-report.pdf'
        write(legacy, 'legacy bytes')
        const id = await insertItem({ type: 'file', filename: legacy, created_at: 1700000000000 })

        const summary = await maintenance.migrateLegacyFiles(getDb())

        expect(summary).toEqual({ found: 1, moved: 1 })
        expect(fs.existsSync(abs(legacy))).toBe(false)                        // gone from the root…
        expect(fs.readFileSync(abs('2023/11/' + legacy), 'utf8')).toBe('legacy bytes') // …intact in its month
        expect((await currentRow(id)).file_path).toBe('2023/11/' + legacy)
    })

    it('finishes a move that was interrupted before the row was updated', async () => {
        const legacy = '1700000000000-half-done.pdf'
        write('2023/11/' + legacy, 'already moved')                           // file moved, row not updated
        const id = await insertItem({ type: 'file', filename: legacy, created_at: 1700000000000 })

        const summary = await maintenance.migrateLegacyFiles(getDb())

        expect(summary).toEqual({ found: 1, moved: 0 })
        expect(fs.readFileSync(abs('2023/11/' + legacy), 'utf8')).toBe('already moved')
        expect((await currentRow(id)).file_path).toBe('2023/11/' + legacy)
    })

    it('still records the path of a file that is already gone', async () => {
        const id = await insertItem({ type: 'file', filename: '1700000000000-vanished.pdf', created_at: 1700000000000 })

        await maintenance.migrateLegacyFiles(getDb())

        // broken before the migration; recorded so it is not retried every start
        expect((await currentRow(id)).file_path).toBe('2023/11/1700000000000-vanished.pdf')
    })

    it('leaves items alone that already have a file_path', async () => {
        const upload = await request(getApp())
            .post('/upload')
            .field('channel', 'general')
            .field('uploader', 'Alice')
            .attach('file', Buffer.from('current'), 'current.txt')
        const before = fs.statSync(abs(upload.body.file_path)).mtimeMs

        const summary = await maintenance.migrateLegacyFiles(getDb())

        expect(summary).toEqual({ found: 0, moved: 0 })
        expect(fs.statSync(abs(upload.body.file_path)).mtimeMs).toBe(before)
    })

    it('has nothing left to do on a second run', async () => {
        write('1700000000000-once.txt', 'x')
        await insertItem({ type: 'file', filename: '1700000000000-once.txt', created_at: 1700000000000 })

        await maintenance.migrateLegacyFiles(getDb())
        const again = await maintenance.migrateLegacyFiles(getDb())

        expect(again).toEqual({ found: 0, moved: 0 })
        expect(listUploadTree()).toEqual(['2023/11/1700000000000-once.txt'])
    })
})

// ─────────────────────────────────────────────────────────────────────────────
// Step 2 — text mirrors
// ─────────────────────────────────────────────────────────────────────────────

describe('reconcileTextMirrors', () => {
    it('writes a mirror for every text item that never had one', async () => {
        const a = await insertItem({ content: 'older note', channel: 'general', uploader: 'Bob' })
        const b = await insertItem({ content: 'newer note', channel: 'projects', title: 'Titled' })

        const summary = await maintenance.reconcileTextMirrors(getDb())

        expect(summary).toEqual({ scanned: 2, written: 2 })
        const rowA = await currentRow(a)
        const rowB = await currentRow(b)
        expect(rowA.file_path).toMatch(/^\d{4}\/\d{2}\/instbyte-[^/]+-\d+-older-note\.md$/)
        expect(rowB.file_path).toMatch(/-Titled\.md$/)
        expect(fs.readFileSync(abs(rowA.file_path), 'utf8')).toContain('older note')
    })

    it('rewrites a mirror that no longer matches its row', async () => {
        const res = await request(getApp())
            .post('/text')
            .send({ content: 'the truth', channel: 'general', uploader: 'Alice' })
        fs.appendFileSync(abs(res.body.file_path), '\nedited by hand on disk')

        const summary = await maintenance.reconcileTextMirrors(getDb())

        expect(summary).toEqual({ scanned: 1, written: 1 })
        expect(fs.readFileSync(abs(res.body.file_path), 'utf8')).toMatch(/\n\nthe truth$/)
    })

    it('restores a mirror that was deleted from disk', async () => {
        const res = await request(getApp())
            .post('/text')
            .send({ content: 'bring me back', channel: 'general', uploader: 'Alice' })
        fs.unlinkSync(abs(res.body.file_path))

        await maintenance.reconcileTextMirrors(getDb())

        expect(fs.readFileSync(abs(res.body.file_path), 'utf8')).toContain('bring me back')
    })

    it('does not rewrite a mirror that is already current', async () => {
        const res = await request(getApp())
            .post('/text')
            .send({ content: 'fresh', channel: 'general', uploader: 'Alice' })
        const before = fs.statSync(abs(res.body.file_path)).mtimeMs

        const summary = await maintenance.reconcileTextMirrors(getDb())

        expect(summary).toEqual({ scanned: 1, written: 0 })
        expect(fs.statSync(abs(res.body.file_path)).mtimeMs).toBe(before)
    })

    it('never writes outside the uploads folder', async () => {
        const id = await insertItem({ content: 'escaped', channel: 'general', file_path: '../escaped.md' })

        const summary = await maintenance.reconcileTextMirrors(getDb())

        expect(summary).toEqual({ scanned: 1, written: 0 })
        expect(fs.existsSync(path.join(uploadsDir(), '..', 'escaped.md'))).toBe(false)
        expect((await currentRow(id)).file_path).toBe('../escaped.md') // left for the operator to see
    })
})

// ─────────────────────────────────────────────────────────────────────────────
// Step 3 — orphan scan
// ─────────────────────────────────────────────────────────────────────────────

describe('scanOrphans', () => {
    it('removes uploads Instbyte wrote that no longer have a row', () => {
        write('1700000000000-ghost.txt', 'ghost')
        write('2026/12/1765432101234-abc123-ghost.txt', 'ghost')

        return maintenance.scanOrphans(getDb()).then(removed => {
            expect(removed).toBe(2)
            expect(listUploadTree()).toEqual([])
        })
    })

    it('removes orphaned text mirrors and leftovers of interrupted writes', () => {
        write('2026/12/instbyte-20261211-101500-99-orphan.md', 'orphan')
        write('2026/12/instbyte-20261211-101500-98-x.md.4242.tmp', 'half written')

        return maintenance.scanOrphans(getDb()).then(removed => {
            expect(removed).toBe(2)
            expect(listUploadTree()).toEqual([])
        })
    })

    it('never removes files the user put in the uploads folder', () => {
        write('my-notes.txt', 'mine')
        write('2026/12/我的照片.png', 'mine too')
        write('README.md', 'mine as well')

        return maintenance.scanOrphans(getDb()).then(removed => {
            expect(removed).toBe(0)
            expect(listUploadTree()).toEqual(['2026/12/我的照片.png', 'README.md', 'my-notes.txt'])
        })
    })

    it('keeps every file that still belongs to an item', async () => {
        const upload = await request(getApp())
            .post('/upload')
            .field('channel', 'general')
            .field('uploader', 'Alice')
            .attach('file', Buffer.from('kept'), 'kept.txt')
        const text = await request(getApp())
            .post('/text')
            .send({ content: 'kept text', channel: 'general', uploader: 'Alice' })

        const removed = await maintenance.scanOrphans(getDb())

        expect(removed).toBe(0)
        expect(listUploadTree().sort()).toEqual([upload.body.file_path, text.body.file_path].sort())
    })

    it('recognises a legacy file that belongs to a row the migration has not reached yet', async () => {
        write('1700000000000-still-here.txt', 'kept')
        await insertItem({ type: 'file', filename: '1700000000000-still-here.txt', created_at: 1700000000000 })

        const removed = await maintenance.scanOrphans(getDb())

        expect(removed).toBe(0)
        expect(fs.existsSync(abs('1700000000000-still-here.txt'))).toBe(true)
    })

    it('does not follow symlinks out of the uploads folder', () => {
        const outsideDir = fs.mkdtempSync(path.join(path.dirname(uploadsDir()), 'outside-'))
        const target = path.join(outsideDir, '1700000000000-target.txt')
        fs.writeFileSync(target, 'do not touch')
        fs.symlinkSync(target, abs('1700000000000-link.txt'))
        fs.symlinkSync(outsideDir, abs('2026'))

        return maintenance.scanOrphans(getDb()).then(removed => {
            expect(removed).toBe(0)
            expect(fs.readFileSync(target, 'utf8')).toBe('do not touch')
            fs.rmSync(outsideDir, { recursive: true, force: true })
        })
    })

    it('prunes the month folders it empties', () => {
        write('2026/12/instbyte-20261211-101500-99-orphan.md', 'orphan')

        return maintenance.scanOrphans(getDb()).then(() => {
            expect(fs.readdirSync(uploadsDir())).toEqual([])
        })
    })
})

// ─────────────────────────────────────────────────────────────────────────────
// All three steps
// ─────────────────────────────────────────────────────────────────────────────

describe('runStartupMaintenance', () => {
    it('brings a data folder from before monthly folders fully up to date', async () => {
        // a data folder as an older Instbyte left it: flat uploads, no mirrors
        write('1700000000000-old.pdf', 'legacy')
        write('1700000000000-lost.pdf', 'no row anymore')
        write('holiday.jpg', 'the user put this here')
        const file = await insertItem({ type: 'file', filename: '1700000000000-old.pdf', created_at: 1700000000000 })
        const text = await insertItem({ type: 'text', content: 'from the old days', channel: 'general' })

        const summary = await maintenance.runStartupMaintenance(getDb())

        expect(summary).toEqual({
            legacy: { found: 1, moved: 1 },
            mirrors: { scanned: 1, written: 1 },
            orphans: 1
        })

        const tree = listUploadTree()
        expect(tree).toContain('2023/11/1700000000000-old.pdf')
        expect(tree).toContain((await currentRow(text)).file_path)
        expect(tree).toContain('holiday.jpg')
        expect(tree).toHaveLength(3)
        expect((await currentRow(file)).file_path).toBe('2023/11/1700000000000-old.pdf')
    })

    it('is safe to run again straight after', async () => {
        await insertItem({ content: 'note', channel: 'general' })
        await maintenance.runStartupMaintenance(getDb())

        const summary = await maintenance.runStartupMaintenance(getDb())

        expect(summary).toEqual({
            legacy: { found: 0, moved: 0 },
            mirrors: { scanned: 1, written: 0 },
            orphans: 0
        })
    })
})