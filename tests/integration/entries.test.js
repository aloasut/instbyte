/**
 * tests/integration/entries.test.js
 *
 * What one Send sends is one entry: a note and the files pasted with it.
 *
 *   POST   /stage        a pasted file waits in <data>/.tmp — listed nowhere yet
 *   DELETE /stage/:id    taken back out of the box
 *   POST   /publish      the note and the staged files become one entry
 *
 * And an entry is read, counted, deleted, pinned and moved as one:
 *
 *   GET    /items/:channel, /timeline/:channel, /search/…
 *   DELETE /item/:id, POST /pin/:id, PATCH /item/:id/move, /item/:id/content
 */

import { describe, it, expect, beforeEach } from 'vitest'
import request from 'supertest'
import fs from 'fs'
import path from 'path'
import { setup, resetDb, getApp, getDb, insertItem, listUploadTree } from '../helpers/setup.js'

// ── wire up the isolated server + DB ─────────────────────────────────────────
setup()

const dataDir = () => process.env.INSTBYTE_DATA
const uploadsDir = () => process.env.INSTBYTE_UPLOADS
const stageDir = () => path.join(dataDir(), '.tmp')
const abs = rel => path.join(uploadsDir(), ...rel.split('/'))

// What is waiting to be sent, by name.
const staged = () => fs.existsSync(stageDir()) ? fs.readdirSync(stageDir()).sort() : []
const rows = () => new Promise((resolve, reject) => {
  getDb().all('SELECT * FROM items ORDER BY id', (err, list) => err ? reject(err) : resolve(list))
})

// A PNG by its first bytes, which is all the server looks at.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.from('not really a picture')])

const stage = (name, content = 'x') =>
  request(getApp()).post('/stage').attach('file', Buffer.from(content), name)

const publish = body =>
  request(getApp()).post('/publish').send({ channel: 'general', uploader: 'Alice', ...body })

// A note and two files, sent as one entry. Resolves to the staged ids and
// what the send answered.
async function sendEntry(content = 'see attached') {
  const first = await stage('notes.txt', 'the notes')
  const second = await stage('shot.png', PNG)
  const res = await publish({ content, files: [first.body.id, second.body.id] })
  return { ids: [first.body.id, second.body.id], res }
}

// Reader for the mirror format: "key: <json>" header lines between two ---
// rules, then the content.
function readMirror(rel) {
  const raw = fs.readFileSync(abs(rel), 'utf8')
  const match = raw.match(/^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/)
  if (!match) throw new Error('not a text mirror document')
  const header = {}
  for (const line of match[1].split('\n')) {
    const i = line.indexOf(': ')
    header[line.slice(0, i)] = JSON.parse(line.slice(i + 2))
  }
  return { header, body: match[2] }
}

beforeEach(async () => {
  await resetDb()
})

// ─────────────────────────────────────────────────────────────────────────────
// POST /stage — a file waits
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /stage', () => {
  it('keeps a pasted file in .tmp under an id: in no list, in no table', async () => {
    const res = await stage('notes.txt', 'the notes')

    expect(res.status).toBe(200)
    expect(res.body.id).toMatch(/^[0-9a-f]{20}$/)
    expect(res.body.name).toBe('notes.txt')
    expect(res.body.size).toBe(9)

    expect(staged()).toEqual([res.body.id + '-notes.txt'])
    expect(fs.readFileSync(path.join(stageDir(), staged()[0]), 'utf8')).toBe('the notes')

    // Not shared yet: nothing in the database, nothing where the shared files are.
    expect(await rows()).toEqual([])
    expect(listUploadTree()).toEqual([])
    const list = await request(getApp()).get('/items/general')
    expect(list.body.items).toEqual([])
    expect(list.body.total).toBe(0)
  })

  it('shows the name the file will be shared under, however it was written', async () => {
    const res = await stage('项目 文档 #1.txt')
    expect(res.body.name).toBe('项目 文档 #1.txt')
  })

  it('refuses a file whose content is not what its name says, and keeps nothing of it', async () => {
    const res = await request(getApp()).post('/stage').attach('file', Buffer.from('not a png'), 'fake.png')

    expect(res.status).toBe(400)
    expect(staged()).toEqual([])
  })

  it('is not an upload: nothing lands in the month folder', async () => {
    await stage('notes.txt')
    expect(fs.readdirSync(uploadsDir())).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /stage/:id — taken back
// ─────────────────────────────────────────────────────────────────────────────

describe('DELETE /stage/:id', () => {
  it('removes the file from .tmp; asking twice, or for no id of ours, is fine', async () => {
    const { body } = await stage('notes.txt')
    expect(staged()).toHaveLength(1)

    expect((await request(getApp()).delete('/stage/' + body.id)).status).toBe(200)
    expect(staged()).toEqual([])

    expect((await request(getApp()).delete('/stage/' + body.id)).status).toBe(200)
    expect((await request(getApp()).delete('/stage/' + encodeURIComponent('../db.sqlite'))).status).toBe(200)
    expect(fs.existsSync(path.join(dataDir(), 'db.sqlite'))).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// POST /publish — one entry
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /publish', () => {
  it('sends a note and its files as one entry: rows in order, one group, the same moment', async () => {
    const { ids, res } = await sendEntry()

    expect(res.status).toBe(200)
    expect(res.body.missing).toEqual([])
    expect(res.body.items.map(row => row.type)).toEqual(['text', 'file', 'file'])
    expect(res.body.items[0].content).toBe('see attached')

    // Files in the order they were pasted, under stored names.
    expect(res.body.items[1].filename).toMatch(/^\d{13}-[0-9a-f]{6}-notes\.txt$/)
    expect(res.body.items[2].filename).toMatch(/^\d{13}-[0-9a-f]{6}-shot\.png$/)

    const group = res.body.items[0].group_id
    expect(group).toMatch(/^[0-9a-f]{16}$/)
    expect(res.body.items.every(row => row.group_id === group)).toBe(true)
    expect(new Set(res.body.items.map(row => row.created_at)).size).toBe(1)
    expect(res.body.items.map(row => row.id)).toEqual(res.body.items.map(row => row.id).sort((a, b) => a - b))
  })

  it('moves the files out of .tmp into the month folder, whole', async () => {
    const { ids, res } = await sendEntry()

    expect(staged()).toEqual([])
    for (const row of res.body.items.filter(row => row.type === 'file')) {
      expect(fs.existsSync(abs(row.file_path))).toBe(true)
    }
    const [notes, shot] = res.body.items.filter(row => row.type === 'file')
    expect(fs.readFileSync(abs(notes.file_path), 'utf8')).toBe('the notes')
    expect(Buffer.compare(fs.readFileSync(abs(shot.file_path)), PNG)).toBe(0)
    expect(notes.size).toBe(9)
    expect(shot.size).toBe(PNG.length)
    // Nothing is left where it was pasted but not sent.
    expect(ids).toHaveLength(2)
  })

  it('gives the entry one document on disk: the text, then a block for each file', async () => {
    const { res } = await sendEntry('Look at these:\n')
    const note = res.body.items[0]

    const mirror = readMirror(note.file_path)
    expect(mirror.header.type).toBe('text')
    const [notes, shot] = res.body.items.filter(row => row.type === 'file')
    expect(mirror.body).toBe(
      'Look at these:\n\n'
      + `[notes.txt](./${notes.filename})\n\n`
      + `![shot.png](./${shot.filename})\n`)
  })

  it('sends files on their own as one entry', async () => {
    const first = await stage('a.txt')
    const second = await stage('b.txt')
    const res = await publish({ files: [first.body.id, second.body.id] })

    expect(res.status).toBe(200)
    expect(res.body.items.map(row => row.filename.replace(/^\d{13}-[0-9a-f]{6}-/, ''))).toEqual(['a.txt', 'b.txt'])
    expect(res.body.items[0].group_id).toBeTruthy()
    expect(res.body.items[0].group_id).toBe(res.body.items[1].group_id)
    expect(staged()).toEqual([])
  })

  it('a lone file, or a lone note, is an entry of its own: no group', async () => {
    const file = await stage('a.txt')
    const lone = await publish({ files: [file.body.id] })
    expect(lone.body.items).toHaveLength(1)
    expect(lone.body.items[0].group_id).toBeNull()

    await resetDb()
    const note = await publish({ content: 'just text' })
    expect(note.body.items).toHaveLength(1)
    expect(note.body.items[0].group_id).toBeNull()
    expect(note.body.items[0].file_path).toMatch(/\.md$/)
  })

  it('says which files were no longer waiting, and sends the rest', async () => {
    const first = await stage('a.txt')
    const second = await stage('b.txt')
    await request(getApp()).delete('/stage/' + second.body.id)

    const res = await publish({ content: 'half attached', files: [first.body.id, second.body.id] })

    expect(res.status).toBe(200)
    expect(res.body.missing).toEqual([second.body.id])
    expect(res.body.items.map(row => row.type)).toEqual(['text', 'file'])
  })

  it('when nothing is left to send but a gone file, nothing is sent and it is said', async () => {
    const res = await publish({ files: ['0123456789abcdef0123'] })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ items: [], missing: ['0123456789abcdef0123'] })
  })

  it('asks for a channel, and for something to send', async () => {
    expect((await request(getApp()).post('/publish').send({ content: 'x' })).status).toBe(400)
    expect((await publish({})).status).toBe(400)
    expect((await publish({ content: '   ' })).status).toBe(400)
    expect((await publish({ files: 'not-a-list' })).status).toBe(400)
    expect(await rows()).toEqual([])
  })

  it('leaves nothing behind when the rows cannot be written', async () => {
    // A database that refuses the row.
    await new Promise((resolve, reject) => getDb().run("CREATE TRIGGER refuse BEFORE INSERT ON items BEGIN SELECT RAISE(ABORT, 'no'); END", err => err ? reject(err) : resolve()))
    const { res } = await sendEntry()

    expect(res.status).toBe(500)
    expect(await rows()).toEqual([])
    expect(listUploadTree()).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// An entry is read as one
// ─────────────────────────────────────────────────────────────────────────────

describe('an entry is read as one', () => {
  it('is listed whole, its note first, and counts once', async () => {
    await sendEntry()
    const lone = await publish({ content: 'a later note' })

    const res = await request(getApp()).get('/items/general')

    // Newest first: the lone note, then the entry — its note, and its files after it.
    expect(res.body.items.map(row => row.type)).toEqual(['text', 'text', 'file', 'file'])
    expect(res.body.items[0].id).toBe(lone.body.items[0].id)
    const entry = res.body.items.slice(1)
    expect(entry.every(row => row.group_id === entry[0].group_id)).toBe(true)
    expect(res.body.total).toBe(2)
    expect(res.body.hasMore).toBe(false)
  })

  it('is never split over two pages: ten entries, however many rows they hold', async () => {
    // Nine lone notes, then an entry of three rows, then one more note.
    for (let i = 9; i >= 1; i--) await insertItem({ content: `lone ${i}`, created_at: 1000 + i })
    const entry = {
      note: await insertItem({ type: 'text', content: 'the entry', created_at: 500, group_id: 'g500' }),
      first: await insertItem({ type: 'file', filename: '1766000000000-a1b2c3-a.txt', created_at: 500, group_id: 'g500' }),
      last: await insertItem({ type: 'file', filename: '1766000000000-a1b2c3-b.txt', created_at: 500, group_id: 'g500' }),
    }
    const oldest = await insertItem({ content: 'lone 0', created_at: 100 })

    const page1 = await request(getApp()).get('/items/general?page=1')
    expect(page1.body.items).toHaveLength(12) // 9 + 3
    expect(page1.body.items.slice(9).map(row => row.id)).toEqual([entry.note, entry.first, entry.last])
    expect(page1.body.total).toBe(11)
    expect(page1.body.hasMore).toBe(true)

    const page2 = await request(getApp()).get('/items/general?page=2')
    expect(page2.body.items.map(row => row.id)).toEqual([oldest])
    expect(page2.body.hasMore).toBe(false)
  })

  it('is pinned as the first of the list, whole', async () => {
    await publish({ content: 'a plain note' })
    const { res } = await sendEntry()
    await request(getApp()).post('/pin/' + res.body.items[2].id)

    const list = await request(getApp()).get('/items/general')
    expect(list.body.items.slice(0, 3).map(row => row.type)).toEqual(['text', 'file', 'file'])
    expect(list.body.items[0].pinned).toBe(1)
  })

  it('counts once on the timeline', async () => {
    await sendEntry()
    await publish({ content: 'a lone note' })

    const res = await request(getApp()).get('/timeline/general')

    expect(res.body.total).toBe(2)
    expect(res.body.days).toHaveLength(1)
    expect(res.body.days[0].count).toBe(2)
  })

  it('comes whole with its day, and the day counts entries', async () => {
    await sendEntry()
    await publish({ content: 'a lone note' })
    const now = new Date()
    const day = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')

    const res = await request(getApp()).get('/items/general?day=' + day)

    expect(res.status).toBe(200)
    expect(res.body.items).toHaveLength(4)
    expect(res.body.total).toBe(2)
    expect(res.body.truncated).toBe(false)
  })

  it('is found by any part of it', async () => {
    const { res } = await sendEntry('see attached')
    const ids = res.body.items.map(row => row.id)
    await publish({ content: 'a lone note about nothing' })

    // by the note
    const byNote = await request(getApp()).get('/search/general/' + encodeURIComponent('see attached'))
    expect(byNote.body.map(row => row.id)).toEqual(ids)
    // by a file's name
    const byFile = await request(getApp()).get('/search/general/shot')
    expect(byFile.body.map(row => row.id)).toEqual(ids)
    // across channels
    const everywhere = await request(getApp()).get('/search/notes.txt')
    expect(everywhere.body.map(row => row.id)).toEqual(ids)
  })

  it('is cut at the limit by entries, not by rows, and says so', async () => {
    for (let i = 0; i < 100; i++) await insertItem({ content: 'hit', created_at: 1000 + i })
    const first = await stage('hit-one.txt')
    const second = await stage('hit-two.txt')
    await publish({ content: 'hit', files: [first.body.id, second.body.id] })

    const res = await request(getApp()).get('/search/general/hit')

    expect(res.headers['x-search-truncated']).toBe('1')
    expect(res.body).toHaveLength(102) // 99 lone notes, and the entry's three rows: 100 entries
  })
})


// ─────────────────────────────────────────────────────────────────────────────
// Files that share a name
// ─────────────────────────────────────────────────────────────────────────────

describe('files that share a name', () => {
  // The name a file is shown under: its stored name without the prefix.
  const shown = row => row.filename.replace(/^\d{13}-[0-9a-f]{6}-/, '')

  it('two of one name in one entry: both kept, both shown under that name, each linked where it is', async () => {
    const first = await stage('notes.txt', 'first copy')
    const second = await stage('notes.txt', 'second copy')
    expect(staged()).toEqual([first.body.id + '-notes.txt', second.body.id + '-notes.txt'].sort())

    const res = await publish({ content: 'two notes', files: [first.body.id, second.body.id] })

    const [a, b] = res.body.items.filter(row => row.type === 'file')
    expect(a.id).not.toBe(b.id)
    expect(a.filename).not.toBe(b.filename)
    expect([a, b].map(shown)).toEqual(['notes.txt', 'notes.txt'])
    expect(fs.readFileSync(abs(a.file_path), 'utf8')).toBe('first copy')
    expect(fs.readFileSync(abs(b.file_path), 'utf8')).toBe('second copy')

    // The document names each by the name it was shared under, and links each to its own file.
    const body = readMirror(res.body.items[0].file_path).body
    expect(body).toContain(`[notes.txt](./${a.filename})`)
    expect(body).toContain(`[notes.txt](./${b.filename})`)

    const list = await request(getApp()).get('/items/general')
    expect(list.body.items.filter(row => row.type === 'file').map(row => row.file_path)).toEqual([a.file_path, b.file_path])
  })

  it('the same name again later is a new file; the first is as it was', async () => {
    const { res: before } = await sendEntry()
    const first = before.body.items.find(row => row.type === 'file' && row.filename.endsWith('notes.txt'))

    const again = await publish({ files: [(await stage('notes.txt', 'newer')).body.id] })
    const second = again.body.items[0]

    expect(second.filename).not.toBe(first.filename)
    expect(fs.readFileSync(abs(first.file_path), 'utf8')).toBe('the notes')
    expect(fs.readFileSync(abs(second.file_path), 'utf8')).toBe('newer')

    // A search brings an entry whole: the first notes.txt comes with the rest of its entry.
    const byName = await request(getApp()).get('/search/general/' + encodeURIComponent('notes.txt'))
    expect(byName.body.filter(row => row.type === 'file' && row.filename.endsWith('notes.txt')).map(row => row.file_path)).toEqual([second.file_path, first.file_path])
  })

  it('one file put in the box twice goes as two', async () => {
    const first = await stage('same.txt', 'same')
    const second = await stage('same.txt', 'same')

    const res = await publish({ files: [first.body.id, second.body.id] })

    expect(res.body.missing).toEqual([])
    const [a, b] = res.body.items
    expect(a.file_path).not.toBe(b.file_path)
    expect(fs.existsSync(abs(a.file_path))).toBe(true)
    expect(fs.existsSync(abs(b.file_path))).toBe(true)
  })

  it('taking one of two back takes only that one', async () => {
    const first = await stage('notes.txt', 'first copy')
    const second = await stage('notes.txt', 'second copy')
    await request(getApp()).delete('/stage/' + first.body.id)

    expect(staged()).toEqual([second.body.id + '-notes.txt'])
    expect(fs.readFileSync(path.join(stageDir(), staged()[0]), 'utf8')).toBe('second copy')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// An entry is changed as a whole
// ─────────────────────────────────────────────────────────────────────────────

describe('an entry is changed as a whole', () => {
  it('is removed for good as a whole, whoever of it is named — rows, files and document', async () => {
    const { res } = await sendEntry()
    const files = res.body.items.filter(row => row.type === 'file')

    // A file of the entry, not its note — and gone at once, not to the trash.
    expect((await request(getApp()).delete('/item/' + files[1].id + '?forever=1')).status).toBe(200)

    expect(await rows()).toEqual([])
    for (const row of res.body.items) expect(fs.existsSync(abs(row.file_path))).toBe(false)
    expect(listUploadTree()).toEqual([])
  })

  it('is pinned as a whole, and the note\'s document says so', async () => {
    const { res } = await sendEntry()
    const note = res.body.items[0]

    expect((await request(getApp()).post('/pin/' + note.id)).status).toBe(200)
    expect((await rows()).every(row => row.pinned === 1)).toBe(true)
    expect(readMirror(note.file_path).header.pinned).toBe(true)

    await request(getApp()).post('/pin/' + res.body.items[2].id)
    expect((await rows()).every(row => row.pinned === 0)).toBe(true)
    expect(readMirror(note.file_path).header.pinned).toBe(false)
  })

  it('moves as a whole, and the note\'s document says where', async () => {
    const { res } = await sendEntry()
    const note = res.body.items[0]

    const move = await request(getApp()).patch('/item/' + res.body.items[1].id + '/move').send({ channel: 'projects' })

    expect(move.status).toBe(200)
    expect((await rows()).every(row => row.channel === 'projects')).toBe(true)
    expect(readMirror(note.file_path).header.channel).toBe('projects')
    expect((await request(getApp()).get('/items/general')).body.items).toEqual([])
    expect((await request(getApp()).get('/items/projects')).body.items).toHaveLength(3)
  })

  it('keeps its file blocks when the note is edited or titled', async () => {
    const { res } = await sendEntry('before')
    const note = res.body.items[0]
    const [notesFile, shotFile] = res.body.items.filter(row => row.type === 'file')

    await request(getApp()).patch('/item/' + note.id + '/content').send({ content: 'after' })
    await request(getApp()).patch('/item/' + note.id + '/title').send({ title: 'A title' })

    const mirror = readMirror(note.file_path)
    expect(mirror.header.title).toBe('A title')
    expect(mirror.body).toBe(`after\n\n[notes.txt](./${notesFile.filename})\n\n![shot.png](./${shotFile.filename})\n`)
  })
})
