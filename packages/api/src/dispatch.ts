// 数据面派发：/{source}/{action} → 注册表现取 → 链 → handler。
// 契约不变（迁移-TS-1 §5）；实现从"启动期逐条注册路由"改成"一个 catch-all 查表"，
// 于是新插件加载完立刻可用（迁移-TS-4 §5）。
import type { FastifyReply, FastifyRequest } from 'fastify'
import { ClientCanceled, isUpstreamError, newSubject, withholdContent } from '@loomproxy/contract'
import type { ActionName, Params, SourceMeta } from '@loomproxy/contract'
import type { Config, Logger, Upstream } from '@loomproxy/kernel'
import type { Pool } from '@loomproxy/pool'
import {
  Ledger,
  RateLimiter,
  accessMessage,
  billableOutcome,
  contentKeyOf,
  gateAuth,
  gateBlockedIP,
  gateQuota,
  gateRate,
  limitSpecOf,
  sourceAccessVerdict,
  type AccessReason,
} from '@loomproxy/gate'
import {
  AGGREGATE_MAX_SOURCES,
  AGGREGATE_MAX_SOURCES_CEILING,
  AGGREGATE_SOURCES_PARAM,
  aggregateRankQuery,
  aggregateTargets,
  createFetchFacade,
  mergeSearchResults,
  observeCall,
  stampSearchSource,
  type NameCachePort,
  type ObserveDecl,
  type RegisteredSource,
  type Handler,
} from '@loomproxy/source-kit'
import type {
  ApiKeyStore,
  CallLogStore,
  DataSourceStore,
  DbQuota,
  DbUsers,
  SessionStore,
  SettingsStore,
} from '@loomproxy/store'
import type { SourceHost } from '@loomproxy/source-host'
import { resolveIdentity, type Identity } from './auth.ts'
import { trackCall } from './calls.ts'
import { buildParams, declaredParams, missingRequired } from './params.ts'
import { scrubInBandMsg } from './scrub.ts'
import { resolveEffectivePolicy, type PolicyDeps } from './policy.ts'

export type DispatchDeps = {
  config: Config
  /**
   * 匿名（免费套餐）允许哪些源：真实实现读套餐配置；
   * 初始切片按全放行，与现网 `AUTH_ENABLED=false` 的默认行为一致。
   */
  freePlanAllows?: (source: string) => boolean
  logger: Logger
  upstream: Upstream
  host: SourceHost
  dataSources: DataSourceStore
  settings: SettingsStore
  ledger: Ledger
  limiter: RateLimiter
  /** 面板回退：路径不是任何数据源、且调用方是浏览器时，把 index.html 交给它（history 路由深层链接） */
  spaFallback?: (req: { url: string }, reply: import('fastify').FastifyReply) => Promise<void>
  /** 明细写入口：与平台其余部分同一条（出口 hook 记，不在 handler 里记） */
  callLogs?: CallLogStore
  /** 会话与账号密钥：有它们才做"撤销即刻失效/密钥认出归属" */
  sessions?: SessionStore
  apiKeys?: ApiKeyStore
  users?: DbUsers
  quota?: DbQuota
  /** 名称缓存（阅读记录的那一半：搜索/目录攒名字，正文按标识反查） */
  nameCache?: NameCachePort
  quotaExtra?: { rateSpecFor(planId: number | null, source: string, action: string): { intervalMs?: number; count?: number; windowMs?: number } }
  /** 平台源地址：聚合扇出对每个目标源各自解析 baseUrl（回落在源声明 baseUrl 时注入） */
  sourceConfigs?: { platform(): Record<string, string> }
  blockedIPs?: { isBlocked(ip: string): boolean }
  /** 池运行时（packages/pool）：源通过 ctx.pool(name) 取号 */
  pools?: { get(name: string): Pool | undefined }
}

function sanitizeMessage(msg: string): string {
  return msg.includes('://') ? '上游请求失败，请稍后重试' : msg
}

/** 同内容去重窗口（内存态；跨重启会重复扣一次，与 Go 版同取舍） */
class DedupeWindow {
  private readonly entries = new Map<string, number>()
  /** 窗口期内被挡下的扣减次数（进程累计，供面板「扣减冷却 挡/在记」读数） */
  private skippedCount = 0

  shouldCharge(key: string, nowMs: number, windowMs: number): boolean {
    if (windowMs <= 0) return true
    const last = this.entries.get(key)
    if (last !== undefined && nowMs - last < windowMs) {
      this.skippedCount++
      return false
    }
    this.entries.set(key, nowMs)
    return true
  }

  stats(enabled: boolean) {
    return { enabled, skipped: this.skippedCount, tracked: this.entries.size }
  }
}

const dedupeWindow = new DedupeWindow()

/** 聚合搜索单个目标源的墙钟上限：一个挂死源不能把整条聚合拖到下游自己超时 */
const AGGREGATE_TARGET_TIMEOUT_MS = 20_000

/** 每个源同时在飞的上限（跨请求共享）：排队而非拒绝，客户端走了就别替它等 */
class PerSourceGate {
  private readonly active = new Map<string, number>()
  private readonly waiters = new Map<string, Array<(release: () => void) => void>>()
  private readonly limit: () => number

  constructor(limit: () => number) {
    this.limit = limit
  }

  acquire(source: string, signal?: AbortSignal): Promise<() => void> {
    const max = Math.max(1, this.limit())
    const cur = this.active.get(source) ?? 0
    if (cur < max) {
      this.active.set(source, cur + 1)
      return Promise.resolve(() => this.release(source))
    }
    if (signal?.aborted) return Promise.reject(new ClientCanceled())
    return new Promise((resolve, reject) => {
      const queue = this.waiters.get(source) ?? []
      const grant = (release: () => void): void => {
        if (signal) signal.removeEventListener('abort', onAbort)
        resolve(release)
      }
      const onAbort = (): void => {
        const i = queue.indexOf(grant)
        if (i >= 0) queue.splice(i, 1)
        if (queue.length === 0) this.waiters.delete(source)
        reject(new ClientCanceled())
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      queue.push(grant)
      this.waiters.set(source, queue)
    })
  }

  private release(source: string): void {
    const queue = this.waiters.get(source)
    if (queue && queue.length > 0) {
      const next = queue.shift()!
      if (queue.length === 0) this.waiters.delete(source)
      next(() => this.release(source))
      return
    }
    const n = (this.active.get(source) ?? 1) - 1
    if (n <= 0) this.active.delete(source)
    else this.active.set(source, n)
  }
}

function platformBaseUrl(
  source: string,
  meta: SourceMeta,
  sourceConfigs: DispatchDeps['sourceConfigs'],
): string {
  if (meta.fixed_base_url) return ''
  return sourceConfigs?.platform()[source] ?? ''
}

export function createDispatcher(deps: DispatchDeps) {
  const policyDeps: PolicyDeps = {
    config: deps.config,
    host: deps.host,
    settings: deps.settings,
    ...(deps.quota ? { quota: deps.quota } : {}),
    ...(deps.quotaExtra ? { quotaExtra: deps.quotaExtra } : {}),
    dataSources: deps.dataSources as unknown as PolicyDeps['dataSources'],
  }
  const aggregateGate = new PerSourceGate(() => {
    const max = deps.config.aggregatePerSourceMax
    return max > 0 ? max : 4
  })

  const accessReasonFor = (
    targetSource: string,
    meta: SourceMeta | undefined,
    identity: Identity,
    user: { plan_id: number | null } | undefined,
  ): AccessReason =>
    sourceAccessVerdict({
      meta,
      enabled: deps.dataSources.get(targetSource)?.status === 1,
      caller:
        identity.userId !== undefined
          ? {
              kind: 'user',
              isAdmin: identity.roles.includes('admin'),
              hasPlan: user?.plan_id != null,
              granted: user?.plan_id != null && (deps.quota ? deps.quota.hasGrant(user.plan_id, targetSource) : false),
            }
          : { kind: 'anonymous', freePlanAllows: (deps.freePlanAllows ?? (() => false))(targetSource) },
    })

  const aggregateMaxSourcesNow = (): number => {
    const n = deps.settings.getInt('aggregate_max_sources', AGGREGATE_MAX_SOURCES)
    if (n <= 0) return AGGREGATE_MAX_SOURCES
    return Math.min(n, AGGREGATE_MAX_SOURCES_CEILING)
  }

  /** kind 首项用的中文名：优先数据源显示名（管理员改过的），否则插件声明 display */
  const sourceLabelOf = (targetSource: string, entry: RegisteredSource): string => {
    const display = deps.dataSources.get(targetSource)?.display_name?.trim()
    return display || entry.meta.display || targetSource
  }

  const invokeSource = async (
    targetSource: string,
    action: ActionName,
    entry: RegisteredSource,
    handler: Handler,
    params: Params,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const fetch = createFetchFacade(deps.upstream, { source: targetSource, action })
    const ctx = {
      source: targetSource,
      action,
      params,
      signal,
      fetch,
      settings: deps.host.settingsReader(),
      ...(deps.pools
        ? {
            pool: (name: string) => {
              const pool = deps.pools?.get(name)
              if (!pool) throw new Error(`池 ${name} 未登记`)
              return pool
            },
          }
        : {}),
    }
    return entry.invoke ? await entry.invoke(action, params) : await handler(ctx)
  }

  type AggregateOutcome = { name: string; status: string; result?: unknown; error?: unknown }

  async function runAggregateSearch(args: {
    query: Record<string, unknown>
    routeSource: string
    action: ActionName
    routeEntry: RegisteredSource
    routeHandler: Handler
    routeParams: Params
    identity: Identity
    user: { id: number; username: string; plan_id: number | null } | undefined
    parentSignal: AbortSignal
  }): Promise<unknown> {
    const { query, routeSource, action, routeEntry, routeHandler, routeParams, identity, user, parentSignal } = args
    const targets = aggregateTargets(routeSource, query[AGGREGATE_SOURCES_PARAM], aggregateMaxSourcesNow())
    const rankQuery = aggregateRankQuery(query)

    const runTarget = async (name: string): Promise<AggregateOutcome> => {
      const isRoute = name === routeSource
      let release: (() => void) | undefined
      try {
        release = await aggregateGate.acquire(name, parentSignal)
      } catch {
        return { name, status: 'canceled' }
      }
      try {
        let entry: RegisteredSource
        let handler: Handler
        let params: Params
        let cost = 0
        let chargeUser: { id: number; username: string } | undefined
        if (isRoute) {
          entry = routeEntry
          handler = routeHandler
          params = routeParams
        } else {
          const ds = deps.dataSources.get(name)
          if (!ds) return { name, status: 'not_found' }
          const reg = deps.host.registryRef.get(name)
          if (!reg) return { name, status: 'handler_missing' }
          const reason = accessReasonFor(name, reg.meta, identity, user)
          if (reason !== '') return { name, status: reason }
          const resolved = deps.host.registryRef.resolve(name, action)
          if (!resolved) return { name, status: 'handler_missing' }
          entry = resolved.entry
          handler = resolved.handler

          const quota = deps.quota
          const costRow = quota?.costOf(name, action)
          if (costRow && costRow.status !== 1) return { name, status: 'disabled' }
          cost = costRow ? costRow.cost : 0
          if (user && quota && cost > 0) {
            const limit = quota.effectiveLimit(user.id, user.plan_id, name)
            if (limit >= 0) {
              const since = quota.startOfWindow(user.id, deps.config.tzOffsetHours)
              const used = quota.usedSince(user.id, name, since)
              if (used + cost > limit) return { name, status: 'limit_exceeded' }
            }
            chargeUser = { id: user.id, username: user.username }
          }

          const declared = declaredParams(entry.params, action)
          const baseUrl = platformBaseUrl(name, entry.meta, deps.sourceConfigs)
          params = buildParams(declared, query, {
            ...(identity.userId !== undefined ? { uid: identity.userId } : {}),
            ...(baseUrl ? { baseUrl } : {}),
          })
          if (missingRequired(entry.meta, action, params).length > 0) {
            return { name, status: 'missing_params' }
          }
        }

        const targetAc = new AbortController()
        const onParentAbort = (): void => targetAc.abort(parentSignal.reason)
        const timer = setTimeout(() => targetAc.abort(new Error('聚合目标源超时')), AGGREGATE_TARGET_TIMEOUT_MS)
        if (parentSignal.aborted) targetAc.abort(parentSignal.reason)
        else parentSignal.addEventListener('abort', onParentAbort, { once: true })
        if (!isRoute) deps.host.begin(name)
        const label = sourceLabelOf(name, entry)
        try {
          const raw = await invokeSource(name, action, entry, handler, params, targetAc.signal)
          // 扇出目标各扣一次；入口源已由主链在出口扣，不重复扣
          if (!isRoute && chargeUser && deps.quota && cost > 0) {
            const k = `${chargeUser.id}:${name}:${action}:${contentKeyOf(action, params)}`
            if (dedupeWindow.shouldCharge(k, Date.now(), deps.config.billingDedupeSec * 1000)) {
              deps.quota.appendUsage({
                user_id: chargeUser.id,
                username: chargeUser.username,
                group_code: name,
                action,
                cost,
              })
            }
          }
          return { name, status: 'ok', result: stampSearchSource(raw, name, label) }
        } catch (e) {
          const status = isUpstreamError(e) || targetAc.signal.aborted ? 'upstream_failed' : 'internal_failure'
          deps.logger.error(`聚合目标 ${name}/${action} 失败: ${e instanceof Error ? e.message : String(e)}`)
          return { name, status, error: e }
        } finally {
          clearTimeout(timer)
          parentSignal.removeEventListener('abort', onParentAbort)
          if (!isRoute) deps.host.end(name)
        }
      } finally {
        release?.()
      }
    }

    const outcomes = await Promise.all(targets.map(runTarget))
    const statusMap: Record<string, string> = {}
    const merged: unknown[] = []
    for (const o of outcomes) {
      statusMap[o.name] = o.status
      if (o.status === 'ok' && o.result !== undefined && o.result !== null) merged.push(o.result)
    }
    if (merged.length > 0) {
      if (merged.length < targets.length) {
        deps.logger.debug(`聚合搜索部分目标未取到结果: route=${routeSource} action=${action} 明细=${JSON.stringify(statusMap)}`)
      }
      return mergeSearchResults(merged, statusMap, rankQuery)
    }
    deps.logger.debug(`聚合搜索全部目标未返回结果: route=${routeSource} action=${action} 明细=${JSON.stringify(statusMap)}`)
    const routeFail = outcomes.find((o) => o.name === routeSource && o.error !== undefined)
    if (routeFail) throw routeFail.error
    if (outcomes.some((o) => o.error !== undefined)) throw new Error('聚合搜索的全部目标源均未返回结果')
    return mergeSearchResults([], statusMap, rankQuery)
  }

  return async function dispatch(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { source, action } = req.params as { source: string; action: string }
    const resolved = deps.host.registryRef.resolve(source, action as ActionName)
    if (!resolved) {
      // 面板用 history 路由，深层链接（如 /admin/plugins）也是两段路径，与 /{source}/{action} 同形。
      // 靠**归属**区分：不是已登记的源，且调用方是浏览器（Accept 含 text/html）→ 回面板；
      // 其它（API 客户端 / curl）照旧 404 JSON —— 下游契约不变。
      const wantsHtml = String(req.headers['accept'] ?? '').includes('text/html')
      if (wantsHtml && deps.spaFallback && !deps.host.registryRef.get(source)) {
        await deps.spaFallback(req, reply)
        return
      }
      reply.code(404).send({ code: 404, msg: 'not found' })
      return
    }
    const { entry, handler } = resolved
    // 黑名单在数据面入口就拦（登录/注册那边同一张表，见 routes-auth）
    const blocked = gateBlockedIP(deps.blockedIPs?.isBlocked(req.ip) ?? false)
    if (!blocked.ok) {
      reply.code(blocked.status).send({ code: deps.config.errorCode, msg: blocked.msg })
      return
    }
    const identity = await resolveIdentity(req, deps.config, {
      ...(deps.sessions ? { sessions: deps.sessions } : {}),
      ...(deps.apiKeys ? { apiKeys: deps.apiKeys } : {}),
      ...(deps.users ? { users: deps.users } : {}),
    })
    // 明细的请求级上下文：出口 hook 用它记账（含 400/403/429/5xx，与 Go 的 monitor 同口径）
    const subject = newSubject()
    trackCall(req, {
      source,
      action,
      params: {},
      username: identity.username ?? (identity.userId !== undefined ? `#${identity.userId}` : 'anonymous'),
      ip: req.ip,
      startedAt: Date.now(),
      pluginVersion: entry.version,
      subject,
    })

    // 在飞计数：换代要等这一代身上的请求走完（迁移-TS-4 §4）
    deps.host.begin(source)
    const ac = new AbortController()
    req.raw.once('close', () => ac.abort())
    try {
      const declared = declaredParams(entry.params, action)
      const baseUrl = platformBaseUrl(source, entry.meta, deps.sourceConfigs)
      const params = buildParams(declared, req.query as Record<string, unknown>, {
        ...(identity.userId !== undefined ? { uid: identity.userId } : {}),
        ...(baseUrl ? { baseUrl } : {}),
      })

      trackCall(req, {
        source,
        action,
        params,
        username: identity.username ?? (identity.userId !== undefined ? `#${identity.userId}` : 'anonymous'),
        ip: req.ip,
        startedAt: Date.now(),
        pluginVersion: entry.version,
        subject,
      })

      // 350：必填参数（缺 → 400，不让源返回带内错误正文）
      const missing = missingRequired(entry.meta, action, params)
      if (missing.length > 0) {
        reply.code(400).send({ code: deps.config.errorCode, msg: `缺少必填参数：${missing.join(',')}` })
        return
      }

      // 维护模式：数据面一律 503，管理员除外（设置项 maintenance_mode，热读）
    if (deps.settings.getBool('maintenance_mode', false) && !identity.roles.includes('admin')) {
      reply.code(503).send({ code: deps.config.errorCode, msg: '系统维护中，请稍后再试' })
      return
    }

    // 身份与留存同意位：**必须早于访问判定**（判定要读 plan_id / 角色 / 同意位）
    const user = identity.userId !== undefined ? deps.users?.byId(identity.userId) : undefined
    // 留存同意位（隐私协议的实现点）：匿名/env 键没有用户对象，按默认档（同意）走
    const withheld = user ? !user.content_consent : false

    // 鉴权闸（Go 的 apiauth 中间件同语义）：AUTH_ENABLED=true 时数据面必须带凭证，
    // 白名单路径（AUTH_WHITELIST，默认 /,/data,/auth/register,/auth/login,/panel）除外。
    // AUTH_ENABLED=false 不拦——那是"可选鉴权"，不是"忘了配"。文案与 Go 逐字一致：
    // 调用方要能分清"没带"与"带了但无效"。
    const pathOnly = (req.url.split('?')[0] ?? '') as string
    const whitelisted = deps.config.authWhitelist.some(
      (w) => w !== '' && (pathOnly === w || pathOnly.startsWith(`${w}/`)),
    )
    const hasCredential = identity.userId !== undefined || identity.envKey === true
    const opId = `source.${source}.${action}`
    const policy = resolveEffectivePolicy(policyDeps, opId)
    const auth = gateAuth({
      // 管理面显式改了该操作的鉴权模式时按 canonical 规则生效；否则保留旧源兼容口径
      profile: policy?.auth.origin === 'operation' ? 'canonical' : 'legacy-source',
      authMode: policy?.auth.mode ?? (deps.config.authEnabled ? 'credential' : 'none'),
      authEnabled: deps.config.authEnabled,
      whitelisted,
      hasCredential,
      ...(identity.userId !== undefined ? { userId: identity.userId } : {}),
      envKey: identity.envKey,
      roles: identity.roles,
    })
    if (!auth.ok) {
      reply.code(auth.status).send({ code: deps.config.errorCode, msg: auth.msg })
      return
    }

    // 400：访问判定（源存在 → 启用 → 匿名免费档 → 管理员 → 套餐授权）
      const reason = accessReasonFor(source, entry.meta, identity, user)
      if (reason !== '') {
        const code = reason === 'not_found' ? 404 : reason === 'need_login' ? 401 : 403
        reply.code(code).send({ code: deps.config.errorCode, msg: accessMessage(reason) })
        return
      }

      // 500：额度预检（每次现取成本与生效额度：面板改完立刻生效）
      const quota = deps.quota
      const costRow = quota?.costOf(source, action)
      const cost = costRow && costRow.status === 1 ? costRow.cost : 0
      const opDisabled = costRow ? costRow.status !== 1 : false
      if (opDisabled) {
        reply.code(503).send({ code: deps.config.errorCode, msg: '接口已禁用' })
        return
      }
      const since = user && quota ? quota.startOfWindow(user.id, deps.config.tzOffsetHours) : ''
      if (user && quota && cost > 0) {
        const limit = quota.effectiveLimit(user.id, user.plan_id, source)
        const used = quota.usedSince(user.id, source, since)
        const q = gateQuota({ profile: 'legacy-source', cost, limit, used, resourceLabel: source })
        if (!q.ok) {
          reply.code(q.status).send({ code: deps.config.errorCode, msg: q.msg })
          return
        }
      }

      // 600：限流（IP 与用户双维度，两者都放行才放行）——与 Go gate/ratelimit.go 同口径：
      // · 生效规则来自 rateSpecFor（套餐覆盖 → 全局成本行），每次现取，改完立刻生效；
      // · 规则为空 = 不限（limit_count/interval 都为 0）→ 两个维度都直接放行；
      // · IP 与用户用**同一个 spec**（不是各自硬编码），限流口径是窗口计数，不是匀速回填。
      const spec = deps.quotaExtra?.rateSpecFor(user?.plan_id ?? null, source, action) ?? {}
      const limitSpec = limitSpecOf(spec)
      if (limitSpec) {
        const userKey = identity.userId !== undefined ? `u:${identity.userId}` : 'u:anon'
        const rate = gateRate(
          deps.limiter,
          [`ip:${req.ip}:${source}:${action}`, `${userKey}:${source}:${action}`],
          limitSpec,
          'legacy-source',
        )
        if (!rate.ok) {
          reply.code(rate.status).send({ code: deps.config.errorCode, msg: rate.msg })
          return
        }
      }

      const started = Date.now()
      const aggregated =
        action === 'search' &&
        typeof (req.query as Record<string, unknown>)[AGGREGATE_SOURCES_PARAM] === 'string' &&
        ((req.query as Record<string, unknown>)[AGGREGATE_SOURCES_PARAM] as string) !== ''
      let result: unknown
      try {
        result = aggregated
          ? await runAggregateSearch({
              query: req.query as Record<string, unknown>,
              routeSource: source,
              action: action as ActionName,
              routeEntry: entry,
              routeHandler: handler,
              routeParams: params,
              identity,
              user,
              parentSignal: ac.signal,
            })
          : await invokeSource(source, action as ActionName, entry, handler, params, ac.signal)

      } catch (e) {
        // 客户端取消：出口静默（对应 Go 的 context.Canceled 分支），不写响应体
        if (e instanceof ClientCanceled || ac.signal.aborted) {
          reply.raw.destroy()
          return
        }
        if (isUpstreamError(e)) {
          const status = e.statusCode === 0 ? 502 : e.statusCode === 504 ? 504 : 502
          reply.code(status).send({ code: deps.config.errorCode, msg: sanitizeMessage(e.message) })
          return
        }
        deps.logger.error(`${source}/${action} 失败: ${e instanceof Error ? e.message : String(e)}`)
        reply.code(500).send({ code: deps.config.errorCode, msg: '数据源处理失败' })
        return
      }

      // 出口三处改写，顺序固定：观测 → 打标 → 带内脱敏
      // 观测要把源声明一起带上：单媒介源（如 fq_novel 声明 media_type=novel）的搜索响应里
      // 没有 bookTypeCode，不把声明当兜底就永远落成"未判定"（面板筛选/覆盖率全跟着错）。
      // 名称缓存与留存同意位也在这里交给观测：攒名字、按标识回填书名/章节名（「阅读记录」），
      // 关掉留存的用户则连缓存写口一起跳过（Go 的 ObserveCall 同口径）。
      const decl: ObserveDecl = {
        ...(entry.meta.media_type ? { media: entry.meta.media_type } : {}),
        ...(entry.meta.search_tabs ? { searchTabs: entry.meta.search_tabs } : {}),
      }
      observeCall(source, params, result, subject, {
        decl,
        ...(deps.nameCache ? { nameCache: deps.nameCache } : {}),
        withheld,
      })
      // 留存闸的最后一道：内容维度写进明细之前就抹掉，此后进程外没有任何一份副本
      // （不是"先落库、展示时再遮"）。in_band_* 保留：它说的是这次请求成没成。
      if (withheld) Object.assign(subject, withholdContent(subject))
      // 聚合结果在扇出时已按各自源打标，这里不能再拿路由源覆盖
      if (action === 'search' && !aggregated) result = stampSearchSource(result, source, sourceLabelOf(source, entry))
      result = scrubInBandMsg(result)

      // 计费入账：成功且非带内失败才扣（去重窗口挡住"客户端超时重试"重复扣费）
      if (user && quota && billableOutcome({ success: true, inBandError: subject.in_band_error, cost })) {
        const k = `${user.id}:${source}:${action}:${contentKeyOf(action, params)}`
        if (dedupeWindow.shouldCharge(k, Date.now(), deps.config.billingDedupeSec * 1000)) {
          quota.appendUsage({ user_id: user.id, username: user.username, group_code: source, action, cost })
        }
      } else if (identity.userId !== undefined) {
        deps.ledger.charge(identity.userId, source, action, contentKeyOf(action, params), 1, deps.config.billingDedupeSec * 1000)
      }
      deps.logger.debug(`${source}/${action} ${Date.now() - started}ms inband=${subject.in_band_error}`)

      // 数据面是裸对象，不加 code/msg
      reply.code(200).send(result)
    } finally {
      deps.host.end(source)
    }
  }
}

/** 进程级去重冷却读数（面板总览用）：DB 路径与内存账本路径各记各的，相加后展示 */
export function dedupeReadout(ledger: Ledger, enabled: boolean) {
  const a = ledger.dedupeStats(enabled)
  const b = dedupeWindow.stats(enabled)
  return { enabled, skipped: a.skipped + b.skipped, tracked: a.tracked + b.tracked }
}
