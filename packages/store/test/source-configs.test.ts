// 地址配置的唯一持久化入口是平台级；个人级已随待办移除。
import assert from 'node:assert/strict'
import test from 'node:test'
import { SqliteDb } from '../src/sqlite.ts'
import { DbSourceConfigs } from '../src/source-configs.ts'

function make() {
  const db = new SqliteDb(':memory:')
  db.migrate()
  return { db, cfg: new DbSourceConfigs(db) }
}

test('平台地址：空串 = 删行（回落到源内置）', () => {
  const { db, cfg } = make()
  cfg.setPlatform('demo', 'https://example.test')
  assert.equal(cfg.platform()['demo'], 'https://example.test')
  cfg.setPlatform('demo', '')
  assert.equal(cfg.platform()['demo'], undefined)
  assert.equal(db.get('SELECT COUNT(*) n FROM platform_source_configs WHERE source_name=?', 'demo')?.n, 0)
})

test('老库的个人地址表在 migrate 时连数据一起清掉', () => {
  const { db } = make()
  // 模拟升级前已有的库：表和数据都在，光隐藏 UI 会留孤儿行
  db.raw.exec(`CREATE TABLE user_source_configs (
    user_id INTEGER NOT NULL, source_name TEXT NOT NULL, base_url TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL, PRIMARY KEY (user_id, source_name))`)
  db.run('INSERT INTO user_source_configs VALUES (?,?,?,?)', 2, 'demo', 'https://old.test', 'now')
  db.migrate()
  const table = db.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='user_source_configs'",
  )
  assert.equal(table, undefined)
})
