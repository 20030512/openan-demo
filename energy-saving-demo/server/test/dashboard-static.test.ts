// Copyright (c) 2026 Huawei Technologies Co., Ltd.
// All Rights Reserved.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * The built dashboard under /dashboard: static files with their cache headers (hashed assets
 * are immutable, the entry page is revalidated) and the redirects from / and /dashboard.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildApp } from '../src/app.js'
import { SAMPLE, standIns } from './helpers.js'

describe('the built dashboard is served under /dashboard', () => {
  let app: Awaited<ReturnType<typeof buildApp>>
  beforeAll(async () => {
    const publicDir = mkdtempSync(join(tmpdir(), 'dashboard-'))
    mkdirSync(join(publicDir, 'dashboard', 'assets'), { recursive: true })
    writeFileSync(join(publicDir, 'dashboard', 'index.html'), '<html>dashboard</html>')
    writeFileSync(join(publicDir, 'dashboard', 'assets', 'app.js'), 'console.log("app")')
    app = await buildApp({ dbPath: ':memory:', samplePath: SAMPLE, ...standIns, publicDir })
  })
  afterAll(async () => app.close())

  it('serves the entry page and redirects / and /dashboard to it', async () => {
    const root = await app.inject('/')
    expect(root.statusCode).toBe(302)
    expect(root.headers.location).toBe('/dashboard/')
    const short = await app.inject('/dashboard')
    expect(short.statusCode).toBe(302)
    expect(short.headers.location).toBe('/dashboard/')

    const page = await app.inject('/dashboard/')
    expect(page.statusCode).toBe(200)
    expect(page.headers['content-type']).toContain('text/html')
    expect(page.body).toContain('dashboard')
  })

  it('hashed assets are immutable for a year, everything else is revalidated', async () => {
    const asset = await app.inject('/dashboard/assets/app.js')
    expect(asset.statusCode).toBe(200)
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable')

    const entry = await app.inject('/dashboard/index.html')
    expect(entry.statusCode).toBe(200)
    expect(entry.headers['cache-control']).toBe('no-cache')
  })
})
