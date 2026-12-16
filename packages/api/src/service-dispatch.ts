// 统一网关入口：动态服务路由表 → 源数据面 /:source/:action → 面板回退/404。
// 服务路由表是快照（每次请求现取），换代/卸载后新请求立刻走新表，在飞请求继续用它拿到的那一代。
import type { FastifyReply, FastifyRequest } from 'fastify'
import {
  ClientCanceled,
  UpstreamError,
  isUpstreamError,
  newSubject,
  ok,
  fail,
  scrubQuery,
  type Params,
} from '@loomproxy/contract'
import type { Config, Logger, Upstream } from '@loomproxy/kernel'
import { RateLimiter, billableOutcome, gateAuth, gateBlockedIP, gateQuota, gateRate } from '@loomproxy/gate'
import { createFetchFacade } from '@loomproxy/source-kit'
import type {
  ApiKeyStore,
  CallLogStore,
  DataSourceStore,
  DbQuota,
  DbQuotaExtra,
  DbUsers,
  SessionStore,
  SettingsStore,
} from '@loomproxy/store'
import type { SourceHost } from '@loomproxy/source-host'
import { parseServiceManifest } from '@loomproxy/source-host'
import { resolveIdentity } from './auth.ts'
import { trackCall } from './calls.ts'
import {
  listOperationViews,
  resolveEffectivePolicy,
  type PolicyDeps,
} from './policy.ts'
import type { LegacyCommentService } from './legacy-comment.ts'

export type ServiceGatewayDeps = {
  config: Config
  logger: Logger
  upstream: Upstream
  host: SourceHost
  settings: SettingsStore
  dataSources: DataSourceStore
  limiter: RateLimiter
  quota?: DbQuota
  quotaExtra?: DbQuotaExtra
  callLogs?: CallLogStore
  sessions?: SessionStore
  apiKeys?: ApiKeyStore
  users?: DbUsers
  blockedIPs?: { isBlocked(ip: string): boolean }
  /** 两段 GET 交给源数据面派发（保留旧的 /:source/:action 契约） */
  sourceDispatch: (req: FastifyRequest, reply: FastifyReply) => Promise<void>
  spaFallback: (req: { url: string }, reply: FastifyReply) => Promise<void>
}

function sanitize(msg: string): string {
  const cleaned = scrubQuery(msg)
  return cleaned.includes('://') ? '上游请求失败，请稍后重试' : cleaned
}

function failReply(reply: FastifyReply, status: number, code: number, msg: string): void {
  reply.code(status).send(fail(code, msg))
}

function queryKey(query: Record<string, unknown>): string {
  const keys = Object.keys(query).sort()
  return keys.map((k) => `${k}=${String(query[k] ?? '')}`).join('&')
}

/** 统一结果判定：带内错误（HTTP 成功但业务失败）不计费 */
function detectInBand(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false
  const r = result as Record<string, unknown>
  if (r['in_band_error'] === true || r['inBandError'] === true) return true
  if (r['contentType'] === 'error') return true
  const data = r['data']
  if (data && typeof data === 'object' && (data as Record<string, unknown>)['in_band_error'] === true) return true
  return false
}

/** 服务计费去重窗口（键来自操作 + 参数，跨重启重复扣一次与源同一取舍） */
const serviceDedupe = new Map<string, number>()
function shouldCharge(key: string, nowMs: number, windowMs: number): boolean {
  if (windowMs <= 0) return true
  const last = serviceDedupe.get(key)
  if (last !== undefined && nowMs - last < windowMs) return false
  serviceDedupe.set(key, nowMs)
  return true
}

export function createGatewayHandler(deps: ServiceGatewayDeps) {
  const policyDeps: PolicyDeps = {
    config: deps.config,
    host: deps.host,
    settings: deps.settings,
    ...(deps.quota ? { quota: deps.quota } : {}),
    ...(deps.quotaExtra ? { quotaExtra: deps.quotaExtra } : {}),
    dataSources: deps.dataSources,
  }

  return async function gateway(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const method = req.method.toUpperCase()
    const path = (req.url.split('?')[0] ?? '/') as string
    const snapshot = deps.host.routeTable()
    const hit = snapshot.match(method, path)

    if (hit) {
      const { service, operation } = hit
      const resourceLabel = `service:${service.id}`
      const opId = `service.${service.id}.${operation.id}`
      deps.host.beginService(service.id)
      const ac = new AbortController()
      req.raw.once('close', () => ac.abort())
      try {
        const identity = await resolveIdentity(req, deps.config, {
          ...(deps.sessions ? { sessions: deps.sessions } : {}),
          ...(deps.apiKeys ? { apiKeys: deps.apiKeys } : {}),
          ...(deps.users ? { users: deps.users } : {}),
        })
        const query = (req.query ?? {}) as Record<string, string>
        const subject = newSubject()
        const username = identity.username ?? (identity.userId !== undefined ? `#${identity.userId}` : 'anonymous')
        trackCall(req, {
          source: resourceLabel,
          action: operation.id,
          params: query as Params,
          username,
          ip: req.ip,
          startedAt: Date.now(),
          pluginVersion: service.version,
          subject,
        })

        const policy = resolveEffectivePolicy(policyDeps, opId)
        const profile = policy?.profile ?? operation.profile ?? 'canonical'
        const legacy = profile === 'legacy-comment'

        // ① 资源/扩展包状态（缺包 404 在路由表就落空；禁用/未就绪按兼容档给 501 或 503）
        if (service.state === 'failed') {
          if (legacy) failReply(reply, 501, deps.config.errorCode, service.lastError ?? '评论服务未装配')
          else failReply(reply, 503, deps.config.errorCode, '服务加载失败')
          return
        }
        if (service.state === 'disabled') {
          if (legacy) failReply(reply, 501, deps.config.errorCode, '评论服务已在系统设置中关闭')
          else failReply(reply, 503, deps.config.errorCode, '服务已禁用')
          return
        }
        if (!service.ready || service.state === 'unready') {
          const diag = service.diagnostics as { message?: string } | undefined
          if (legacy) failReply(reply, 501, deps.config.errorCode, diag?.message ?? '评论服务未装配（缺少番茄协议树）')
          else failReply(reply, 503, deps.config.errorCode, '服务未就绪')
          return
        }
        if (!policy || !policy.enabled) {
          if (legacy) failReply(reply, 501, deps.config.errorCode, '评论服务已在系统设置中关闭')
          else failReply(reply, 503, deps.config.errorCode, '接口已禁用')
          return
        }

        // ② IP 黑名单（统一入口闸）
        const blocked = gateBlockedIP(deps.blockedIPs?.isBlocked(req.ip) ?? false)
        if (!blocked.ok) {
          failReply(reply, blocked.status, deps.config.errorCode, blocked.msg)
          return
        }

        // ③ 鉴权（按 profile 保留旧口径；canonical 按平台策略 auth_mode）
        const whitelisted = deps.config.authWhitelist.some(
          (w) => w !== '' && (path === w || path.startsWith(`${w}/`)),
        )
        const hasCredential = identity.userId !== undefined || identity.envKey === true
        const auth = gateAuth({
          profile,
          authMode: policy.auth.mode,
          authEnabled: deps.config.authEnabled,
          whitelisted,
          hasCredential,
          ...(identity.userId !== undefined ? { userId: identity.userId } : {}),
          envKey: identity.envKey,
          roles: identity.roles,
        })
        if (!auth.ok) {
          failReply(reply, auth.status, auth.status === 401 && legacy ? 401 : deps.config.errorCode, auth.msg)
          return
        }

        // ④ 限流（IP 与用户双维度；legacy-comment 保留单 IP 键与旧窗口）
        const rateSpec =
          policy.rate.mode === 'window'
            ? { count: policy.rate.count, windowMs: policy.rate.window_ms }
            : policy.rate.mode === 'interval'
              ? { intervalMs: policy.rate.interval_ms }
              : undefined
        const rateKeys = legacy
          ? [`ip:${req.ip}:${service.id}:${operation.id}`]
          : [
              `ip:${req.ip}:${service.id}:${operation.id}`,
              `${identity.userId !== undefined ? `u:${identity.userId}` : 'u:anon'}:${service.id}:${operation.id}`,
            ]
        const rate = gateRate(deps.limiter, rateKeys, rateSpec, profile)
        if (!rate.ok) {
          failReply(reply, rate.status, deps.config.errorCode, rate.msg)
          return
        }

        // ⑤ 额度预检
        const user = identity.userId !== undefined ? deps.users?.byId(identity.userId) : undefined
        const cost = policy.cost.value
        const group = `service:${service.id}`
        if (user && deps.quota && cost > 0) {
          const since = deps.quota.startOfWindow(user.id, deps.config.tzOffsetHours)
          // 服务限额按 scope=service、target=服务 id 查套餐授权/覆盖；用量仍按成本组 service:<id> 汇总
          const limit = deps.quota.effectiveLimitScope(user.id, user.plan_id, 'service', service.id)
          const used = deps.quota.usedSince(user.id, group, since)
          const q = gateQuota({ profile, cost, limit, used, resourceLabel: group })
          if (!q.ok) {
            failReply(reply, q.status, deps.config.errorCode, q.msg)
            return
          }
        }

        // ⑥ 必填参数（manifest 声明；评论包在处理器内保留旧文案）
        const missing = operation.required.filter((k) => {
          const v = query[k] ?? hit.params[k]
          return v === undefined || v === ''
        })
        if (missing.length > 0) {
          failReply(reply, 400, deps.config.errorCode, `缺少必填参数：${missing.join(',')}`)
          return
        }

        const handler = service.handlers[operation.id]
        if (typeof handler !== 'function') {
          if (legacy) failReply(reply, 501, deps.config.errorCode, '评论服务未装配')
          else failReply(reply, 503, deps.config.errorCode, '服务未就绪')
          return
        }

        let result: unknown
        try {
          result = await handler({
            service: service.id,
            operation: operation.id,
            method,
            path,
            query,
            params: hit.params,
            headers: req.headers as Record<string, string | string[] | undefined>,
            body: req.body,
            ip: req.ip,
            ...(identity.userId !== undefined ? { userId: identity.userId } : {}),
            ...(identity.username !== undefined ? { username: identity.username } : {}),
            roles: identity.roles,
            settings: deps.host.settingsReader(),
            fetchFor: (action?: string, scope?: string) =>
              createFetchFacade(deps.upstream, {
                source: scope ?? `service.${service.id}`,
                action: action ?? 'call',
              }),
            logger: deps.logger,
          })
        } catch (e) {
          if (e instanceof ClientCanceled || ac.signal.aborted) {
            reply.raw.destroy()
            return
          }
          if (isUpstreamError(e)) {
            const status = e.statusCode === 504 ? 504 : 502
            failReply(reply, status, deps.config.errorCode, sanitize(e.message))
            return
          }
          const statusCode = (e as { statusCode?: number } | undefined)?.statusCode
          if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
            const raw = e instanceof Error ? e.message : String(e)
            failReply(reply, statusCode, statusCode === 401 ? 401 : deps.config.errorCode, sanitize(raw))
            return
          }
          deps.logger.error(`${opId} 失败: ${e instanceof Error ? e.message : String(e)}`)
          failReply(reply, 500, deps.config.errorCode, '服务处理失败')
          return
        }

        // 结果判定：带内错误保留 HTTP 200 但计入观测、不扣费
        const inBand = detectInBand(result)
        if (inBand) subject.in_band_error = true

        // 计费：只在成功且非带内失败时扣；去重键来自操作 + 参数
        if (billableOutcome({ success: true, inBandError: inBand, cost }) && user && deps.quota) {
          const dedupeKey = `${user.id}:${opId}:${queryKey(query)}`
          if (shouldCharge(dedupeKey, Date.now(), deps.config.billingDedupeSec * 1000)) {
            deps.quota.appendUsage({
              user_id: user.id,
              username: user.username,
              group_code: group,
              action: operation.id,
              cost,
            })
          }
        }

        if (operation.envelope === 'raw' || operation.envelope === 'bare') {
          reply.code(200).send(result)
        } else {
          reply.code(200).send(ok(result))
        }
        return
      } finally {
        deps.host.endService(service.id)
      }
    }

    // 源数据面：两段 GET（/source/action）沿用旧派发器
    const seg = /^\/([^/]+)\/([^/]+)\/?$/.exec(path)
    if (method === 'GET' && seg) {
      const source = decodeURIComponent(seg[1] as string)
      const action = decodeURIComponent(seg[2] as string)
      ;(req as unknown as { params: Record<string, string> }).params = { source, action }
      await deps.sourceDispatch(req, reply)
      return
    }

    // 面板回退：浏览器访问任意未命中路径回 SPA；API 客户端仍拿 404 JSON
    const wantsHtml = String(req.headers['accept'] ?? '').includes('text/html')
    if (method === 'GET' && wantsHtml) {
      await deps.spaFallback(req, reply)
      return
    }
    reply.code(404).send({ code: 404, msg: 'not found' })
  }
}

/**
 * 兼容注入（旧测试/嵌入方传 comment 对象）：把它包装成一个进程内 service:comment 扩展包。
 * 新部署应安装外部评论服务包；核心不再内置该服务。
 */
export function registerLegacyCommentService(
  host: SourceHost,
  comment: LegacyCommentService,
  config: Config,
): void {
  const raw = {
    kind: 'service' as const,
    id: 'comment',
    display: '评论服务',
    version: '0.0.0-compat',
    entry: './index.mjs',
    profile: 'legacy-comment' as const,
    operations: [
      { id: 'bubbles', method: 'GET', path: '/api/paragraph/bubbles' },
      { id: 'hot_comments', method: 'GET', path: '/api/paragraph/hot_comments' },
      { id: 'author_say', method: 'GET', path: '/api/paragraph/author_say' },
      { id: 'comments', method: 'GET', path: '/api/chapter_comments' },
      { id: 'chapter_reviews', method: 'GET', path: '/api/chapter_reviews' },
      { id: 'book_comments', method: 'GET', path: '/api/book_comments' },
      { id: 'replies', method: 'GET', path: '/api/comment_replies' },
    ],
  }
  const parsed = parseServiceManifest(raw, 'comment')
  const pick = (q: Record<string, string>, ...keys: string[]): string => {
    for (const k of keys) {
      const v = q[k]
      if (typeof v === 'string' && v !== '') return v
    }
    return ''
  }
  const bad = (msg: string) => Object.assign(new Error(msg), { statusCode: 400 })
  host.addRuntimeService({
    id: 'comment',
    display: '评论服务',
    description: '兼容注入的评论服务',
    version: '0.0.0-compat',
    profile: 'legacy-comment',
    operations: parsed.operations,
    config: [{ key: 'fq_comment_para_offset', type: 'number', default: '0', description: '番茄段号偏移' }],
    ready: true,
    handlers: {
      async bubbles(ctx) {
        const q = ctx.query
        const bookId = pick(q, 'book_id', 'bookId')
        const itemId = pick(q, 'item_id', 'itemId')
        if (!bookId || !itemId) throw bad('缺少 book_id 或 item_id')
        return comment.bubbles({ bookId, itemId })
      },
      async hot_comments(ctx) {
        const q = ctx.query
        const itemId = pick(q, 'item_id', 'itemId')
        if (!itemId) throw bad('缺少 item_id')
        return comment.hotComments({ bookId: '', itemId, count: Number(pick(q, 'count')) || 20 })
      },
      async author_say(ctx) {
        const q = ctx.query
        const bookId = pick(q, 'book_id', 'bookId')
        const itemId = pick(q, 'item_id', 'itemId')
        if (!bookId || !itemId) throw bad('缺少 book_id 或 item_id')
        return comment.authorSay({ bookId, itemId })
      },
      async comments(ctx) {
        const q = ctx.query
        const bookId = pick(q, 'book_id', 'bookId')
        const itemId = pick(q, 'item_id', 'itemId')
        if (!bookId || !itemId) throw bad('缺少 book_id 或 item_id')
        return comment.comments({
          bookId,
          itemId,
          paraIndex: Number(pick(q, 'para_index', 'paraId')) || 0,
          cursor: pick(q, 'cursor'),
          count: Number(pick(q, 'count')) || 20,
          sort: Number(pick(q, 'sort')) || 1,
        })
      },
      async chapter_reviews(ctx) {
        const q = ctx.query
        const bookId = pick(q, 'book_id', 'bookId')
        const itemId = pick(q, 'item_id', 'itemId')
        if (!bookId || !itemId) throw bad('缺少 book_id 或 item_id')
        return comment.chapterComments({
          bookId,
          itemId,
          count: Number(pick(q, 'count')) || 20,
          cursor: pick(q, 'offset', 'cursor'),
        })
      },
      async book_comments(ctx) {
        const q = ctx.query
        const bookId = pick(q, 'book_id', 'bookId')
        if (!bookId) throw bad('缺少 book_id')
        return comment.bookComments({
          bookId,
          itemId: '',
          count: Number(pick(q, 'count')) || 15,
          cursor: pick(q, 'offset', 'cursor'),
          sort: Number(pick(q, 'sort')) || 1,
        })
      },
      async replies(ctx) {
        const q = ctx.query
        const commentId = pick(q, 'comment_id', 'commentId')
        const bookId = pick(q, 'book_id', 'bookId')
        const itemId = pick(q, 'item_id', 'itemId')
        if (!commentId || !bookId || !itemId) throw bad('缺少 comment_id、book_id 或 item_id')
        return comment.replies({
          bookId,
          itemId,
          commentId,
          cursor: pick(q, 'cursor'),
          count: Number(pick(q, 'count')) || 20,
        })
      },
    },
  })
  void config
  void listOperationViews
}
