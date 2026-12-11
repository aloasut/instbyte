/**
 * tests/integration/timeline.test.js
 *
 * The timeline beside the list and the day an entry of it picks:
 *   GET /timeline/:channel            one bucket per day, with a count
 *   GET /items/:channel?day=YYYY-MM-DD   everything of that one day
 *
 * Days are the server machine's own: every timestamp here is made with the
 * same clock, so the test asks for what the server will bucket.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import request from 'supertest'
import { setup, resetDb, getApp, getDb, insertItem } from '../helpers/setup.js'

setup()

beforeEach(async () => {
    await resetDb()
})

// Local time on a day, noon unless said otherwise.
const at = (year, month, date, hour = 12, minute = 0) => new Date(year, month - 1, date, hour, minute).getTime()
const keyOf = ts => {
    const d = new Date(ts)
    return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')
}

describe('GET /timeline/:channel', () => {
    it('counts the items of a channel per day, newest day first', async () => {
        await insertItem({ content: 'a', created_at: at(2026, 12, 10, 9) })
        await insertItem({ content: 'b', created_at: at(2026, 12, 10, 18) })
        await insertItem({ content: 'c', created_at: at(2026, 12, 8) })

        const res = await request(getApp()).get('/timeline/general')

        expect(res.status).toBe(200)
        expect(res.body.days).toEqual([
            { day: keyOf(at(2026, 12, 10)), count: 2 },
            { day: keyOf(at(2026, 12, 8)), count: 1 },
        ])
        expect(res.body.total).toBe(3)
    })

    it('keeps channels apart, and counts the pinned items', async () => {
        await insertItem({ content: 'here', channel: 'one' })
        await insertItem({ content: 'pinned', channel: 'one', pinned: 1, created_at: at(2026, 11, 2) })
        await insertItem({ content: 'elsewhere', channel: 'two', created_at: at(2026, 11, 2) })

        const res = await request(getApp()).get('/timeline/one')

        expect(res.body.days).toEqual([{ day: keyOf(Date.now()), count: 1 }, { day: keyOf(at(2026, 11, 2)), count: 1 }])
        expect(res.body.total).toBe(2)
    })

    it('is empty for a channel with nothing in it', async () => {
        const res = await request(getApp()).get('/timeline/nothing-here')

        expect(res.status).toBe(200)
        expect(res.body).toEqual({ days: [], total: 0 })
    })

    it('goes by the machine’s own clock: half past midnight belongs to the new day', async () => {
        await insertItem({ content: 'late', created_at: at(2026, 12, 10, 23, 30) })
        await insertItem({ content: 'early', created_at: at(2026, 12, 11, 0, 30) })

        const res = await request(getApp()).get('/timeline/general')

        expect(res.body.days).toEqual([
            { day: keyOf(at(2026, 12, 11)), count: 1 },
            { day: keyOf(at(2026, 12, 10)), count: 1 },
        ])
    })

    it('leaves out rows without a time', async () => {
        await insertItem({ content: 'timed', created_at: at(2026, 12, 10) })
        await new Promise((resolve, reject) =>
            getDb().exec("INSERT INTO items (type, content, channel, created_at) VALUES ('text', 'timeless', 'general', NULL)", err => (err ? reject(err) : resolve()))
        )

        const res = await request(getApp()).get('/timeline/general')

        expect(res.body.days).toEqual([{ day: keyOf(at(2026, 12, 10)), count: 1 }])
    })
})

describe('GET /items/:channel?day=', () => {
    beforeEach(async () => {
        await insertItem({ content: 'first that morning', created_at: at(2026, 12, 10, 8) })
        await insertItem({ content: 'last that night', created_at: at(2026, 12, 10, 23, 50) })
        await insertItem({ content: 'pinned that morning, earliest of all', pinned: 1, created_at: at(2026, 12, 10, 7) })
        await insertItem({ content: 'pinned days before', pinned: 1, created_at: at(2026, 12, 2) })
        await insertItem({ content: 'the evening before', created_at: at(2026, 12, 9, 23, 59) })
        await insertItem({ content: 'the morning after', created_at: at(2026, 12, 11, 0, 5) })
        await insertItem({ content: 'another channel', channel: 'two', created_at: at(2026, 12, 10, 12) })
    })

    it('answers with that day’s items only, newest first, the pinned ones of the day in front', async () => {
        const res = await request(getApp()).get('/items/general').query({ day: keyOf(at(2026, 12, 10)) })

        expect(res.status).toBe(200)
        // The pinned item of another day stays with that day: a day is a stretch of time.
        expect(res.body.items.map(item => item.content)).toEqual(['pinned that morning, earliest of all', 'last that night', 'first that morning'])
        expect(res.body).toMatchObject({ day: keyOf(at(2026, 12, 10)), hasMore: false, page: 1, truncated: false })
    })

    it('is simply empty for a day with nothing', async () => {
        const res = await request(getApp()).get('/items/general').query({ day: keyOf(at(2026, 5, 1)) })

        expect(res.status).toBe(200)
        expect(res.body.items).toEqual([])
    })

    it('refuses a day that is not a date', async () => {
        for (const day of ['yesterday', '2026-13-01', '2026-02-30', '2026-1-5', '20261210', '']) {
            const res = await request(getApp()).get('/items/general').query({ day })
            expect(res.status, JSON.stringify(day)).toBe(400)
            expect(res.body.error).toMatch(/YYYY-MM-DD/)
        }
    })

    it('says when a day holds more than it will show', async () => {
        const noon = at(2026, 12, 10)
        const rows = Array.from({ length: 1002 }, (_, i) => `('text', 'bulk ${i}', 'bulk', ${noon + i})`).join(', ')
        await new Promise((resolve, reject) =>
            getDb().exec(`INSERT INTO items (type, content, channel, created_at) VALUES ${rows}`, err => (err ? reject(err) : resolve()))
        )

        const res = await request(getApp()).get('/items/bulk').query({ day: keyOf(noon) })

        expect(res.status).toBe(200)
        expect(res.body.items).toHaveLength(1000)
        expect(res.body.truncated).toBe(true)
        expect(res.headers['x-day-truncated']).toBe('1')
        // the newest thousand, not the oldest
        expect(res.body.items[0].content).toBe('bulk 1001')
        expect(res.body.items[999].content).toBe('bulk 2')
    })

    it('changes nothing for the pages of the newest when no day is asked for', async () => {
        const res = await request(getApp()).get('/items/general?page=1')

        expect(res.body.items).toHaveLength(6)
        expect(res.body.day).toBeUndefined()
    })
})