// Copyright (c) 2026 Huawei Technologies Co., Ltd.
// All Rights Reserved.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * The save-strategy HTTP layer (A3–A8) and the /strategy mount: route wiring, status codes,
 * error mapping and the high-risk input guard, over the real Express app with the in-memory
 * database from the global setup. The app is a plain request handler, so the suite boots it
 * on an ephemeral loopback port and talks plain fetch to it — no mocks inside the app.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as XLSX from 'xlsx'

import { app } from '../../src/save-strategy/app.js'
import { mountStrategy } from '../../src/save-strategy/mount.js'
import { importPriceData } from '../../src/save-strategy/services/price-data.service.js'
import { generateStrategy } from '../../src/save-strategy/services/strategy.service.js'
import { setConfigValue } from '../../src/save-strategy/services/system-config.service.js'

const servers: Server[] = []
const serve = async (handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown) => {
  const server = createServer(handler as never)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  servers.push(server)
  return `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`
}
afterAll(async () => {
  for (const s of servers) await new Promise<void>((done) => s.close(() => done()))
})

const workbook = (rows: (string | number)[][]): Buffer => {
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Date', 'Time slot', 'Price'], ...rows]), 'Prices')
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as ArrayBuffer)
}

describe('save-strategy HTTP layer', () => {
  let base: string
  beforeAll(async () => {
    base = await serve(app)
  })
  const get = async (url: string) => fetch(`${base}${url}`)
  const postJson = async (url: string, body: unknown) =>
    fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

  it('answers health without touching the database', async () => {
    const res = await get('/api/health')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'ok' })
  })

  it('config returns the seeded defaults and refuses an unsupported granularity', async () => {
    const res = await get('/api/config')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ standby_duration: 300, discharge_duration: 240, price_granularity: 0.5 })

    const bad = await postJson('/api/config', { price_granularity: 0.75 })
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as { message: string }).message).toContain('price_granularity')
  })

  it('config saves a supported change and echoes the new state', async () => {
    const res = await postJson('/api/config', { price_granularity: 1 })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ price_granularity: 1 })
    expect(await (await get('/api/config')).json()).toMatchObject({ price_granularity: 1 })
  })

  it('network elements: list, add, delete, and 404 on a missing id', async () => {
    expect(await (await get('/api/network-elements')).json()).toEqual([])
    const added = await postJson('/api/network-elements', { name: 'Park-NE-1' })
    expect(added.status).toBe(201)
    const ne = (await added.json()) as { id: number }
    expect((await (await get('/api/network-elements')).json())).toHaveLength(1)

    const del = await fetch(`${base}/api/network-elements/${ne.id}`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    expect(await del.json()).toEqual({ success: true })
    const again = await fetch(`${base}/api/network-elements/${ne.id}`, { method: 'DELETE' })
    expect(again.status).toBe(404)
    expect(((await again.json()) as { message: string }).message).toBeTruthy()
  })

  it('the high-risk guard refuses a dangerous query with 400', async () => {
    const res = await get('/api/network-elements?name=rm%20-rf%20/tmp/backup')
    expect(res.status).toBe(400)
    expect(((await res.json()) as { message: string }).message).toBeTruthy()
  })

  it('price endpoints report the empty state before an import', async () => {
    expect(await (await get('/api/price/latest')).json()).toEqual([])
    expect(await (await get('/api/price/latest-batch')).json()).toEqual({ batchId: 0 })
    const res = await postJson('/api/strategy/generate', {})
    expect(res.status).toBe(400)
    expect(((await res.json()) as { message: string }).message).toContain('no price data')
  })

  it('the sample workbook downloads and imports back as batch 1 with a generated strategy', async () => {
    const sample = await get('/api/price/sample.xlsx')
    expect(sample.status).toBe(200)
    expect(sample.headers.get('content-type')).toContain('spreadsheetml')
    const buffer = Buffer.from(await (await sample.arrayBuffer()) as ArrayBuffer)

    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(buffer)]), 'price_sample.xlsx')
    const imported = await fetch(`${base}/api/price/import`, { method: 'POST', body: form })
    expect(imported.status).toBe(200)
    const result = (await imported.json()) as { batchId: number; count: number; strategies: unknown[] }
    expect(result.batchId).toBe(1)
    expect(result.count).toBeGreaterThanOrEqual(24)
    expect(result.strategies.length).toBeGreaterThan(0)

    expect(await (await get('/api/price/latest-batch')).json()).toEqual({ batchId: 1 })
    const latest = (await (await get('/api/price/latest')).json()) as { priceDate: string }[]
    expect(latest.length).toBeGreaterThanOrEqual(24)
  })

  it('import without a file answers 400 empty file', async () => {
    const res = await fetch(`${base}/api/price/import`, { method: 'POST', body: new FormData() })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { message: string }).message).toContain('empty file')
  })

  it('import rejects files with mixed slot lengths, unsupported slots and malformed rows', async () => {
    const mixed = workbook([
      ['2026-10-20', '00:00-00:30', 0.25],
      ['2026-10-20', '00:30-01:15', 0.3],
    ])
    await expect(importPriceData(mixed, 'mixed.xlsx')).rejects.toThrow(/same length/)

    const unsupported = workbook([['2026-10-20', '00:00-00:45', 0.25]])
    await expect(importPriceData(unsupported, 'odd.xlsx')).rejects.toThrow(/not supported/)

    const malformed = workbook([['20.10.2026', 'midnight', 'cheap']])
    await expect(importPriceData(malformed, 'bad.xlsx')).rejects.toThrow(/wrong format in row/)

    const empty = workbook([])
    await expect(importPriceData(empty, 'empty.xlsx')).rejects.toThrow(/empty file/)
  })

  it('generate stores a strategy for the latest batch and latest returns it', async () => {
    const res = await postJson('/api/strategy/generate', {})
    expect(res.status).toBe(200)
    const generated = (await res.json()) as { batchId: number; strategies: unknown[] }
    expect(generated.batchId).toBe(1)
    expect(generated.strategies.length).toBeGreaterThan(0)
    const latest = (await (await get('/api/strategy/latest')).json()) as unknown[]
    expect(latest.length).toBeGreaterThan(0)
  })

  it('exports the deployment workbook in day, month-fallback and tou variants, plus csv', async () => {
    const day = await postJson('/api/strategy/export', { template: 'day' })
    expect(day.status).toBe(200)
    const dayHeaders = day.headers
    expect(dayHeaders.get('content-type')).toContain('spreadsheetml')
    expect(dayHeaders.get('content-disposition')).toContain('deployment-day-batch')
    expect(dayHeaders.get('content-disposition')).toContain("filename*=UTF-8''")
    expect(dayHeaders.get('access-control-expose-headers')).toContain('X-Export-Summary')
    expect(dayHeaders.get('x-export-summary')).toBeTruthy()
    expect((await day.arrayBuffer()).byteLength).toBeGreaterThan(0)

    // An unknown template falls back to the day workbook (the route documents this mapping).
    const fallback = await postJson('/api/strategy/export', { template: 'bogus' })
    expect(fallback.status).toBe(200)
    expect(fallback.headers.get('content-disposition')).toContain('deployment-day-batch')

    const tou = await postJson('/api/strategy/export', { template: 'tou' })
    expect(tou.status).toBe(200)
    expect(tou.headers.get('content-disposition')).toContain("filename*=UTF-8''")

    const csv = await get('/api/strategy/export.csv')
    expect(csv.status).toBe(200)
    expect(csv.headers.get('content-type')).toContain('text/csv')
    expect(await csv.text()).toContain(',')
  })

  it('generate refuses a granularity the battery skill does not support', async () => {
    setConfigValue('price_granularity', '0.75')
    try {
      expect(() => generateStrategy()).toThrow('configure price granularity first')
    } finally {
      setConfigValue('price_granularity', '0.5')
    }
  })

  it('generate refuses a configuration whose charge and discharge do not fit in one day', async () => {
    setConfigValue('standby_duration', '1400') // 1400 + 240 minutes > 24 h
    try {
      expect(() => generateStrategy()).toThrow('charge + discharge must fit in one day')
    } finally {
      setConfigValue('standby_duration', '300')
    }
  })
})

describe('the /strategy mount', () => {
  it('cuts the /strategy prefix off before the save-strategy app sees the request', async () => {
    const emptyDir = join(mkdtempSync(join(tmpdir(), 'mount-')), 'missing')
    const base = await serve(mountStrategy(emptyDir))
    const res = await fetch(`${base}/strategy/api/health`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'ok' })
  })

  it('mounts the static page when the built index.html is present', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mount-'))
    writeFileSync(join(dir, 'index.html'), '<html>strategy-page</html>')
    const base = await serve(mountStrategy(dir))
    const res = await fetch(`${base}/strategy/api/health`)
    expect(res.status).toBe(200)
    // an unmatched path falls through the save-strategy app to the static page (the SPA entry)
    const bare = await fetch(`${base}/strategy`)
    expect(bare.status).toBe(200)
    expect(await bare.text()).toContain('strategy-page')
  })
})
