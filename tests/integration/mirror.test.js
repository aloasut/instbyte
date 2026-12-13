/**
 * tests/integration/mirror.test.js
 *
 * The uploads directory mirrors what the database holds. Every write that the
 * web UI can make has to show up on disk in the same request:
 *
 *   uploads   land in uploads/YYYY/MM/ and report their file_path
 *   text      gets a .md mirror with a metadata header when it is created
 *   edit      content, title, channel, pin → header or body rewritten
 *   delete    item, clear channel, delete channel → file removed
 */

import { describe, it, expect, beforeEach } from 'vitest'
import request from 'supertest'
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { setup, resetDb, getApp, getDb, insertItem, listUploadTree } from '../helpers/setup.js'

const require = createRequire(import.meta.url)

// ── wire up the isolated server + DB ─────────────────────────────────────────
setup()

const uploadsDir = () => process.env.INSTBYTE_UPLOADS
const abs = rel => path.join(uploadsDir(), ...rel.split('/'))

beforeEach(async () => {
    await resetDb()
})

// Reader for the mirror format: "key: <json>" header lines between two ---
// rules, then the content exactly as stored.
function readMirror(rel) {
    const raw = fs.readFileSync(abs(rel), 'utf8')
    const match = raw.match(/^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/)
    if (!match) throw new Error('not a text mirror document')
    const header = {}
    for (const line of match[1].split('\n')) {
        const i = line.indexOf(': ')
        header[line.slice(0, i)] = JSON.parse(line.slice(i + 2))
    }
    return { header, body: match[2], raw }
}

function postText(content, extra = {}) {
    return request(getApp())
        .post('/text')
        .send({ content, channel: 'general', uploader: 'Alice', ...extra })
}

function currentRow(id) {
    return new Promise((resolve, reject) => {
        getDb().get('SELECT * FROM items WHERE id=?', [id], (err, row) => err ? reject(err) : resolve(row))
    })
}

// ─────────────────────────────────────────────────────────────────────────────
// Uploads — monthly folders
// ─────────────────────────────────────────────────────────────────────────────

describe('file storage layout', () => {
    it('keeps a non-ASCII file name intact', async () => {
        // Browsers send the multipart filename as raw UTF-8; multer's default
        // charset would store "文档.txt" as mojibake.
        const res = await request(getApp())
            .post('/upload')
            .field('channel', 'general')
            .field('uploader', 'Alice')
            .attach('file', Buffer.from('doc'), '项目 文档 #1.txt')

        expect(res.body.filename).toMatch(/^\d{13}-[0-9a-f]{6}-项目 文档 #1\.txt$/)
        expect(fs.existsSync(abs(res.body.file_path))).toBe(true)
    })

    it('stores an upload in the YYYY/MM folder of the moment it arrives', async () => {
        const now = new Date()
        const expectedBucket = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}`

        const res = await request(getApp())
            .post('/upload')
            .field('channel', 'general')
            .field('uploader', 'Alice')
            .attach('file', Buffer.from('monthly'), 'monthly.txt')

        expect(res.body.file_path).toMatch(new RegExp(`^${expectedBucket}/\\d{13}-[0-9a-f]{6}-monthly\\.txt$`))
        expect(fs.readFileSync(abs(res.body.file_path), 'utf8')).toBe('monthly')
    })

    it('reports the same file_path when the item is listed and searched', async () => {
        const upload = await request(getApp())
            .post('/upload')
            .field('channel', 'general')
            .field('uploader', 'Alice')
            .attach('file', Buffer.from('x'), 'findme.txt')

        const listed = await request(getApp()).get('/items/general')
        expect(listed.body.items.find(i => i.id === upload.body.id).file_path).toBe(upload.body.file_path)

        const searched = await request(getApp()).get('/search/findme')
        expect(searched.body[0].file_path).toBe(upload.body.file_path)
    })

    it('serves the file from its nested path', async () => {
        const upload = await request(getApp())
            .post('/upload')
            .field('channel', 'general')
            .field('uploader', 'Alice')
            .attach('file', Buffer.from('served'), 'served #1.txt')

        // the client encodes each path segment on its own
        const url = '/uploads/' + upload.body.file_path.split('/').map(encodeURIComponent).join('/')

        const res = await request(getApp()).get(url)
        expect(res.status).toBe(200)
        expect(res.text).toBe('served')
    })

    it('leaves no month folder behind when an upload is rejected', async () => {
        await request(getApp())
            .post('/upload')
            .field('channel', 'general')
            .field('uploader', 'Alice')
            .attach('file', Buffer.from('not a png'), 'fake.png')

        expect(listUploadTree()).toEqual([])
        expect(fs.readdirSync(uploadsDir())).toEqual([])
    })
})

// ─────────────────────────────────────────────────────────────────────────────
// Text mirrors — create
// ─────────────────────────────────────────────────────────────────────────────

describe('text mirrors on create', () => {
    it('writes a .md mirror into the YYYY/MM folder of the item', async () => {
        const res = await postText('hello mirror')

        expect(res.status).toBe(200)
        expect(res.body.file_path).toMatch(/^\d{4}\/\d{2}\/instbyte-\d{8}-\d{6}-\d+-hello-mirror\.md$/)

        const { header, body } = readMirror(res.body.file_path)
        expect(body).toBe('hello mirror')
        expect(header).toMatchObject({
            id: res.body.id,
            type: 'text',
            channel: 'general',
            uploader: 'Alice',
            title: '',
            pinned: false,
            edited_at: null
        })
        expect(new Date(header.created_at).getTime()).toBe(res.body.created_at)
    })

    it('does not lose content that looks like a header itself', async () => {
        const content = '---\nfake: header\n---\n\nbody'

        const res = await postText(content)

        expect(readMirror(res.body.file_path).body).toBe(content)
    })

    it('stores the text body for a terminal push as well', async () => {
        const res = await request(getApp())
            .post('/push')
            .set('Content-Type', 'text/plain')
            .set('X-Channel', 'projects')
            .set('X-Uploader', 'cli')
            .send('piped output')

        expect(res.status).toBe(200)
        const { header, body } = readMirror(res.body.file_path)
        expect(body).toBe('piped output')
        expect(header.channel).toBe('projects')
        expect(header.uploader).toBe('cli')
    })

    it('gives items created in different months their own folders', async () => {
        const jan = await insertItem({ content: 'january note', created_at: new Date(2026, 0, 15).getTime() })
        const aug = await insertItem({ content: 'august note', created_at: new Date(2026, 7, 15).getTime() })

        // pinning is any write that syncs the row — enough to materialise the mirror
        await request(getApp()).post(`/pin/${jan}`)
        await request(getApp()).post(`/pin/${aug}`)

        expect((await currentRow(jan)).file_path).toMatch(/^2026\/01\//)
        expect((await currentRow(aug)).file_path).toMatch(/^2026\/08\//)
    })
})

// ─────────────────────────────────────────────────────────────────────────────
// Text mirrors — update
// ─────────────────────────────────────────────────────────────────────────────

describe('text mirrors on update', () => {
    it('rewrites the body and records edited_at when the content is edited', async () => {
        const { body } = await postText('before')
        const rel = body.file_path

        const res = await request(getApp())
            .patch(`/item/${body.id}/content`)
            .send({ content: 'after' })

        expect(res.status).toBe(200)
        const mirror = readMirror(rel)
        expect(mirror.body).toBe('after')
        expect(mirror.header.edited_at).not.toBeNull()
        // the file keeps its name
        expect((await currentRow(body.id)).file_path).toBe(rel)
    })

    it('puts the title in the header but leaves the file name alone', async () => {
        const { body } = await postText('first line of content')

        await request(getApp())
            .patch(`/item/${body.id}/title`)
            .send({ title: 'A new title' })

        const mirror = readMirror(body.file_path)
        expect(mirror.header.title).toBe('A new title')
        expect(body.file_path).toMatch(/-first-line-of-content\.md$/)
        expect(listUploadTree()).toEqual([body.file_path])
    })

    it('updates the header when the item is moved to another channel', async () => {
        const { body } = await postText('to be moved')

        await request(getApp())
            .patch(`/item/${body.id}/move`)
            .send({ channel: 'projects' })

        expect(readMirror(body.file_path).header.channel).toBe('projects')
    })

    it('updates the header when the item is pinned and again when unpinned', async () => {
        const { body } = await postText('pin me')

        await request(getApp()).post(`/pin/${body.id}`)
        expect(readMirror(body.file_path).header.pinned).toBe(true)

        await request(getApp()).post(`/pin/${body.id}`)
        expect(readMirror(body.file_path).header.pinned).toBe(false)
    })

    it('updates every text mirror of a channel when it is renamed', async () => {
        const a = await postText('one', { channel: 'projects' })
        const b = await postText('two', { channel: 'projects' })
        const other = await postText('not mine', { channel: 'general' })

        const res = await request(getApp())
            .patch('/channels/projects')
            .send({ name: 'renamed' })

        expect(res.status).toBe(200)
        expect(readMirror(a.body.file_path).header.channel).toBe('renamed')
        expect(readMirror(b.body.file_path).header.channel).toBe('renamed')
        expect(readMirror(other.body.file_path).header.channel).toBe('general')
    })

    it('gives a text item that predates mirrors a file the first time it is written', async () => {
        const id = await insertItem({ content: 'legacy text', channel: 'general' })
        expect(listUploadTree()).toEqual([])

        await request(getApp()).post(`/pin/${id}`)

        const row = await currentRow(id)
        expect(row.file_path).toMatch(/^\d{4}\/\d{2}\/instbyte-[^/]+-\d+-legacy-text\.md$/)
        expect(readMirror(row.file_path).header.id).toBe(id)
    })

    it('does not rewrite a mirror that already matches the row', async () => {
        const { body } = await postText('unchanged')
        const before = fs.statSync(abs(body.file_path)).mtimeMs

        const storage = require('../../server/storage.js')
        const result = await storage.syncTextMirrorRow(getDb(), body.id)

        expect(result).toBe(body.file_path)
        expect(fs.statSync(abs(body.file_path)).mtimeMs).toBe(before)
    })
})

// ─────────────────────────────────────────────────────────────────────────────
// Text mirrors — delete
// ─────────────────────────────────────────────────────────────────────────────

describe('text mirrors on delete', () => {
    it('removes the mirror with the item', async () => {
        const { body } = await postText('short lived')
        expect(fs.existsSync(abs(body.file_path))).toBe(true)

        await request(getApp()).delete(`/item/${body.id}?forever=1`)

        expect(fs.existsSync(abs(body.file_path))).toBe(false)
        expect(listUploadTree()).toEqual([])
    })

    it('removes the month folder once its last file is gone', async () => {
        const a = await postText('first')
        const b = await postText('second')

        await request(getApp()).delete(`/item/${a.body.id}?forever=1`)
        expect(fs.existsSync(abs(b.body.file_path))).toBe(true)

        await request(getApp()).delete(`/item/${b.body.id}?forever=1`)
        expect(fs.readdirSync(uploadsDir())).toEqual([])
    })

    it('removes unpinned mirrors and keeps pinned ones when a channel is cleared', async () => {
        const pinned = await postText('stays', { channel: 'projects' })
        const loose = await postText('goes', { channel: 'projects' })
        await request(getApp()).post(`/pin/${pinned.body.id}`)

        await request(getApp()).post('/channels/projects/clear')

        expect(fs.existsSync(abs(pinned.body.file_path))).toBe(true)
        expect(fs.existsSync(abs(loose.body.file_path))).toBe(false)
    })

    it('removes every mirror, pinned or not, when a channel is deleted', async () => {
        const pinned = await postText('pinned in doomed', { channel: 'projects' })
        const loose = await postText('loose in doomed', { channel: 'projects' })
        const survivor = await postText('elsewhere', { channel: 'general' })
        await request(getApp()).post(`/pin/${pinned.body.id}`)

        await request(getApp()).delete('/channels/projects')

        expect(listUploadTree()).toEqual([survivor.body.file_path])
    })

    it('removes uploaded files and mirrors alike when a channel is deleted', async () => {
        const upload = await request(getApp())
            .post('/upload')
            .field('channel', 'assets')
            .field('uploader', 'Alice')
            .attach('file', Buffer.from('file'), 'file.txt')
        const text = await postText('text', { channel: 'assets' })

        await request(getApp()).delete('/channels/assets')

        expect(fs.existsSync(abs(upload.body.file_path))).toBe(false)
        expect(fs.existsSync(abs(text.body.file_path))).toBe(false)
    })
})