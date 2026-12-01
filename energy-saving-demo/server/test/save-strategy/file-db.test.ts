// Copyright (c) 2026 Huawei Technologies Co., Ltd.
// All Rights Reserved.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * The save-strategy database module on a real file: a file connection runs in WAL mode with a
 * busy timeout (the dashboard app holds a second connection to the same file), and transaction()
 * is all-or-nothing. The module opens the database at import time, so the file path is set in
 * the environment before the (dynamic) import — each test file gets its own module instance.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('the save-strategy database on a real file', () => {
  it('opens with WAL and busy_timeout, and transaction is all-or-nothing', async () => {
    const previous = process.env.DB_PATH
    const file = join(mkdtempSync(join(tmpdir(), 'ss-db-')), 'energy.db')
    process.env.DB_PATH = file
    let mod: typeof import('../../src/save-strategy/services/db.js') | undefined
    try {
      mod = await import('../../src/save-strategy/services/db.js')

      // the file connection lets one write happen while the other app reads (WAL)
      expect(mod.db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
      expect(mod.db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 })

      // the committed part stays, the part after the failed statement is rolled back
      mod.transaction(() => {
        mod!.db.prepare("INSERT INTO system_config (config_key, config_value) VALUES ('tx-ok', '1')").run()
      })
      expect(() =>
        mod!.transaction(() => {
          mod!.db.prepare("INSERT INTO system_config (config_key, config_value) VALUES ('tx-bad', '1')").run()
          mod!.db.prepare("INSERT INTO network_element (name) VALUES ('dup-tx')").run()
          mod!.db.prepare("INSERT INTO network_element (name) VALUES ('dup-tx')").run() // UNIQUE violation
        }),
      ).toThrow()
      const rows = mod.db
        .prepare("SELECT config_key FROM system_config WHERE config_key IN ('tx-ok', 'tx-bad')")
        .all() as { config_key: string }[]
      expect(rows.map((r) => r.config_key)).toEqual(['tx-ok'])
    } finally {
      process.env.DB_PATH = previous
      mod?.db.close()
    }
  })
})
