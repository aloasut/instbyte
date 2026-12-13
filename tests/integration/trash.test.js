/**
 * tests/integration/trash.test.js
 *
 * The delete icon destroys nothing: an entry goes to the trash first.
 *
 *   DELETE /item/:id             to the trash — in no list from then on, its files kept
 *                                (`?forever=1`: gone at once, as a script may want)
 *   GET    /trash, /trash/count  what is in it, and how much of it
 *   POST   /item/:id/restore     out of the trash, as a whole
 *   DELETE /trash                everything in it, for good
 *
 * While an entry is in the trash it is not there for anything else — a search,
 * the timeline, a pin, a move, an edit, a channel cleared — and it goes for
 * good with its channel. The retention time is how long anything is kept
 * (cleanup.test.js); a start leaves it as it is.
 */

import { describe, it, expect, beforeEach, beforeAll } from 'vitest'
import request from 'supertest'
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { setup, resetDb, getApp, getDb, insertItem } from '../helpers/setup.js'

const require = createRequire(import.meta.url)

// ── wire up the isolated server + DB ─────────────────────────────────────────
setup()

// Loaded after setup() has pointed INSTBYTE_UPLOADS at the temp dir.
let maintenance
beforeAll(() => {
    maintenance = require('../../server/migrate.js')
})

const uploadsDir = () => process.env.INSTBYTE_UPLOADS
const abs = rel => path.join(uploadsDir(), ...rel.split('/'))
const rows = () => new Promise((resolve, reject) => {
    getDb().all('SELECT * FROM items ORDER BY id', (err, list) => err ? reject(err) : resolve(list))
})

// A PNG by its first bytes, which is all the server looks at.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.from('not really a picture')])

const stage = name => request(getApp()).post('/stage').attach('file', name.endsWith('.png') ? PNG : Buffer.from(name), name)

// A note and two files, sent as one entry. Resolves to what the send answered.
async function sendEntry(content = 'see attached', channel = 'general') {
    const first = await stage('notes.txt')
    const second = await stage('shot.png')
    const res = await request(getApp()).post('/publish').send({ channel, uploader: 'Alice', content, files: [first.body.id, second.body.id] })
    expect(res.status).toBe(200)
    return res
}

// A file on disk with its row — written straight, not sent: nothing to
// rate-limit, and nothing to wait for.
async function storeFile(name, content, channel = 'general') {
    const rel = '2026/12/1797000000000-abc123-' + name
    fs.mkdirSync(path.dirname(abs(rel)), { recursive: true })
    fs.writeFileSync(abs(rel), content)
    const id = await insertItem({ type: 'file', filename: name, file_path: rel, size: content.length, channel })
    return { id, rel }
}

const toTrash = id => request(getApp()).delete('/item/' + id)
const trash = () => request(getApp()).get('/trash')
const putBack = id => request(getApp()).post('/item/' + id + '/restore')
const shared = channel => request(getApp()).get('/items/' + channel)

beforeEach(async () => {
    await resetDb()
})

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /item/:id — to the trash
// ─────────────────────────────────────────────────────────────────────────────

describe('DELETE /item/:id — to the trash', () => {
    it('takes an entry out of every list at once, and keeps it on the server', async () => {
        const id = await insertItem({ content: 'deleted, not destroyed', channel: 'general' })

        const res = await toTrash(id)

        expect(res.status).toBe(200)
        expect((await shared('general')).body.items).toEqual([])
        const [row] = await rows()
        expect(row.id).toBe(id)
        expect(row.content).toBe('deleted, not destroyed')
        expect(row.deleted_at).toEqual(expect.any(Number))
    })

    it('keeps its file: it is what putting it back needs', async () => {
        const { id, rel } = await storeFile('keep.txt', 'still here')

        await toTrash(id)

        expect(fs.existsSync(abs(rel))).toBe(true)
        expect((await trash()).body.items.map(row => row.id)).toEqual([id])
    })

    it('takes the whole entry, whoever of it is named — and its note\'s document with it', async () => {
        const { body: { items } } = await sendEntry()
        const note = items[0]
        const files = items.slice(1)
        expect(fs.existsSync(abs(note.file_path))).toBe(true)

        // A file of the entry, not its note.
        expect((await toTrash(files[1].id)).status).toBe(200)

        const after = await rows()
        expect(after.every(row => row.deleted_at === after[0].deleted_at)).toBe(true)
        expect((await shared('general')).body.items).toEqual([])
        // The files stay; the document of the note leaves the folder.
        for (const file of files) expect(fs.existsSync(abs(file.file_path))).toBe(true)
        expect(fs.existsSync(abs(note.file_path))).toBe(false)
    })

    it('is unpinned on its way in: a pin is a promise to keep, and this was deleted on purpose', async () => {
        const id = await insertItem({ content: 'pinned, then deleted', channel: 'general', pinned: 1 })

        await toTrash(id)

        const [row] = await rows()
        expect(row.pinned).toBe(0)
        expect(row.deleted_at).toEqual(expect.any(Number))
    })

    it('is asked for once, however often the delete icon is pressed', async () => {
        const id = await insertItem({ content: 'once', channel: 'general' })
        await toTrash(id)
        const first = (await rows())[0].deleted_at

        expect((await toTrash(id)).status).toBe(200)

        expect((await rows())[0].deleted_at).toBe(first)
        expect((await request(getApp()).get('/trash/count')).body).toEqual({ total: 1 })
    })
})

// ─────────────────────────────────────────────────────────────────────────────
// GET /trash
// ─────────────────────────────────────────────────────────────────────────────

describe('GET /trash', () => {
    it('is empty to begin with', async () => {
        const res = await trash()

        expect(res.status).toBe(200)
        expect(res.body).toEqual({ items: [], hasMore: false, page: 1, total: 0 })
        expect((await request(getApp()).get('/trash/count')).body).toEqual({ total: 0 })
    })

    it('lists what was deleted, newest deleted first, from every channel', async () => {
        await insertItem({ content: 'first to go', channel: 'general', deleted_at: 1000 })
        await insertItem({ content: 'second', channel: 'projects', deleted_at: 2000 })
        await insertItem({ content: 'last to go', channel: 'general', deleted_at: 3000 })
        await insertItem({ content: 'never deleted', channel: 'general' })

        const res = await trash()

        expect(res.body.items.map(row => [row.content, row.channel])).toEqual([
            ['last to go', 'general'],
            ['second', 'projects'],
            ['first to go', 'general']
        ])
        expect(res.body.total).toBe(3)
        expect(res.body.hasMore).toBe(false)
    })

    it('lists an entry as one: the note first, its files after it, counted once', async () => {
        const { body: { items } } = await sendEntry()

        await toTrash(items[0].id)

        const list = await trash()
        expect(list.body.items.map(row => row.id)).toEqual(items.map(row => row.id))
        expect(list.body.total).toBe(1)
        expect((await request(getApp()).get('/trash/count')).body).toEqual({ total: 1 })
    })

    it('pages of ten, as a channel is read', async () => {
        for (let i = 0; i < 12; i++) await insertItem({ content: 'gone ' + i, channel: 'general', deleted_at: i + 1 })

        const first = await trash()
        expect(first.body.items.map(row => row.content)).toEqual(
            Array.from({ length: 10 }, (_, i) => 'gone ' + (11 - i)))
        expect(first.body.hasMore).toBe(true)
        expect(first.body.total).toBe(12)

        const second = await request(getApp()).get('/trash?page=2')
        expect(second.body.items.map(row => row.content)).toEqual(['gone 1', 'gone 0'])
        expect(second.body.hasMore).toBe(false)
    })
})

// ─────────────────────────────────────────────────────────────────────────────
// POST /item/:id/restore
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /item/:id/restore', () => {
    it('brings an entry back as a whole, to the channel it came from', async () => {
        const { body: { items } } = await sendEntry('back again', 'projects')
        const [note, first, second] = items
        await toTrash(second.id)

        expect((await putBack(first.id)).status).toBe(200)

        expect((await rows()).every(row => row.deleted_at === null)).toBe(true)
        expect((await shared('projects')).body.items.map(row => row.id)).toEqual([note.id, first.id, second.id])
        expect((await shared('general')).body.items).toEqual([])
        expect((await trash()).body.total).toBe(0)
    })

    it('writes its note\'s document again, with the files in it', async () => {
        const { body: { items } } = await sendEntry('the notes')
        const note = items[0]
        await toTrash(note.id)
        expect(fs.existsSync(abs(note.file_path))).toBe(false)

        await putBack(note.id)

        expect(fs.existsSync(abs(note.file_path))).toBe(true)
        const document = fs.readFileSync(abs(note.file_path), 'utf8')
        expect(document).toContain('the notes')
        for (const file of items.slice(1)) expect(document).toContain(path.basename(file.file_path))
    })

    it('brings it back unpinned, as it went in', async () => {
        const id = await insertItem({ content: 'was pinned', channel: 'general', pinned: 1 })
        await toTrash(id)

        await putBack(id)

        const [row] = await rows()
        expect(row.deleted_at).toBeNull()
        expect(row.pinned).toBe(0)
    })

    it('is found again — by a search, and on the timeline', async () => {
        const id = await insertItem({ content: 'needleword', channel: 'general' })
        await toTrash(id)

        await putBack(id)

        expect((await request(getApp()).get('/search/needleword')).body.map(row => row.id)).toEqual([id])
        expect((await request(getApp()).get('/timeline/general')).body.total).toBe(1)
    })

    it('answers 404 for what is not in the trash', async () => {
        const live = await insertItem({ content: 'shared', channel: 'general' })

        expect((await putBack(live)).status).toBe(404)
        expect((await putBack(99999)).status).toBe(404)
        expect((await rows())[0].deleted_at).toBeNull()
    })
})

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /trash
// ─────────────────────────────────────────────────────────────────────────────

describe('DELETE /trash', () => {
    it('removes everything in it for good — rows and files — and nothing of what is shared', async () => {
        const gone = await storeFile('gone.txt', 'gone with it')
        await toTrash(gone.id)
        const { body: { items } } = await sendEntry('gone too')
        await toTrash(items[0].id)
        const kept = await storeFile('kept.txt', 'shared, stays', 'projects')
        await insertItem({ content: 'shared note', channel: 'projects' })

        const emptied = await request(getApp()).delete('/trash')

        expect(emptied.status).toBe(200)
        expect(emptied.body.removed).toBe(4)
        expect((await rows()).map(row => row.id)).toEqual([kept.id, kept.id + 1])
        expect(fs.existsSync(abs(gone.rel))).toBe(false)
        for (const file of items.slice(1)) expect(fs.existsSync(abs(file.file_path))).toBe(false)
        expect(fs.existsSync(abs(kept.rel))).toBe(true)
        // What is shared in that channel: the file that was never deleted, and the note.
        expect((await shared('projects')).body.items.map(row => row.id)).toEqual([kept.id + 1, kept.id])
        expect((await trash()).body).toEqual({ items: [], hasMore: false, page: 1, total: 0 })
    })

    it('on an empty trash takes nothing, and says so', async () => {
        await insertItem({ content: 'shared', channel: 'general' })

        const res = await request(getApp()).delete('/trash')

        expect(res.status).toBe(200)
        expect(res.body.removed).toBe(0)
        expect(await rows()).toHaveLength(1)
    })
})

// ─────────────────────────────────────────────────────────────────────────────
// While an entry is in the trash
// ─────────────────────────────────────────────────────────────────────────────

describe('while an entry is in the trash', () => {
    it('is not found by a search — in its channel, nor across all of them', async () => {
        const id = await insertItem({ content: 'a needleword of its own', channel: 'general' })
        const other = await insertItem({ content: 'a fresh needleword', channel: 'projects' })
        await toTrash(id)

        const inChannel = await request(getApp()).get('/search/general/needleword')
        expect(inChannel.body.map(row => row.id)).toEqual([])
        const everywhere = await request(getApp()).get('/search/needleword')
        expect(everywhere.body.map(row => row.id)).toEqual([other])
    })

    it('is not on the timeline of its channel', async () => {
        await insertItem({ content: 'was on a day', channel: 'general', deleted_at: 1000 })

        expect((await request(getApp()).get('/timeline/general')).body).toEqual({ days: [], total: 0 })
    })

    it('is not there to pin', async () => {
        const id = await insertItem({ content: 'no pin', channel: 'general' })
        await toTrash(id)

        expect((await request(getApp()).post('/pin/' + id)).status).toBe(200)

        expect((await rows())[0].pinned).toBe(0)
    })

    it('is not there to move', async () => {
        const id = await insertItem({ content: 'stays where it was', channel: 'general' })
        await toTrash(id)

        await request(getApp()).patch('/item/' + id + '/move').send({ channel: 'projects' })

        expect((await rows())[0].channel).toBe('general')
    })

    it('is not there to title, nor to edit', async () => {
        const id = await insertItem({ content: 'as it was', channel: 'general' })
        await toTrash(id)

        const titled = await request(getApp()).patch('/item/' + id + '/title').send({ title: 'A title' })
        const edited = await request(getApp()).patch('/item/' + id + '/content').send({ content: 'changed' })

        expect(titled.status).toBe(404)
        expect(edited.status).toBe(404)
        const [row] = await rows()
        expect(row.title).toBe('')
        expect(row.content).toBe('as it was')
    })

    it('stays in the trash when its channel is cleared', async () => {
        const trashed = await insertItem({ content: 'deleted before the clear', channel: 'general' })
        await toTrash(trashed)
        await insertItem({ content: 'cleared', channel: 'general' })

        const cleared = await request(getApp()).post('/channels/general/clear')

        expect(cleared.body.cleared).toBe(1)
        const left = await rows()
        expect(left.map(row => row.id)).toEqual([trashed])
        expect(left[0].deleted_at).toEqual(expect.any(Number))
        expect((await request(getApp()).get('/trash/count')).body).toEqual({ total: 1 })
    })

    it('goes for good with its channel', async () => {
        const { id, rel } = await storeFile('in-doomed.txt', 'x', 'projects')
        await toTrash(id)

        expect((await request(getApp()).delete('/channels/projects')).status).toBe(200)

        expect(await rows()).toEqual([])
        expect(fs.existsSync(abs(rel))).toBe(false)
        expect((await trash()).body.total).toBe(0)
    })
})

// ─────────────────────────────────────────────────────────────────────────────
// ?forever=1 — gone at once
// ─────────────────────────────────────────────────────────────────────────────

describe('?forever=1', () => {
    it('removes an entry that is in the trash, files and all', async () => {
        const { body: { items } } = await sendEntry('no more')
        await toTrash(items[0].id)

        expect((await request(getApp()).delete('/item/' + items[1].id + '?forever=1')).status).toBe(200)

        expect(await rows()).toEqual([])
        for (const file of items.slice(1)) expect(fs.existsSync(abs(file.file_path))).toBe(false)
        expect((await trash()).body.total).toBe(0)
    })
})

// ─────────────────────────────────────────────────────────────────────────────
// A start
// ─────────────────────────────────────────────────────────────────────────────

describe('a start', () => {
    it('keeps the files of what is in the trash, and does not write its document again', async () => {
        const { body: { items } } = await sendEntry('waiting in the trash')
        const note = items[0]
        await toTrash(note.id)

        const summary = await maintenance.runStartupMaintenance(getDb())

        expect(summary).toEqual({ legacy: { found: 0, moved: 0 }, mirrors: { scanned: 0, written: 0 }, orphans: 0 })
        expect(fs.existsSync(abs(note.file_path))).toBe(false)
        for (const file of items.slice(1)) expect(fs.existsSync(abs(file.file_path))).toBe(true)
    })
})
