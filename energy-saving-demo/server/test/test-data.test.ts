// Copyright (c) 2026 Huawei Technologies Co., Ltd.
// All Rights Reserved.
//
// SPDX-License-Identifier: Apache-2.0

import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { standIns } from './helpers.js'
import { generateDays, getDataset, insertDataset, isoDate, listDatasets, seedDefaults } from '../src/test-data.js'

const SAMPLE = join(import.meta.dirname, '..', '..', 'sample', 'price_data.xlsx')

describe('test data management', () => {
  let a: Awaited<ReturnType<typeof buildApp>>
  beforeAll(async () => {
    a = await buildApp({ dbPath: ':memory:', samplePath: SAMPLE })
  })
  afterAll(async () => a.close())

  const list = async () => (await a.inject('/api/test-data')).json() as { id: number; name: string; builtIn: boolean; slotsPerDay: number }[]
  const byName = async (n: string) => (await list()).find((x) => x.name === n)!
  const post = (url: string, payload: object = {}) => a.inject({ method: 'POST', url, payload })

  it('seeds the built-in scenarios', async () => {
    const l = await list()
    expect(l).toHaveLength(36) // the colleague's price samples
    expect(l.every((x) => x.builtIn)).toBe(true)
    expect(l.map((x) => x.name)).toEqual(expect.arrayContaining(['A1 tiered-tariff', 'F1 TC004-doc-example', 'D1 single-tier', 'D2 two-tiers', 'E4 mixed-week']))
    expect((await a.inject('/api/test-data/profiles')).json()).toHaveLength(7)
  })

  it('previews the doc example like the algorithm', async () => {
    const d = await byName('F1 TC004-doc-example')
    const p = (await post(`/api/test-data/${d.id}/preview`)).json()
    const stages: string[] = p.days[0].stages
    expect(stages.filter((s) => s === 'PEAK')).toHaveLength(4)
    expect(stages.filter((s) => s === 'LOW')).toHaveLength(6) // 5 h of charge plus the last slot (expected result of F1)
  })

  it('gives the expected shape for the special scenarios', async () => {
    const flat = (await post(`/api/test-data/${(await byName('D1 single-tier')).id}/preview`)).json()
    expect(flat.strategies).toHaveLength(2) // two days, each one FLAT row
    expect(flat.strategies.every((x: { stage: string }) => x.stage === 'FLAT')).toBe(true)
    const two = (await post(`/api/test-data/${(await byName('D2 two-tiers')).id}/preview`)).json()
    expect(two.strategies.some((s: { stage: string }) => s.stage === 'FLAT')).toBe(false)
  })

  it('creates, edits, duplicates and deletes a dataset', async () => {
    const c = await post('/api/test-data', { name: 'Mine', profile: 'single-peak', granularity: 1, days: 2 })
    expect(c.statusCode).toBe(200)
    const id = c.json().id as number
    expect((await post('/api/test-data', { name: 'Mine', profile: 'flat', granularity: 1 })).statusCode).toBe(409)
    expect((await post('/api/test-data', { name: 'x', profile: 'nope', granularity: 1 })).statusCode).toBe(400)
    expect((await post('/api/test-data', { name: 'x', profile: 'flat', granularity: 0.3 })).statusCode).toBe(400)

    const full = (await a.inject(`/api/test-data/${id}`)).json()
    expect(full.days).toHaveLength(2)
    expect(full.days[0]).toHaveLength(24)
    const days = full.days.map((d: number[]) => d.map(() => 0.5))
    days[0][3] = 0.9
    const put = (payload: object) => a.inject({ method: 'PUT', url: `/api/test-data/${id}`, payload })
    expect((await put({ name: 'Mine 2', days })).statusCode).toBe(200)
    expect((await put({ days: [[1, 2]] })).statusCode).toBe(400)
    expect((await put({ days: [Array(24).fill(-1)] })).statusCode).toBe(400)
    expect((await a.inject(`/api/test-data/${id}`)).json().days[0][3]).toBe(0.9)

    const dupe = await post(`/api/test-data/${id}/duplicate`)
    expect((await a.inject(`/api/test-data/${dupe.json().id}`)).json().name).toBe('Mine 2 (copy)')
    // a second copy gets a fresh name instead of running into the UNIQUE constraint
    const dupe2 = await post(`/api/test-data/${id}/duplicate`)
    expect((await a.inject(`/api/test-data/${dupe2.json().id}`)).json().name).toBe('Mine 2 (copy 2)')
    expect((await a.inject({ method: 'DELETE', url: `/api/test-data/${id}` })).statusCode).toBe(200)
    expect((await a.inject({ method: 'DELETE', url: `/api/test-data/${id}` })).statusCode).toBe(404)
    expect((await a.inject('/api/test-data/abc')).statusCode).toBe(404)
  })

  it('refuses an empty or overlong name', async () => {
    expect((await post('/api/test-data', { name: '', profile: 'flat', granularity: 1 })).statusCode).toBe(400)
    expect((await post('/api/test-data', { name: 'x'.repeat(65), profile: 'flat', granularity: 1 })).statusCode).toBe(400)
    expect((await post('/api/test-data', { name: ' padded ', profile: 'flat', granularity: 1 })).statusCode).toBe(200)
  })

  it('refuses a description that is not a string or is over 200 characters', async () => {
    expect((await post('/api/test-data', { name: 'Bad desc', description: 5, profile: 'flat', granularity: 1 })).statusCode).toBe(400)
    expect((await post('/api/test-data', { name: 'Long desc', description: 'y'.repeat(201), profile: 'flat', granularity: 1 })).statusCode).toBe(400)
    expect((await post('/api/test-data', { name: 'Good desc', description: 'fine', profile: 'flat', granularity: 1 })).statusCode).toBe(200)
  })

  it('refuses a days list without any day', async () => {
    const id = (await post('/api/test-data', { name: 'Days check', profile: 'flat', granularity: 1 })).json().id as number
    expect((await a.inject({ method: 'PUT', url: `/api/test-data/${id}`, payload: { days: [] } })).statusCode).toBe(400)
    await a.inject({ method: 'DELETE', url: `/api/test-data/${id}` })
  })

  it('a rename onto another dataset name is a conflict', async () => {
    const id = (await post('/api/test-data', { name: 'Rename source', profile: 'flat', granularity: 1 })).json().id as number
    const res = await a.inject({ method: 'PUT', url: `/api/test-data/${id}`, payload: { name: 'A1 tiered-tariff' } })
    expect(res.statusCode).toBe(409)
    expect(res.json().detail).toContain('already exists')
  })

  it('previews unsaved edits without storing them', async () => {
    const d = await byName('F1 TC004-doc-example')
    const p = (await post(`/api/test-data/${d.id}/preview`, { days: [Array(24).fill(0.5)] })).json()
    expect(p.strategies).toHaveLength(1)
    expect((await a.inject(`/api/test-data/${d.id}`)).json().days[0][0]).toBe(0.3)
  })

  it('applies a dataset so the dashboard query returns it', async () => {
    const d = await byName('E4 mixed-week')
    const r = (await post(`/api/test-data/${d.id}/apply`, { baseDate: '2026-10-24' })).json()
    expect(r).toMatchObject({ success: true, dates: ['2026-10-23', '2026-10-24', '2026-10-25', '2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29'], count: 336 })
    const q = (await a.inject('/api/energy-saving/query?day=2026-10-23')).json()
    expect(q.batchId).toBe(r.batchId)
    expect(q.prices).toHaveLength(48)
    expect(q.plan.length).toBeGreaterThan(0)
    expect((await a.inject('/api/config')).json()).toMatchObject({ standbyDuration: 300, priceGranularity: 0.5 })
    // the server date is used when no baseDate is given
    const r2 = (await post(`/api/test-data/${d.id}/apply`)).json()
    expect(r2.dates[1]).toBe(isoDate(new Date()))
    expect((await post(`/api/test-data/${d.id}/apply`, { baseDate: 'bad' })).statusCode).toBe(400)
  })

  it('creates test data with a region name; the region can then be used by a task', async () => {
    const r = await post('/api/test-data', { name: 'With region', profile: 'flat', granularity: 1, region: 'REGION-F' })
    expect(r.json()).toMatchObject({ success: true, region: 'REGION-F' })
    expect((await a.inject('/api/regions')).json().map((x: { name: string }) => x.name)).toContain('REGION-F')
    expect((await a.inject(`/api/test-data/${r.json().id}`)).json().region).toBe('REGION-F')
    // the same name again is fine and does not double the region
    await post('/api/test-data', { name: 'With region 2', profile: 'flat', granularity: 1, region: 'region-f' })
    expect((await a.inject('/api/regions')).json().filter((x: { name: string }) => x.name.toLowerCase() === 'region-f')).toHaveLength(1)
    // no region: nothing is added
    const before = (await a.inject('/api/regions')).json().length
    await post('/api/test-data', { name: 'No region', profile: 'flat', granularity: 1 })
    expect((await a.inject('/api/regions')).json()).toHaveLength(before)
  })

  it('any dataset, also a built-in one, can be given a region; it works after save and after apply', async () => {
    const d = await byName('A1 tiered-tariff')
    const names = async () => (await a.inject('/api/regions')).json().map((x: { name: string }) => x.name)
    expect(await names()).not.toContain('REGION-B')
    expect((await a.inject({ method: 'PUT', url: `/api/test-data/${d.id}`, payload: { region: 'REGION-B' } })).statusCode).toBe(200)
    expect(await names()).toContain('REGION-B')
    expect((await a.inject(`/api/test-data/${d.id}`)).json().region).toBe('REGION-B')
    expect((await a.inject({ method: 'PUT', url: `/api/test-data/${d.id}`, payload: { region: 'bad name' } })).statusCode).toBe(400)
    expect((await post(`/api/test-data/${d.id}/apply`)).statusCode).toBe(200)
    expect(await names()).toContain('REGION-B')
  })

  it('refuses a region name that a sentence could not carry', async () => {
    for (const region of ['two words', 'a/b', 'x'.repeat(65), 5]) {
      expect((await post('/api/test-data', { name: 'Bad region', profile: 'flat', granularity: 1, region })).statusCode).toBe(400)
    }
  })

  it('resets to the built-in scenarios', async () => {
    await post('/api/test-data', { name: 'Temp', profile: 'flat', granularity: 1 })
    expect((await post('/api/test-data/reset')).statusCode).toBe(200)
    const l = await list()
    expect(l.find((x) => x.name === 'Temp')).toBeUndefined()
    expect(l).toHaveLength(36)
  })

  it('serves the algorithm example', async () => {
    const e = (await a.inject('/api/algorithm/example')).json()
    expect(e.prices).toHaveLength(24)
    expect(e.stages.filter((s: string) => s === 'PEAK')).toHaveLength(4)
  })
})

describe('a fresh server database has prices, so a task works at once', () => {
  it('applies the first sample dataset when there are no prices, once', async () => {
    const a = await buildApp({ dbPath: ':memory:', samplePath: SAMPLE, seedPrices: true, ...standIns })
    const q = (await a.inject(`/api/energy-saving/query?day=${isoDate(new Date())}`)).json()
    expect(q.prices).toHaveLength(48)
    expect(q.plan.length).toBeGreaterThan(0)
    const r = (await a.inject({ method: 'POST', url: '/api/energy-saving/task/submit', payload: { userInput: 'Create task in region REGION-A, 50Mbps, reserve 50%' } })).json()
    expect(r).toMatchObject({ success: true, taskId: expect.stringMatching(/^task-/) })
    await a.close()
  })
  it('does not seed unless asked (the tests rely on an empty start)', async () => {
    const a = await buildApp({ dbPath: ':memory:', samplePath: SAMPLE })
    expect((await a.inject(`/api/energy-saving/query?day=${isoDate(new Date())}`)).json().prices).toHaveLength(0)
    await a.close()
  })
})

describe('a Chinese region name for new test data', () => {
  it('is accepted and becomes a region a task can use', async () => {
    const a = await buildApp({ dbPath: ':memory:', samplePath: SAMPLE, seedPrices: true, ...standIns })
    const r = await a.inject({ method: 'POST', url: '/api/test-data', payload: { name: 'Chinese name', profile: 'flat', granularity: 1, region: '示例区' } })
    expect(r.json()).toMatchObject({ success: true, region: '示例区' })
    const t = (await a.inject({ method: 'POST', url: '/api/energy-saving/task/submit', payload: { userInput: '创建节能任务，区域 示例区；速率 50Mbps' } })).json()
    expect(t).toMatchObject({ success: true })
    const names = (await a.inject('/api/regions')).json().map((x: { name: string }) => x.name)
    expect(names).toContain('示例区')
    expect(names).not.toContain('XX')
    await a.close()
  })
})

describe('generated price days follow their profile', () => {
  it('the doc example keeps the worked-example prices, flat is one price all day', () => {
    const [doc] = generateDays('doc-example', 1, 1, 1)
    expect(doc).toHaveLength(24)
    expect(doc[0]).toBe(0.3)
    expect(doc[18]).toBe(1.0)
    expect(generateDays('flat', 2, 1, 1)).toEqual([Array(24).fill(0.5), Array(24).fill(0.5)])
  })

  it('two-levels switches at noon, single-peak peaks around 13:00, double-peak has two maxima', () => {
    const [two] = generateDays('two-levels', 1, 1, 1)
    expect(two.every((p, h) => (h < 12 ? p === 0.2 : p === 0.9))).toBe(true)
    const [peak] = generateDays('single-peak', 1, 1, 1)
    // slots are labelled by their centre (h = index + 0.5), so the slot centred on 12.5 wins
    expect(peak.indexOf(Math.max(...peak))).toBe(12)
    const [double] = generateDays('double-peak', 1, 1, 1)
    const firstHalf = double.slice(0, 12)
    const secondHalf = double.slice(12)
    expect(Math.max(...firstHalf)).toBeGreaterThan(0.6)
    expect(Math.max(...secondHalf)).toBeGreaterThan(0.75)
    expect(Math.min(...double)).toBeLessThan(0.45)
  })

  it('the last-hour peak is 1.0 at the end of the day, and day k is shifted so days differ', () => {
    const [day0, day1] = generateDays('last-hour-peak', 2, 1, 1)
    expect(day0[23]).toBe(1.0)
    expect(day0[22]).toBe(1.0)
    expect(day0[0]).toBeCloseTo(0.32, 5) // 0.3 + 0.2*|sin(0.5/4)|
    expect(day1[0]).toBeCloseTo(0.34, 5) // the shift adds 0.02 per day
    expect(day1[23]).toBeCloseTo(1.02, 5) // the shift also moves the flat top of day 1
  })

  it('random stays in its range and the same seed reproduces the same day', () => {
    const [a, b] = generateDays('random', 2, 0.5, 42)
    expect(a).toHaveLength(48) // 48 half-hour slots per day
    for (const day of [a, b]) {
      for (const p of day) {
        expect(p).toBeGreaterThanOrEqual(0.2)
        expect(p).toBeLessThanOrEqual(1.0)
        expect(Math.abs(p * 100 - Math.round(p * 100))).toBeLessThan(1e-9) // rounded to cents
      }
    }
    expect(generateDays('random', 1, 0.5, 42)).toEqual([a])
    expect(generateDays('random', 1, 0.5, 43)).not.toEqual([a])
  })
})

describe('seedDefaults keeps the built-in scenarios fresh', () => {
  it('removes stale built-in rows, keeps user datasets, and is idempotent', async () => {
    const file = join(tmpdir(), `seed-defaults-${Date.now()}.db`)
    new DatabaseSync(file).close() // openDb refuses a missing file: make the empty one first
    const a = await buildApp({ dbPath: file, samplePath: SAMPLE })
    await a.close()
    const db = new DatabaseSync(file)
    // a built-in dataset whose name the current build no longer ships
    insertDataset(db, {
      name: 'stale-builtin',
      description: 'from an older version',
      profile: 'flat',
      chargeMin: 480,
      dischargeMin: 240,
      granularity: 1,
      startOffset: 0,
      builtIn: true,
      region: '',
      days: [[0.5]],
    })
    insertDataset(db, {
      name: 'user-kept',
      description: 'a dataset the user made',
      profile: 'flat',
      chargeMin: 480,
      dischargeMin: 240,
      granularity: 1,
      startOffset: 0,
      builtIn: false,
      region: '',
      days: [[0.5]],
    })

    seedDefaults(db)
    const names = listDatasets(db).map((d) => d.name)
    expect(names).not.toContain('stale-builtin')
    expect(names).toContain('user-kept')
    expect(getDataset(db, listDatasets(db).find((d) => d.name === 'user-kept')!.id)!.days).toEqual([[0.5]])

    const count = listDatasets(db).length
    seedDefaults(db) // built-ins already present: nothing is added twice
    expect(listDatasets(db)).toHaveLength(count)
    db.close()
  })
})
