// Copyright (c) 2026 Huawei Technologies Co., Ltd.
// All Rights Reserved.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * The MAE login check at server start: it reports in the log and never throws — OK (INFO),
 * refused login, an answer that is not a MAE login, and a dead address (ERROR with cause/action).
 * The Network Agent is a stub fetch; nothing leaves the machine.
 */
import { describe, expect, it } from 'vitest'
import { TOKEN_PATH } from '../src/mae/protocol.js'
import { checkMaeLogin } from '../src/startup-check.js'
import type { TraceLog } from '../src/trace.js'

const fakeLog = () => {
  const rec: { level: string; text: string }[] = []
  const log: TraceLog = {
    debug: (o, m) => rec.push({ level: 'debug', text: String(m) }),
    info: (o, m) => rec.push({ level: 'info', text: String(m) }),
    warn: (o, m) => rec.push({ level: 'warn', text: String(m) }),
    error: (o, m) => rec.push({ level: 'error', text: String(m) }),
  } as unknown as TraceLog
  return { rec, log }
}

const ok = () => new Response(JSON.stringify({ accessToken: 'tok-1' }), { status: 200 })

describe('checkMaeLogin', () => {
  it('posts the password grant to the token endpoint and reports success', async () => {
    const { rec, log } = fakeLog()
    let url = ''
    let body = ''
    const doFetch = (async (u, init) => {
      url = String(u)
      body = String((init as RequestInit).body)
      return ok()
    }) as unknown as typeof fetch
    await expect(checkMaeLogin('http://mae.test/', 'demo', 'pw', log, doFetch)).resolves.toBe(true)
    expect(url).toBe(`http://mae.test${TOKEN_PATH}`)
    expect(JSON.parse(body)).toMatchObject({ grantType: 'password', userName: 'demo' })
    expect(rec.filter((r) => r.level === 'error')).toHaveLength(0)
    expect(rec.some((r) => r.text.includes('MAE login check succeeded'))).toBe(true)
  })

  it('a refused login is an error record with the status, and false', async () => {
    const { rec, log } = fakeLog()
    const doFetch = (async () => new Response('{"detail":"bad credentials"}', { status: 401 })) as unknown as typeof fetch
    await expect(checkMaeLogin('http://mae.test', 'demo', 'wrong', log, doFetch)).resolves.toBe(false)
    expect(rec.some((r) => r.level === 'error' && r.text.includes('MAE login check failed'))).toBe(true)
  })

  it('a 200 answer without an access token is not a MAE login', async () => {
    const { rec, log } = fakeLog()
    const doFetch = (async () => new Response('{"hello":1}', { status: 200 })) as unknown as typeof fetch
    await expect(checkMaeLogin('http://mae.test', 'demo', 'pw', log, doFetch)).resolves.toBe(false)
    expect(rec.some((r) => r.text.includes('no access token'))).toBe(true)
  })

  it('a dead address never throws: the failure lands in the log', async () => {
    const { rec, log } = fakeLog()
    const doFetch = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    await expect(checkMaeLogin('http://mae.test', 'demo', 'pw', log, doFetch)).resolves.toBe(false)
    expect(rec.some((r) => r.level === 'error' && r.text.includes('MAE login check failed'))).toBe(true)
  })
})
