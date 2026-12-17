// 管理面 · 监控域：接口监控、报表、内容维度、公开榜。

import type { FastifyInstance } from 'fastify'
import { MEDIA, RANK_BOARDS, fail, isValidMedia, isValidSubjectDim, mediaLabel, ok, type RankBoard, type SubjectCoverageRow, type SubjectDim, type SubjectItem } from '@loomproxy/contract'
import { clampPage, clampPageSize } from '@loomproxy/kernel'
import { resolveIdentity } from '../auth.ts'
import { displayName, rankPublicSet, windowSince } from './shared.ts'
import type { AdminContext } from './shared.ts'
import { renderMonitorReport } from './monitor-report.ts'

const MONITOR_RANGES: Record<string, number> = {
  '1h': 3_600_000,
  '6h': 6 * 3_600_000,
  '24h': 24 * 3_600_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
}

function monitorRange(raw: string | undefined): { range: string; since: string } {
  const range = raw && (raw === 'all' || raw in MONITOR_RANGES) ? raw : '24h'
  if (range === 'all') return { range, since: '1970-01-01T00:00:00.000Z' }
  return { range, since: new Date(Date.now() - MONITOR_RANGES[range]!).toISOString() }
}

/** 最近 50 条调用（兼容旧 RecentCall 形状；老数据 #user_id 补真实用户名） */
function recentCalls(stores: AdminContext['stores']): Array<Record<string, unknown>> {
  const rawRecent = (stores.callLogs?.page({ page: 1, pageSize: 50 })?.list ?? []).slice(0, 50)
  const idNames = new Map<number, string>()
  for (const r of rawRecent) {
    const m = /^#(\d+)$/.exec(r.username)
    if (m) {
      const uid = Number(m[1])
      if (!idNames.has(uid)) {
        const u = stores.users?.byId(uid)
        if (u?.username) idNames.set(uid, u.username)
      }
    }
  }
  return rawRecent.map((r) => ({
    time: r.created_at,
    username: displayName(r.username, idNames),
    ip: r.ip || '',
    source: r.source,
    action: r.action,
    kind: r.source.startsWith('service:') ? 'service' : 'source',
    status: r.status,
    in_band_error: r.in_band_error,
    in_band_reason: r.in_band_reason,
    in_band_code: r.in_band_code,
    latency_ms: r.latency_ms,
    keyword: r.keyword,
    book_name: r.book_name,
    chapter_title: r.chapter_title,
    book_ident: r.book_ident,
    chapter_ident: r.chapter_ident,
    media: r.media_type,
    result_count: r.result_count,
  }))
}

export type MonitorItem = {
  source: string
  action: string
  kind: 'source' | 'service'
  resource: string
  resource_id: string
  resource_name: string
  action_name: string
  method: string
  path: string
  total: number
  success: number
  failed: number
  in_band_failed: number
  success_rate: number
  avg_latency_ms: number
  max_latency_ms: number
  lifetime: number
  last_called_at: string | null
}

export type MonitorKindSummary = {
  total: number
  success: number
  failed: number
  success_rate: number
  items: number
}

/** 汇总指定时间窗口内的数据源 + 服务接口调用（/admin/monitor 与 report.html 共用） */
function collectMonitor(deps: AdminContext, since: string) {
  const stores = deps.stores
  const win = stores.callLogs?.windowStats?.(since) ?? []
  const stats = (stores.callLogs as unknown as { stats?: () => Array<Record<string, unknown>> })?.stats?.() ?? []
  const num = (v: unknown) => Number(v ?? 0)
  const lifetimeByKey = new Map<string, number>()
  let lifetimeTotal = 0
  for (const r of stats) {
    const t = num(r['total'])
    lifetimeByKey.set(`${r['source']}/${r['action']}`, t)
    lifetimeTotal += t
  }
  const dataSources = (
    (deps.dataSources as unknown as { listAll?(): Array<{ name: string; display_name: string }> } | undefined)?.listAll?.()
    ?? (stores.dataSources as unknown as { listAll?(): Array<{ name: string; display_name: string }> } | undefined)?.listAll?.()
    ?? []
  )
  const dsNames = new Map(dataSources.map((d) => [d.name, d.display_name || d.name]))
  const serviceMeta = (source: string) => {
    if (!source.startsWith('service:')) return undefined
    const id = source.slice('service:'.length)
    const svc = deps.host?.getService(id)
    return { id, svc }
  }

  let total = 0, success = 0, totalLatency = 0, maxLatency = 0, inBandFailed = 0
  const byKind: Record<'source' | 'service', MonitorKindSummary> = {
    source: { total: 0, success: 0, failed: 0, success_rate: 0, items: 0 },
    service: { total: 0, success: 0, failed: 0, success_rate: 0, items: 0 },
  }
  const items: MonitorItem[] = win.map((r) => {
    total += r.total
    success += r.success
    totalLatency += r.total_latency_ms
    maxLatency = Math.max(maxLatency, r.max_latency_ms)
    inBandFailed += r.in_band_failed ?? 0
    const svc = serviceMeta(r.source)
    const kind: 'source' | 'service' = svc ? 'service' : 'source'
    const op = svc?.svc?.operations.find((o) => o.id === r.action)
    const resourceId = svc ? svc.id : r.source
    const resourceName = svc ? (svc.svc?.name ?? svc.id) : (dsNames.get(r.source) ?? r.source)
    const bucket = byKind[kind]
    bucket.total += r.total
    bucket.success += r.success
    bucket.failed += r.failed
    bucket.items += 1
    return {
      source: r.source,
      action: r.action,
      kind,
      resource: `${kind}:${resourceId}`,
      resource_id: resourceId,
      resource_name: resourceName,
      action_name: op?.display || r.action,
      method: op?.method ?? 'GET',
      path: op?.path ?? (kind === 'source' ? `/${r.source}/${r.action}` : ''),
      total: r.total,
      success: r.success,
      failed: r.failed,
      in_band_failed: r.in_band_failed ?? 0,
      success_rate: r.total > 0 ? (r.success / r.total) * 100 : 0,
      avg_latency_ms: r.total > 0 ? Math.round(r.total_latency_ms / r.total) : 0,
      max_latency_ms: r.max_latency_ms,
      lifetime: lifetimeByKey.get(`${r.source}/${r.action}`) ?? r.total,
      last_called_at: r.last_called_at || null,
    }
  })
  for (const b of Object.values(byKind)) {
    b.success_rate = b.total > 0 ? (b.success / b.total) * 100 : 0
  }
  const failed = total - success
  return {
    total,
    success,
    failed,
    in_band_failed: inBandFailed,
    success_rate: total > 0 ? (success / total) * 100 : 0,
    avg_latency_ms: total > 0 ? Math.round(totalLatency / total) : 0,
    max_latency_ms: maxLatency,
    lifetime_total: lifetimeTotal,
    by_kind: byKind,
    items,
  }
}

export function registerMonitorRoutes(app: FastifyInstance, deps: AdminContext): void {
  const { config, stores, guard, unavailable } = deps

  // ---- 监控 ----
  app.get('/admin/monitor', async (req, reply) => {
    if (!(await guard(req, reply))) return
    const qs = req.query as Record<string, string>
    const { range, since } = monitorRange(qs['range'])
    return ok({
      started_at: since,
      range,
      since,
      ...collectMonitor(deps, since),
      recent: recentCalls(stores),
      name_store_persistent: false,
    })
  })

  app.get('/admin/monitor/history', async (req, reply) => {
    if (!(await guard(req, reply))) return
    if (!stores.callLogs) return unavailable(reply, '调用明细存储未接')
    const q = req.query as Record<string, string>
    const kind = q['kind'] === 'source' || q['kind'] === 'service' ? q['kind'] : undefined
    const failed = q['failed'] === '1' || q['failed'] === 'true' ? true : q['failed'] === '0' || q['failed'] === 'false' ? false : undefined
    return ok(
      stores.callLogs.page({
        page: clampPage(q['page']),
        pageSize: clampPageSize(q['page_size']),
        ...(q['source'] ? { source: q['source'] } : {}),
        ...(q['action'] ? { action: q['action'] } : {}),
        ...(q['username'] ? { username: q['username'] } : {}),
        ...(q['plugin_version'] ? { pluginVersion: q['plugin_version'] } : {}),
        ...(q['in_band_code'] ? { inBandCode: q['in_band_code'] } : {}),
        ...(q['media_type'] ? { mediaType: q['media_type'] } : {}),
        ...(kind ? { kind } : {}),
        ...(failed !== undefined ? { failed } : {}),
        ...(q['keyword'] ? { keyword: q['keyword'] } : {}),
        ...(q['book_name'] ? { bookName: q['book_name'] } : {}),
        ...(q['chapter_title'] ? { chapterTitle: q['chapter_title'] } : {}),
      }),
    )
  })

  // 内容维度榜（管理端）：面板「监控 → 内容维度」读 `data.items` / `data.coverage` / `data.name_cache`。
  // 回裸数组会让整段（含覆盖率体检与缓存读数）一起空白——与「设置页空白」是同一族错。
  app.get('/admin/monitor/subjects', async (req, reply) => {
    if (!(await guard(req, reply))) return
    const q = req.query as Record<string, string>
    if (!stores.callLogs) return unavailable(reply, '调用明细存储未接')
    const dim = (q['dim'] ?? 'keyword').trim().toLowerCase()
    if (!isValidSubjectDim(dim)) {
      reply.code(400).send(fail(config.errorCode, 'dim 只接受 keyword/book/chapter/media'))
      return
    }
    // 天数收敛：越界回落 7，上限 365（与 Go 的 NormalizeDays 同口径）
    const rawDays = Math.trunc(Number(q['days'] ?? 7) || 7)
    const days = rawDays < 1 || rawDays > 365 ? 7 : rawDays
    const media = (q['media'] ?? '').trim()
    if (media && !isValidMedia(media)) {
      reply.code(400).send(fail(config.errorCode, 'media 不是合法媒介（novel/audio/comic/video）'))
      return
    }
    const source = (q['source'] ?? '').trim()
    const since = windowSince(config.tzOffsetHours, days)
    const items = stores.callLogs.subjects({ dim, since, ...(source ? { source } : {}), ...(media ? { media } : {}), limit: 50 })
    // 覆盖率统计失败不该让整页挂掉：榜本身还能看，失败由 coverage_error 如实说出来
    let coverage: SubjectCoverageRow[] = []
    let coverageError = false
    try {
      coverage = stores.callLogs.coverage({ since, ...(source ? { source } : {}) })
    } catch {
      coverageError = true
    }
    return ok({
      dim,
      days,
      from: since,
      items,
      coverage,
      coverage_error: coverageError,
      name_cache: stores.nameCache?.stats() ?? { books: 0, chapters: 0 },
    })
  })

  app.post('/admin/monitor/reset', async (req, reply) => {
    if (!(await guard(req, reply))) return
    stores.callLogs?.clear()
    return ok({})
  })

  // 服务端现出一份独立报表（内存渲染、不落盘）：概览、趋势、接口排行、内容维度都并进这里，
  // 运维可以整页导出/发人；面板「内容维度」标签退役后数据从这里看。
  app.get('/admin/monitor/report.html', async (req, reply) => {
    if (!(await guard(req, reply))) return
    const qs = req.query as Record<string, string>
    const rawDays = Math.trunc(Number(qs['days'] ?? 7) || 7)
    const days = rawDays === 1 || rawDays === 7 || rawDays === 30 ? rawDays : 7
    const since = windowSince(config.tzOffsetHours, days)
    const summary = collectMonitor(deps, since)
    const trend = (stores.callLogs as unknown as {
      trend?: (d: number) => Array<{ day: string; source: string; total: number; success: number; failed: number }>
    })?.trend?.(days) ?? []
    const subjects: Record<SubjectDim, SubjectItem[]> = {
      keyword: stores.callLogs?.subjects({ dim: 'keyword', since, limit: 8 }) ?? [],
      book: stores.callLogs?.subjects({ dim: 'book', since, limit: 8 }) ?? [],
      chapter: stores.callLogs?.subjects({ dim: 'chapter', since, limit: 8 }) ?? [],
      media: stores.callLogs?.subjects({ dim: 'media', since, limit: 8 }) ?? [],
    }
    const coverage = stores.callLogs?.coverage({ since }) ?? []
    const nameCache = stores.nameCache?.stats() ?? { books: 0, chapters: 0 }
    const html = renderMonitorReport({
      days,
      since,
      generatedAt: new Date().toISOString(),
      tzOffsetHours: config.tzOffsetHours,
      summary,
      trend,
      subjects,
      coverage,
      nameCache,
    })
    reply.header('content-type', 'text/html; charset=utf-8')
    return html
  })

  app.get('/admin/monitor/trend', async (req, reply) => {
    if (!(await guard(req, reply))) return
    const qs = req.query as Record<string, string>
    const days = Math.max(1, Number(qs['days'] ?? 7) || 7)
    const logs = stores.callLogs as unknown as { trend?: (d: number) => unknown[] }
    return ok(logs?.trend?.(days) ?? [])
  })
  app.post('/admin/monitor/backfill-subjects', async (req, reply) => {
    if (!(await guard(req, reply))) return
    const cache = stores.nameCache as unknown as { backfill?: () => { books: number; chapters: number } }
    if (!cache?.backfill) return unavailable(reply, '命名缓存未接')
    return ok(cache.backfill())
  })

  // ---- 公开榜（登录用户可读） ----
  // 形状与 Go 的 handlers/rank 一致：面板读 `data.boards[].rows[]` 与 `data.sources/medias`。
  // 只给名称/次数（阅读榜另带书目标识），**不给**时间与用户——明细是敏感数据，
  // 排障视角（成功率/耗时/来源）只在管理端那张榜上。
  app.get('/rank/boards', async (req, reply) => {
    const id = await resolveIdentity(req, config, deps.stores ?? {})
    if (id.userId === undefined) {
      reply.code(401).send(fail(401, '请先登录'))
      return
    }
    if (!stores.callLogs) return unavailable(reply, '调用明细存储未接')
    const q = req.query as Record<string, string>
    const isAdmin = id.roles.includes('admin')
    // 白名单留空 = 不对普通用户开放任何榜单；管理员始终能看（否则开关一关，自己也没法验证）
    const allow = isAdmin ? undefined : [...rankPublicSet(stores.settings)]
    if (allow !== undefined && allow.length === 0) {
      reply.code(403).send(fail(403, '榜单未开放'))
      return
    }
    const rawDays = Number(q['days'] ?? 7)
    const days = rawDays === 1 || rawDays === 7 || rawDays === 30 ? rawDays : 7
    let sourceFilter = (q['source'] ?? '').trim()
    // 候选源只取启用中的（下架一个源，下拉框里不该还留着它）
    let sources = (deps.dataSources?.listEnabled() ?? []).map((r) => ({ code: r.name, name: r.display_name }))
    if (sourceFilter) {
      if (!sources.some((o) => o.code === sourceFilter)) {
        reply.code(400).send(fail(400, 'source 不是启用中的数据源'))
        return
      }
      if (allow !== undefined && !allow.includes(sourceFilter)) {
        reply.code(403).send(fail(403, '该数据源的榜单未开放'))
        return
      }
    }
    const mediaFilter = (q['media'] ?? '').trim()
    if (mediaFilter && !isValidMedia(mediaFilter)) {
      reply.code(400).send(fail(400, 'media 不是合法媒介（novel/audio/comic/video）'))
      return
    }
    // 非管理员看到的候选也只剩被开放的源——列未开放的源本身就是信息
    if (allow !== undefined) sources = sources.filter((o) => allow.includes(o.code))

    const ttlSec = Math.max(0, config.rankCacheSec)
    const cacheKey = `${isAdmin ? 'all' : `pub:${[...(allow ?? [])].sort().join(',')}`}:${days}:${sourceFilter}:${mediaFilter}`
    let boards = ttlSec > 0 ? deps.boardsCache.get(cacheKey) : undefined
    if (!boards) {
      const since = windowSince(config.tzOffsetHours, days)
      boards = RANK_BOARDS.map((b): RankBoard => {
        const items: SubjectItem[] = stores.callLogs!.subjects({
          dim: b.dim,
          since,
          ...(sourceFilter ? { source: sourceFilter } : {}),
          ...(mediaFilter ? { media: mediaFilter } : {}),
          limit: 20,
          ...(allow !== undefined ? { allowSources: allow } : {}),
        })
        return {
          dim: b.dim,
          title: b.title,
          unit: b.unit,
          metric: b.metric,
          rows: items.filter((it) => it.name !== '').map((it) => ({
            name: it.name,
            total: it.total,
            ...(it.book_id ? { book_id: it.book_id } : {}),
          })),
        }
      })
      // 写不进缓存最坏只是"下次照样真算"；只缓存榜单行，不缓存 sources/medias（那是数据源表的当前态）
      if (ttlSec > 0) deps.boardsCache.set(cacheKey, boards)
    }
    return ok({
      days,
      boards,
      limit: 20,
      source: sourceFilter,
      sources,
      unrestricted: isAdmin,
      media: mediaFilter,
      medias: MEDIA.map((value) => ({ value, label: mediaLabel(value) })),
      cache_ttl_sec: ttlSec,
    })
  })
}
