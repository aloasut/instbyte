/**
 * tests/unit/storage.test.js
 *
 * The pure helpers in server/storage.js — nothing here talks to the database.
 *   monthBucket          YYYY/MM bucketing in local time
 *   uploadBasename       stored names: prefix, sanitising, byte limits
 *   staged files         .tmp: waiting, found, moved, taken back, swept
 *   newUploadPath        a stored name nothing there has: no file over another
 *   textMirrorSlug       file-name label for text mirrors
 *   resolveStoredPath    the uploads dir is a hard boundary
 *   isManagedName        which files cleanup is allowed to touch
 *   renderTextDocument   the .md header survives quotes and newlines
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import os from 'os'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)

let storage
let tmpDir
let outside // sits next to the uploads dir — cleanup must never reach it

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'instbyte-storage-'))
  process.env.INSTBYTE_UPLOADS = path.join(tmpDir, 'uploads')
  outside = path.join(tmpDir, 'outside.txt')
  fs.writeFileSync(outside, 'do not touch')
  storage = require('../../server/storage.js')
})

afterAll(() => {
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true })
})

// ─────────────────────────────────────────────────────────────────────────────
// monthBucket
// ─────────────────────────────────────────────────────────────────────────────

describe('monthBucket', () => {
  it('returns YYYY/MM from a timestamp in local time', () => {
    const ts = new Date(2026, 11, 31, 23, 59, 59).getTime() // 31 Dec 2026, local
    expect(storage.monthBucket(ts)).toBe('2026/12')
  })

  it('zero-pads single-digit months', () => {
    expect(storage.monthBucket(new Date(2026, 0, 5).getTime())).toBe('2026/01')
  })

  it('accepts a Date as well as a number', () => {
    expect(storage.monthBucket(new Date(2024, 1, 29))).toBe('2024/02')
  })

  it('falls back to the current month for a value that is not a date', () => {
    expect(storage.monthBucket('not a date')).toBe(storage.monthBucket(Date.now()))
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// uploadBasename
// ─────────────────────────────────────────────────────────────────────────────

describe('uploadBasename', () => {
  it('prefixes the original name with a timestamp and a random id', () => {
    expect(storage.uploadBasename('report.pdf')).toMatch(/^\d{13}-[0-9a-f]{6}-report\.pdf$/)
  })

  it('strips path separators and other characters that cannot live in a name', () => {
    expect(storage.uploadBasename('a/b\\c:d?e%f*g|h"i<j>.txt')).toMatch(/^[^/\\:?%*|"<>]+\.txt$/)
  })

  it('collapses ".." so a name cannot climb out of its folder', () => {
    expect(storage.uploadBasename('..\\..\\etc.passwd')).not.toContain('..')
  })

  it('names an empty or blank upload "file"', () => {
    expect(storage.uploadBasename('')).toMatch(/^\d{13}-[0-9a-f]{6}-file$/)
    expect(storage.uploadBasename('   ')).toMatch(/^\d{13}-[0-9a-f]{6}-file$/)
  })

  it('gives two uploads with the same name different stored names', () => {
    expect(storage.uploadBasename('same.png')).not.toBe(storage.uploadBasename('same.png'))
  })

  it('keeps a long name within 255 UTF-8 bytes', () => {
    const name = storage.uploadBasename('x'.repeat(400) + '.tar.gz')
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255)
  })

  it('keeps the extension when a long name has to be cut', () => {
    // path.extname yields the last segment, so ".gz" is what is preserved
    expect(storage.uploadBasename('x'.repeat(400) + '.tar.gz')).toMatch(/\.gz$/)
  })

  it('truncates by bytes, not characters, so a long CJK name still fits', () => {
    const name = storage.uploadBasename('报告'.repeat(130) + '.pdf')
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255)
    expect(name).toMatch(/\.pdf$/)
    expect(name).toContain('报告') // the stem survived, not just the prefix
  })

  it('never splits a character that needs more than one byte', () => {
    const name = storage.uploadBasename('🎉'.repeat(200) + '.mov')
    expect(name.endsWith('🎉.mov') || name.endsWith('🎉🎉.mov')).toBe(true)
    expect(name).not.toContain('\uFFFD')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// textMirrorSlug / textMirrorRel
// ─────────────────────────────────────────────────────────────────────────────

describe('textMirrorSlug', () => {
  it('uses the title when there is one', () => {
    expect(storage.textMirrorSlug({ title: '部署说明', content: 'ignored' })).toBe('部署说明')
  })

  it('falls back to the first line of the content, without markdown markers', () => {
    expect(storage.textMirrorSlug({ title: '', content: '# 部署 说明\n第二行' })).toBe('部署-说明')
  })

  it('replaces separators and control characters instead of letting them into the name', () => {
    expect(storage.textMirrorSlug({ title: 'a/b\\c', content: '' })).toBe('a-b-c')
    expect(storage.textMirrorSlug({ title: 'line1\nline2\ttab', content: '' })).toBe('line1-line2-tab')
  })

  it('does not start with a dot, so a mirror is never a hidden file', () => {
    expect(storage.textMirrorSlug({ title: '...notes', content: '' })).toBe('notes')
  })

  it('falls back to "text" when title and content are both empty', () => {
    expect(storage.textMirrorSlug({ title: '', content: '' })).toBe('text')
    expect(storage.textMirrorSlug({ title: '', content: '\n\n  \n' })).toBe('text')
  })

  it('caps the slug at 60 UTF-8 bytes without splitting a character', () => {
    const slug = storage.textMirrorSlug({ title: '标题'.repeat(60), content: '' })
    expect(Buffer.byteLength(slug)).toBe(60)
    expect(slug).toBe('标题'.repeat(10))
  })
})

describe('textMirrorRel', () => {
  it('is YYYY/MM/instbyte-<date>-<time>-<id>-<slug>.md', () => {
    const rel = storage.textMirrorRel({
      id: 42,
      title: '接口文档',
      created_at: new Date(2026, 11, 11, 10, 15, 0).getTime()
    })
    expect(rel).toBe('2026/12/instbyte-20261211-101500-42-接口文档.md')
  })

  it('is covered by isManagedName, so cleanup recognises it', () => {
    const rel = storage.textMirrorRel({ id: 7, title: 'x', created_at: Date.now() })
    expect(storage.isManagedName(path.posix.basename(rel))).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// resolveStoredPath
// ─────────────────────────────────────────────────────────────────────────────

describe('resolveStoredPath', () => {
  it('resolves a relative path inside the uploads dir', () => {
    expect(storage.resolveStoredPath('2026/12/a.txt'))
      .toBe(path.join(storage.UPLOADS_DIR, '2026', '12', 'a.txt'))
  })

  it('accepts the flat filenames older rows carry', () => {
    expect(storage.resolveStoredPath('1700000000000-old.txt'))
      .toBe(path.join(storage.UPLOADS_DIR, '1700000000000-old.txt'))
  })

  it('treats backslashes as separators so a Windows-style path cannot escape', () => {
    expect(storage.resolveStoredPath('..\\..\\outside.txt')).toBeNull()
  })

  it.each([
    ['a parent reference', '../outside.txt'],
    ['a nested parent reference', '2026/../../outside.txt'],
    ['an absolute path', outside],
    ['the uploads dir itself', '.'],
    ['an empty value', ''],
    ['a missing value', null],
    ['a non-string value', 42],
  ])('refuses %s', (_label, rel) => {
    expect(storage.resolveStoredPath(rel)).toBeNull()
  })

  it('never returns a path outside the uploads dir', () => {
    expect(storage.resolveStoredPath('2026/12/a.txt').startsWith(storage.UPLOADS_DIR + path.sep)).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// isManagedName
// ─────────────────────────────────────────────────────────────────────────────

describe('isManagedName', () => {
  it.each([
    ['a current upload', '1765432101234-a1b2c3-report.pdf'],
    ['a legacy upload', '1765432101234-report.pdf'],
    ['a text mirror', 'instbyte-20261211-101500-42-接口文档.md'],
    ['the leftover of an interrupted write', 'instbyte-20261211-101500-42-x.md.4242.tmp'],
  ])('claims %s', (_label, name) => {
    expect(storage.isManagedName(name)).toBe(true)
  })

  it.each([
    ['a user file', 'notes.txt'],
    ['a user file that merely starts with digits', '1700000000000_report.xlsx'],
    ['a user markdown file', 'README.md'],
    ['a user file with a shorter number prefix', '170000-report.pdf'],
    ['a user file with a longer number prefix', '17654321012345-report.pdf'],
  ])('leaves %s alone', (_label, name) => {
    expect(storage.isManagedName(name)).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// renderTextDocument
// ─────────────────────────────────────────────────────────────────────────────

// Minimal reader for the mirror format: a header of "key: <json value>" lines
// between two --- rules, then the content exactly as stored.
function readDocument(raw) {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/)
  if (!match) throw new Error('not a text mirror document')
  const header = {}
  for (const line of match[1].split('\n')) {
    const i = line.indexOf(': ')
    header[line.slice(0, i)] = JSON.parse(line.slice(i + 2))
  }
  return { header, body: match[2] }
}

describe('renderTextDocument', () => {
  const item = {
    id: 42,
    type: 'text',
    channel: 'general',
    uploader: 'Alice',
    title: '部署说明',
    pinned: 0,
    created_at: Date.UTC(2026, 11, 11, 7, 30, 45),
    edited_at: null,
    content: '第一行\nsecond line'
  }

  it('starts with a metadata header followed by the content', () => {
    const { header, body } = readDocument(storage.renderTextDocument(item))

    expect(header).toEqual({
      id: 42,
      type: 'text',
      channel: 'general',
      uploader: 'Alice',
      title: '部署说明',
      pinned: false,
      created_at: '2026-12-11T07:30:45.000Z',
      edited_at: null,
      generator: 'Instbyte'
    })
    expect(body).toBe('第一行\nsecond line')
  })

  it('keeps the content byte for byte, including a trailing newline', () => {
    const doc = storage.renderTextDocument({ ...item, content: 'kept\n\n' })
    expect(doc.endsWith('---\n\nkept\n\n')).toBe(true)
    expect(readDocument(doc).body).toBe('kept\n\n')
  })

  it('records an edit timestamp only when the item was edited', () => {
    const edited = readDocument(storage.renderTextDocument({
      ...item, edited_at: Date.UTC(2026, 11, 11, 8, 0, 0)
    }))
    expect(edited.header.edited_at).toBe('2026-12-11T08:00:00.000Z')
  })

  it('marks a pinned item', () => {
    expect(readDocument(storage.renderTextDocument({ ...item, pinned: 1 })).header.pinned).toBe(true)
  })

  it('survives quotes, backslashes and newlines inside a title or name', () => {
    const awkward = '她说: "好"\\path\n下一行'
    const { header } = readDocument(storage.renderTextDocument({ ...item, title: awkward, uploader: awkward }))

    expect(header.title).toBe(awkward)
    expect(header.uploader).toBe(awkward)
  })

  it('keeps every header value on its own line', () => {
    const lines = storage.renderTextDocument(item).split('\n')
    expect(lines[0]).toBe('---')
    expect(lines[10]).toBe('---') // 9 header fields
  })

  it('does not let content that itself starts with --- be mistaken for the header', () => {
    const { body } = readDocument(storage.renderTextDocument({
      ...item, content: '---\ntitle: not ours\n---\n\nbody'
    }))
    expect(body).toBe('---\ntitle: not ours\n---\n\nbody')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Staged files
// ─────────────────────────────────────────────────────────────────────────────

describe('staged files', () => {
  // Worked out when a test runs: the suite's folder exists only by then.
  const stageDir = () => path.join(tmpDir, '.tmp')
  const id = '0123456789abcdef0123'
  const other = 'fedcba9876543210fedc'
  const write = (name, content = 'waiting') => {
    fs.mkdirSync(stageDir(), { recursive: true })
    const file = path.join(stageDir(), name)
    fs.writeFileSync(file, content)
    return file
  }

  // What a test moved on into the uploads dir, to take back after it.
  let promoted = []

  afterEach(() => {
    fs.rmSync(stageDir(), { recursive: true, force: true })
    for (const file of promoted) {
      fs.rmSync(path.join(process.env.INSTBYTE_UPLOADS, ...file.file_path.split('/')), { force: true })
    }
    promoted = []
  })

  it('waits under its id and the name it was shared under', () => {
    expect(storage.stagedBasename(id, 'notes.txt')).toBe(id + '-notes.txt')
    expect(storage.stagedName(id + '-项目 文档.txt')).toBe('项目 文档.txt')
    expect(storage.newStageId()).toMatch(storage.STAGED_ID_RE)
  })

  it('is found by its id, with its name and size — and is not there for any other', () => {
    write(storage.stagedBasename(id, 'notes.txt'), 'the notes')

    expect(storage.findStaged(id)).toMatchObject({ name: 'notes.txt', size: 9 })
    expect(storage.findStaged(other)).toBeNull()
    expect(storage.findStaged('../outside')).toBeNull()
    expect(storage.findStaged(id + '0')).toBeNull()
    expect(fs.readFileSync(outside, 'utf8')).toBe('do not touch')
  })

  it('moves into the month folder under a stored name, and leaves .tmp', () => {
    const waiting = write(storage.stagedBasename(id, 'notes.txt'), 'the notes')

    const moved = storage.promoteStaged(id)
    promoted.push(moved)

    expect(moved.filename).toMatch(/^\d{13}-[0-9a-f]{6}-notes\.txt$/)
    expect(moved.file_path).toBe(storage.monthBucket(Date.now()) + '/' + moved.filename)
    expect(moved.size).toBe(9)
    expect(fs.readFileSync(path.join(process.env.INSTBYTE_UPLOADS, ...moved.file_path.split('/')), 'utf8')).toBe('the notes')
    expect(fs.existsSync(waiting)).toBe(false)
    expect(storage.promoteStaged(id)).toBeNull() // it does not move twice
  })

  it('a long name is cut to fit its id, and keeps its extension as a stored name', () => {
    const waiting = storage.stagedBasename(id, '长'.repeat(300) + '.txt')
    expect(Buffer.byteLength(waiting)).toBeLessThanOrEqual(240)

    write(waiting)
    const moved = storage.promoteStaged(id)
    promoted.push(moved)

    expect(moved.filename).toMatch(/^\d{13}-[0-9a-f]{6}-长+\.txt$/)
    expect(Buffer.byteLength(moved.filename)).toBeLessThanOrEqual(240)
    // The name shown while it waited is the name it is shared under.
    expect(storage.stagedName(waiting)).toBe(storage.sharedName(moved.filename))
  })

  it('crosses to another disk when it has to: copied over, then dropped from where it waited', () => {
    const waiting = write(storage.stagedBasename(id, 'notes.txt'), 'the notes')
    const rename = vi.spyOn(fs, 'renameSync')
    rename.mockImplementationOnce(() => { throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }) })

    const moved = storage.promoteStaged(id)
    rename.mockRestore()

    expect(moved.filename).toMatch(/^\d{13}-[0-9a-f]{6}-notes\.txt$/)
    expect(fs.readFileSync(path.join(process.env.INSTBYTE_UPLOADS, ...moved.file_path.split('/')), 'utf8')).toBe('the notes')
    expect(fs.existsSync(waiting)).toBe(false)
    promoted.push(moved)
  })

  it('is taken back', () => {
    write(storage.stagedBasename(id, 'notes.txt'))
    expect(storage.discardStaged(id)).toBe(true)
    expect(fs.readdirSync(stageDir())).toEqual([])
    expect(storage.discardStaged(id)).toBe(false)
  })

  it('what was never sent goes with time; what was pasted just now stays', () => {
    const stale = write(storage.stagedBasename(id, 'stale.txt'))
    const fresh = write(storage.stagedBasename(other, 'fresh.txt'))
    const longAgo = new Date(Date.now() - 48 * 3600 * 1000)
    fs.utimesSync(stale, longAgo, longAgo)

    expect(storage.purgeStaged(Date.now() - 24 * 3600 * 1000)).toBe(1)
    expect(fs.existsSync(stale)).toBe(false)
    expect(fs.existsSync(fresh)).toBe(true)
    expect(fs.existsSync(outside)).toBe(true)
  })

  it('sweeps nothing when nothing was ever staged', () => {
    expect(storage.purgeStaged(Date.now())).toBe(0)
    expect(fs.existsSync(stageDir())).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// sharedName
// ─────────────────────────────────────────────────────────────────────────────

describe('sharedName', () => {
  it('is a stored name without the prefix that keeps stored names apart', () => {
    expect(storage.sharedName('1766000000000-a1b2c3-notes.txt')).toBe('notes.txt')
    expect(storage.sharedName('1766000000000-notes.txt')).toBe('notes.txt')
    expect(storage.sharedName('')).toBe('file')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// renderTextDocument — with the files of its entry
// ─────────────────────────────────────────────────────────────────────────────

describe('renderTextDocument with the files of its entry', () => {
  const item = {
    id: 42,
    type: 'text',
    channel: 'general',
    uploader: 'Alice',
    title: '',
    pinned: 0,
    created_at: Date.UTC(2026, 11, 11, 7, 30, 45),
    edited_at: null,
    content: 'Look at these:',
    file_path: '2026/12/instbyte-20261211-073045-42-look.md'
  }
  const file = (filename, file_path) => ({ type: 'file', filename, file_path })
  const shot = file('1766000000000-a1b2c3-shot.png', '2026/12/1766000000000-a1b2c3-shot.png')
  const notes = file('1766000000000-d4e5f6-meeting notes.txt', '2026/12/1766000000000-d4e5f6-meeting notes.txt')

  it('is the text, then a block for each file: pictures shown, the rest linked by name', () => {
    const { header, body } = readDocument(storage.renderTextDocument(item, [shot, notes]))

    expect(header.type).toBe('text')
    expect(body).toBe('Look at these:\n\n'
      + '![shot.png](./1766000000000-a1b2c3-shot.png)\n\n'
      + '[meeting notes.txt](./1766000000000-d4e5f6-meeting%20notes.txt)\n')
  })

  it('links to where the document lies, or will lie', () => {
    // No mirror yet: it will be written beside the files.
    const unborn = readDocument(storage.renderTextDocument({ ...item, file_path: null }, [notes]))
    expect(unborn.body).toContain('](./1766000000000-d4e5f6-meeting%20notes.txt)')
    // A file from before monthly folders sits two folders up.
    const flat = readDocument(storage.renderTextDocument(item, [file('1766000000000-old.txt', '1766000000000-old.txt')]))
    expect(flat.body).toContain('](../../1766000000000-old.txt)')
  })

  it('keeps brackets in a name from ending the link', () => {
    const { body } = readDocument(storage.renderTextDocument(item, [file('1766000000000-a1b2c3-[a] b (c).txt', '2026/12/x.txt')]))
    expect(body).toContain('[\\[a\\] b (c).txt](./x.txt)')
  })

  it('ends the text where its own last line ends, and the document with one newline', () => {
    const doc = storage.renderTextDocument({ ...item, content: 'kept\n\n' }, [shot])
    expect(readDocument(doc).body).toBe('kept\n\n![shot.png](./1766000000000-a1b2c3-shot.png)\n')
    expect(doc.endsWith('\n')).toBe(true)
  })

  it('is the note alone when no file came with it', () => {
    expect(storage.renderTextDocument(item, [])).toBe(storage.renderTextDocument(item))
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// newUploadPath
// ─────────────────────────────────────────────────────────────────────────────

describe('newUploadPath', () => {
  it('is the month folder of now, under a stored name nothing there has', () => {
    const target = storage.newUploadPath('notes.txt')

    expect(path.dirname(target)).toBe(path.join(process.env.INSTBYTE_UPLOADS, ...storage.monthBucket(Date.now()).split('/')))
    expect(path.basename(target)).toMatch(/^\d{13}-[0-9a-f]{6}-notes\.txt$/)
  })

  it('steps aside when the dice hand out a name that is taken — a file is never written over another', () => {
    const fixed = Buffer.from('abcdef', 'hex')
    const spy = vi.spyOn(crypto, 'randomBytes')

    spy.mockImplementationOnce(() => fixed)
    const taken = storage.newUploadPath('notes.txt')
    fs.mkdirSync(path.dirname(taken), { recursive: true })
    fs.writeFileSync(taken, 'the first one')

    spy.mockImplementationOnce(() => fixed) // the same draw again
    const next = storage.newUploadPath('notes.txt')
    spy.mockRestore()

    expect(path.dirname(next)).toBe(path.dirname(taken))
    expect(next).not.toBe(taken)
    expect(fs.readFileSync(taken, 'utf8')).toBe('the first one')
    fs.rmSync(path.dirname(path.dirname(taken)), { recursive: true, force: true })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// deleteStoredFile
// ─────────────────────────────────────────────────────────────────────────────

describe('deleteStoredFile', () => {
  it('deletes a file addressed by file_path and prunes the emptied month folders', () => {
    const rel = '2026/12/1765432101234-a1b2c3-gone.txt'
    const abs = path.join(storage.UPLOADS_DIR, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, 'bye')

    expect(storage.deleteStoredFile({ file_path: rel })).toBe(true)

    expect(fs.existsSync(abs)).toBe(false)
    expect(fs.existsSync(path.join(storage.UPLOADS_DIR, '2026', '12'))).toBe(false)
    expect(fs.existsSync(path.join(storage.UPLOADS_DIR, '2026'))).toBe(false)
  })

  it('keeps a month folder that still has other files in it', () => {
    const dir = path.join(storage.UPLOADS_DIR, '2026', '12')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'staying')

    storage.deleteStoredFile({ file_path: '2026/12/gone.txt' })

    expect(fs.existsSync(dir)).toBe(true)
  })

  it('falls back to the flat filename of an older row', () => {
    const abs = path.join(storage.UPLOADS_DIR, '1700000000000-old.txt')
    fs.writeFileSync(abs, 'legacy')

    expect(storage.deleteStoredFile({ filename: '1700000000000-old.txt' })).toBe(true)
    expect(fs.existsSync(abs)).toBe(false)
  })

  it('reports false, rather than throwing, when there is nothing to delete', () => {
    expect(storage.deleteStoredFile({ file_path: '2026/12/missing.txt' })).toBe(false)
    expect(storage.deleteStoredFile({ content: 'text only' })).toBe(false)
    expect(storage.deleteStoredFile(null)).toBe(false)
  })

  it('refuses a path that points outside the uploads dir', () => {
    expect(storage.deleteStoredFile({ file_path: '../outside.txt' })).toBe(false)
    expect(fs.readFileSync(outside, 'utf8')).toBe('do not touch')
  })

  it('leaves a non-empty month folder alone even when the file was not ours', () => {
    const dir = path.join(storage.UPLOADS_DIR, 'not-a-bucket')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'x.md.1.tmp'), 'temp')

    storage.deleteStoredFile({ file_path: 'not-a-bucket/x.md.1.tmp' })

    // the file is gone, but a folder we did not name is not ours to remove
    expect(fs.existsSync(dir)).toBe(true)
  })
})
// ─────────────────────────────────────────────────────────────────────────────
// deleteStoredFiles
// ─────────────────────────────────────────────────────────────────────────────

describe('deleteStoredFiles', () => {
  const write = rel => {
    const abs = path.join(storage.UPLOADS_DIR, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, 'bye')
    return { file_path: rel }
  }

  it('removes every file of a batch, over several batches, and the folders they emptied', async () => {
    const items = []
    for (let i = 0; i < 250; i++) items.push(write(`2030/05/1765432101234-a1b2c3-file-${i}.txt`))

    // More than one batch: 25 batches of ten.
    await expect(storage.deleteStoredFiles(items, 10)).resolves.toBe(250)

    expect(fs.existsSync(path.join(storage.UPLOADS_DIR, '2030'))).toBe(false)
  })

  it('keeps a folder that still has something in it', async () => {
    const dir = path.join(storage.UPLOADS_DIR, '2030', '06')
    const gone = write('2030/06/gone.txt')
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'staying')

    await expect(storage.deleteStoredFiles([gone])).resolves.toBe(1)

    expect(fs.existsSync(dir)).toBe(true)
    expect(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8')).toBe('staying')
  })

  it('counts what it removed, skips what is not there, and never steps outside', async () => {
    const removed = await storage.deleteStoredFiles([
      { file_path: '2030/07/missing.txt' },
      { content: 'text only' },
      null,
      { file_path: '../outside.txt' },
    ])

    expect(removed).toBe(0)
    expect(fs.readFileSync(outside, 'utf8')).toBe('do not touch')
  })

  it('lets other work in between batches', async () => {
    // A timer that is due gets to run before the next batch does: this is
    // what keeps the server answering while a large channel is cleared.
    const items = []
    for (let i = 0; i < 400; i++) items.push(write(`2030/08/file-${i}.txt`))
    let ticks = 0
    const timer = setInterval(() => { ticks++ }, 1)

    await storage.deleteStoredFiles(items, 5)

    clearInterval(timer)
    expect(ticks).toBeGreaterThan(0)
  })

  it('is quick with thousands of files in one folder', async () => {
    // Clearing a channel used to read the whole folder after every single
    // deletion: with this many files that was seconds of a frozen server.
    const items = []
    for (let i = 0; i < 3000; i++) items.push(write(`2030/09/file-${i}.txt`))
    const started = Date.now()

    await storage.deleteStoredFiles(items)

    const took = Date.now() - started
    expect(fs.existsSync(path.join(storage.UPLOADS_DIR, '2030', '09'))).toBe(false)
    expect(took).toBeLessThan(5000)
  })
})