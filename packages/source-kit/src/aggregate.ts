// 聚合搜索的形状helper（迁移-TS-1 §5.3 / 迁移-TS-2 §4.1）：sources 解析、按源打标后的合并与相关度排序。
// 编排（访问/额度/baseUrl/按源并发布）在 api/dispatch.ts；这里只放无 IO 的纯函数，便于单独用例覆盖。
import type { BookItem } from '@loomproxy/contract'

/** 聚合参数名：逗号分隔的数据源码 */
export const AGGREGATE_SOURCES_PARAM = 'sources'
/** 排序参数：缺省按关键词相关度；`source` 退回源顺序拼接 */
export const AGGREGATE_RANK_PARAM = 'rank'
/** 一次聚合最多打几个源的默认值（运行期由系统设置 aggregate_max_sources 热改） */
export const AGGREGATE_MAX_SOURCES = 8
/** 硬顶：设置项填得再大也不能把网关变成全站扇出器 */
export const AGGREGATE_MAX_SOURCES_CEILING = 64

/**
 * 解析 sources 参数并定出目标源列表（Go legado.AggregateTargets 同口径）。
 * 路由源永远排第一；其余按声明顺序追加、去空白、去重、忽略空项、超 max 截断。
 * max<=0 回落到默认值 AGGREGATE_MAX_SOURCES。
 */
export function aggregateTargets(routeSource: string, raw: unknown, max = 0): string[] {
  const limit = max <= 0 ? AGGREGATE_MAX_SOURCES : max
  const seen = new Set<string>()
  const out: string[] = []
  const add = (s: unknown): void => {
    if (typeof s !== 'string') return
    const v = s.trim()
    if (v === '' || seen.has(v) || out.length >= limit) return
    seen.add(v)
    out.push(v)
  }
  add(routeSource)
  if (typeof raw === 'string') {
    for (const part of raw.split(',')) add(part)
  }
  return out
}

/** 归一化匹配文本：小写、去首尾空白、内部连续空白压成单空格 */
function normalizeMatchText(s: string): string {
  return s.trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ')
}

/** 单字段与查询的匹配度（0..1）：完全匹配 > 前缀 > 包含（越靠前越高）> 分词覆盖率 */
function fieldMatchScore(field: string, q: string): number {
  const f = normalizeMatchText(field)
  if (f === '' || q === '') return 0
  if (f === q) return 1
  if (f.startsWith(q)) return 0.8
  const idx = f.indexOf(q)
  if (idx >= 0) return 0.5 * (1 - idx / f.length)
  const tokens = q.split(' ').filter(Boolean)
  if (tokens.length <= 1) return 0
  let hit = 0
  for (const tk of tokens) if (f.includes(tk)) hit++
  return hit === 0 ? 0 : (0.3 * hit) / tokens.length
}

/** 按关键词匹配度稳定排序（书名为主、作者加权 0.3）；同分保持合并时的源顺序 */
export function rankByRelevance(items: readonly unknown[], query: string): unknown[] {
  const q = normalizeMatchText(query)
  if (q === '' || items.length < 2) return [...items]
  const rows = items.map((item, i) => {
    let score = 0
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const m = item as Record<string, unknown>
      const name = typeof m['name'] === 'string' ? m['name'] : ''
      const author = typeof m['author'] === 'string' ? m['author'] : ''
      score = fieldMatchScore(name, q) + 0.3 * fieldMatchScore(author, q)
    }
    return { item, score, i }
  })
  rows.sort((a, b) => b.score - a.score || a.i - b.i)
  return rows.map((r) => r.item)
}

/**
 * 合并多个源的搜索结果成一个响应体。
 * 保住第一个成功结果自带的其它键；不做跨源去重；query 非空时按相关度稳定排序。
 */
export function mergeSearchResults(
  results: readonly unknown[],
  statuses: Record<string, string>,
  query: string,
): Record<string, unknown> {
  let merged: Record<string, unknown> | undefined
  let items: unknown[] = []
  for (const r of results) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue
    const env = r as Record<string, unknown>
    if (!merged) merged = { ...env }
    const list = env['bookList']
    if (Array.isArray(list)) items = items.concat(list)
  }
  const out: Record<string, unknown> = merged ?? {}
  if (query.trim() !== '') items = rankByRelevance(items, query)
  out['bookList'] = items
  if (Object.keys(statuses).length > 0) out['sources_status'] = statuses
  return out
}

/** 本次聚合的排序关键词：`rank=source` 明确退出排序；否则取首个非空搜索词 */
export function aggregateRankQuery(query: Record<string, unknown>): string {
  const rank = query[AGGREGATE_RANK_PARAM]
  if (typeof rank === 'string' && rank.trim().toLowerCase() === 'source') return ''
  for (const k of ['query', 'key', 'keyword', 'wd']) {
    const v = query[k]
    if (typeof v === 'string' && v.trim() !== '') return v.trim()
  }
  return ''
}

export type { BookItem }
