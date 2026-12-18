#!/usr/bin/env node
// 离线迁移：mysqldump 导出的 .sql / .sql.gz → TS 版 SQLite 库。
//
// 用法（任意目录均可，路径相对当前工作目录）：
//   node tools/mysql-dump-to-sqlite.mjs ./backup.sql.gz ./data/loomproxy.db
//
// 与仓库里的 tools/mysql-to-sqlite.mjs 的区别：
//   - 那份直接连活着的 MySQL（mysql2）；
//   - 这份解析 mysqldump 文本，不依赖 MySQL 服务，适合只有备份文件的场景。
//
// 表名/列名差异（Go 版 MySQL → TS 版 SQLite）：
//   auth_sessions           → sessions       (session_id → jti)
//   quota_plans              → plans
//   redemption_codes         → redeem_codes
//   user_quota_overrides     (group_code → target，scope 固定为 'source')
//   blocked_ips.note         → reason
// 其余归档/临时表、以及 TS 版不存在的表自动跳过。
// 迁完会回填 redeem_codes.plan_name，并从 api_call_logs 反向重建 name_cache。
import { createReadStream, existsSync } from 'node:fs'
import { createGunzip } from 'node:zlib'
import { createInterface } from 'node:readline'
import { SqliteDb } from '../packages/store/src/sqlite.ts'
import { DbNameCache } from '../packages/store/src/name-cache.ts'

const [dumpPath, outPath] = process.argv.slice(2)
if (!dumpPath || !outPath) {
  console.error('用法: node mysql-dump-to-sqlite.mjs <dump.sql|dump.sql.gz> <out.db>')
  process.exit(1)
}
if (!existsSync(dumpPath)) {
  console.error(`找不到输入文件: ${dumpPath}`)
  process.exit(1)
}

const TABLE_MAP = {
  auth_sessions: 'sessions',
  quota_plans: 'plans',
  redemption_codes: 'redeem_codes',
}

// 目标列 → 源列（目标列名与源列不同时才需要写）
const COLUMN_SOURCE = {
  sessions: { jti: 'session_id' },
  user_quota_overrides: { target: 'group_code' },
  blocked_ips: { reason: 'note' },
}

// 目标列不在源表中的常量填充
const CONST_COL = {
  user_quota_overrides: { scope: 'source' },
}

// 不需要从 dump 迁的源表（归档/临时表；TS 不存在的表也会自动跳过）
const SKIP_SRC = /^(api_call_logs_.*|deadgate_.*|pool_devices_.*_clean_.*|xmly_devices|user_display_aliases|user_quotas|verification_codes|redemption_logs|name_cache)$/

const db = new SqliteDb(outPath)
db.migrate()

/** MySQL datetime → ISO UTC（dump 内 `SET TIME_ZONE='+00:00'`） */
function toIso(v) {
  if (typeof v !== 'string') return v
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?$/.exec(v)
  if (!m) return v
  if (m[1] === '0000-00-00') return null
  return `${m[1]}T${m[2]}${m[3] ?? ''}Z`
}

function placeholder(type) {
  return /INT|REAL|NUM|BOOL/i.test(type) ? 0 : ''
}

const ESCAPES = {
  0: '\0',
  b: '\b',
  n: '\n',
  r: '\r',
  t: '\t',
  Z: '\x1a',
  '\\': '\\',
  "'": "'",
  '"': '"',
}

/** 解析 SQL 字面量（字符串/NULL/数字/十六进制）。返回 { value, next } */
function parseValue(s, i) {
  const n = s.length
  while (i < n && /\s/.test(s[i])) i++
  // mysqldump 可能带 _binary 前缀
  if (s.startsWith('_binary', i)) {
    const j = i + '_binary'.length
    if (j < n && /\s/.test(s[j])) {
      i = j
      while (i < n && /\s/.test(s[i])) i++
    }
  }
  const ch = s[i]
  if (ch === "'" || ch === '"') {
    const quote = ch
    i++
    let out = ''
    while (i < n) {
      const c = s[i]
      if (c === '\\') {
        const e = s[i + 1]
        out += e in ESCAPES ? ESCAPES[e] : (e ?? '')
        i += 2
        continue
      }
      if (c === quote) {
        if (s[i + 1] === quote) {
          out += quote
          i += 2
          continue
        }
        i++
        break
      }
      out += c
      i++
    }
    return { value: out, next: i }
  }
  // NULL / 数字 / 0x... 等裸值
  let j = i
  while (j < n && s[j] !== ',' && s[j] !== ')' && !/\s/.test(s[j])) j++
  const raw = s.slice(i, j)
  if (/^null$/i.test(raw)) return { value: null, next: j }
  if (/^-?\d+$/.test(raw)) {
    const num = Number(raw)
    return { value: Number.isSafeInteger(num) ? num : raw, next: j }
  }
  if (/^-?\d+\.\d+([eE][+-]?\d+)?$/.test(raw)) return { value: Number(raw), next: j }
  return { value: raw, next: j }
}

/** 解析 VALUES 后面的所有元组，逐行回调（避免一次性把百万行都放进内存） */
function scanTuples(s, start, onRow) {
  const n = s.length
  let i = start
  for (;;) {
    while (i < n && /[\s,]/.test(s[i])) i++
    if (i >= n || s[i] === ';') break
    if (s[i] !== '(') break
    i++
    const row = []
    for (;;) {
      while (i < n && /\s/.test(s[i])) i++
      if (i < n && s[i] === ')') {
        i++
        break
      }
      const { value, next } = parseValue(s, i)
      row.push(value)
      i = next
      while (i < n && /\s/.test(s[i])) i++
      if (s[i] === ',') {
        i++
        continue
      }
      if (s[i] === ')') {
        i++
        break
      }
      // 防御：非法字符时跳出，防止死循环
      if (i >= n) break
      i++
    }
    onRow(row)
  }
}

// 源表结构（列顺序），用于不带列名的 INSERT INTO ... VALUES
const sourceColumns = new Map()
// 目标表结构/映射/预编译语句缓存
const tableCtx = new Map()
const rowCounts = new Map()
const warnings = []

function getDestInfo(srcTable) {
  const dst = TABLE_MAP[srcTable] ?? srcTable
  const cols = db.all(`PRAGMA table_info("${dst}")`)
  if (cols.length === 0) return null
  return { dst, cols }
}

function buildInsertCtx(srcTable, srcCols) {
  const info = getDestInfo(srcTable)
  if (!info) return null
  const { dst, cols: destCols } = info
  const rename = COLUMN_SOURCE[dst] ?? {}
  const consts = CONST_COL[dst] ?? {}
  const targets = []
  const present = new Set()
  for (const c of destCols) {
    if (Object.prototype.hasOwnProperty.call(consts, c.name)) {
      targets.push({ dest: c.name, value: consts[c.name] })
      present.add(c.name)
      continue
    }
    const from = rename[c.name] ?? c.name
    const idx = srcCols.indexOf(from)
    if (idx >= 0) {
      targets.push({ dest: c.name, srcIdx: idx })
      present.add(c.name)
    }
  }
  // 目标 NOT NULL 且无默认值、源里没有对应列 → 用常量或占位，否则插入会失败
  for (const c of destCols) {
    if (present.has(c.name) || c.pk) continue
    if (c.notnull && c.dflt_value === null) {
      targets.push({ dest: c.name, value: consts[c.name] ?? placeholder(c.type) })
      present.add(c.name)
    }
  }
  if (targets.length === 0) return null
  // limit 是 SQLite 保留字，所有列名统一加双引号
  const quoted = targets.map((t) => `"${t.dest}"`).join(',')
  const marks = targets.map(() => '?').join(',')
  const stmt = db.raw.prepare(`INSERT OR REPLACE INTO "${dst}" (${quoted}) VALUES (${marks})`)
  return { dst, targets, stmt }
}

function processInsert(srcTable, explicitCols, valuesPos, stmtText) {
  if (SKIP_SRC.test(srcTable)) return
  const srcCols = explicitCols ?? sourceColumns.get(srcTable)
  if (!srcCols || srcCols.length === 0) {
    warnings.push(`跳过 ${srcTable}: 缺少列定义（无 CREATE TABLE 也无列名）`)
    return
  }
  const info = getDestInfo(srcTable)
  if (!info) return // TS 版没有这张表
  const { dst } = info
  let ctx = tableCtx.get(dst)
  // 同一张表但 INSERT 显式列出不同列顺序时，需要重建映射
  const colsKey = srcCols.join(',')
  if (!ctx || ctx.srcColsKey !== colsKey) {
    const built = buildInsertCtx(srcTable, srcCols)
    if (!built) return
    ctx = { ...built, srcColsKey: colsKey }
    tableCtx.set(dst, ctx)
  }
  let count = 0
  db.raw.exec('BEGIN')
  try {
    scanTuples(stmtText, valuesPos, (row) => {
      if (row.length !== srcCols.length) {
        throw new Error(`${srcTable}: 行宽 ${row.length} 与列数 ${srcCols.length} 不一致`)
      }
      const values = ctx.targets.map((t) => {
        if (t.srcIdx === undefined) return t.value
        return toIso(row[t.srcIdx])
      })
      ctx.stmt.run(...values)
      count++
    })
    db.raw.exec('COMMIT')
  } catch (e) {
    db.raw.exec('ROLLBACK')
    throw e
  }
  rowCounts.set(dst, (rowCounts.get(dst) ?? 0) + count)
}

function processStatement(stmt) {
  const head = stmt.trimStart()
  const create = /^CREATE TABLE (?:IF NOT EXISTS )?(?:`[^`]+`\.)?`([^`]+)`/i.exec(head)
  if (create) {
    const table = create[1]
    const open = head.indexOf('(', head.indexOf(table))
    if (open < 0) return
    const body = head.slice(open + 1)
    const cols = []
    const re = /^\s*`([^`]+)`\s+/gm
    let m
    while ((m = re.exec(body))) cols.push(m[1])
    sourceColumns.set(table, cols)
    return
  }
  const ins = /^INSERT (?:IGNORE )?INTO (?:`[^`]+`\.)?`([^`]+)`\s*(?:\(([^)]*)\))?\s*VALUES\s*/i.exec(head)
  if (ins) {
    const table = ins[1]
    let cols
    if (ins[2]) {
      cols = [...ins[2].matchAll(/`([^`]+)`/g)].map((m) => m[1])
    }
    processInsert(table, cols, ins[0].length, head)
  }
}

async function main() {
  const isGz = /\.gz$/i.test(dumpPath)
  const raw = createReadStream(dumpPath)
  const input = isGz ? raw.pipe(createGunzip()) : raw
  input.on('error', (e) => {
    console.error(`读取失败: ${e.message}`)
    process.exit(1)
  })
  const rl = createInterface({ input, crlfDelay: Infinity })

  let buf = ''
  let currentKind = '' // 'create' | 'insert' | ''
  for await (const line of rl) {
    const t = line.trim()
    if (!buf) {
      if (!t || t.startsWith('--') || t.startsWith('#') || t.startsWith('/*')) continue
      if (/^CREATE TABLE\b/i.test(t)) currentKind = 'create'
      else if (/^INSERT\b/i.test(t)) currentKind = 'insert'
      else {
        // SET / DROP / LOCK / ALTER 等语句不关心（若跨行，它们不会以 CREATE/INSERT 开头）
        if (t.endsWith(';')) continue
        currentKind = 'other'
      }
    }
    buf += line + '\n'
    if (t.endsWith(';')) {
      if (currentKind === 'create' || currentKind === 'insert') {
        const stmt = buf.trim()
        buf = ''
        currentKind = ''
        processStatement(stmt)
      } else {
        buf = ''
        currentKind = ''
      }
      continue
    }
  }

  // 回填 redeem_codes.plan_name（dump 里该列可能不存在）
  db.raw.exec(`
    UPDATE redeem_codes
       SET plan_name = COALESCE((SELECT name FROM plans WHERE plans.id = redeem_codes.plan_id), plan_name)
     WHERE (plan_name IS NULL OR plan_name = '')
       AND EXISTS (SELECT 1 FROM plans WHERE plans.id = redeem_codes.plan_id)
  `)

  // 从调用历史反向重建 name_cache
  const recovered = new DbNameCache(db).recoverFromLogs()

  console.log(`\n迁移完成: ${dumpPath} → ${outPath}`)
  const lines = [...rowCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([dst, n]) => `${dst.padEnd(22)} ${String(n).padStart(8)} 行`)
  console.log(lines.join('\n') || '（没有迁移到任何行）')
  console.log(`name_cache 重建: book ${recovered.books} / chapter ${recovered.chapters}`)
  if (warnings.length) console.log(`\n警告:\n${[...new Set(warnings)].join('\n')}`)
  const integrity = db.raw.prepare('PRAGMA integrity_check').get()
  console.log(`integrity_check: ${JSON.stringify(integrity)}`)
}

try {
  await main()
} finally {
  db.close()
}
