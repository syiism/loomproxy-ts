// HTTP 装配：静态路由优先，剩下 /:source/:action 走查表派发（迁移-TS-4 §5）。
// 明细记账挂在 onResponse（对应 Go 的 monitor 中间件在 c.Next() 之后那一半），
// 这样 400/403/429/5xx 都进明细——把手写在 handler 里就会漏掉中间件拒绝的那些。
import Fastify, { type FastifyInstance } from 'fastify'
import type { Config, Logger, Upstream } from '@loomproxy/kernel'
import type {
  ApiKeyStore,
  DbBlockedIPs,
  DbDevices,
  DbKv,
  DbNameCache,
  DbSchedules,
  DbQuotaExtra,
  DbSourceGroups,
  DbQuota,
  DbSourceConfigs,
  CallLogStore,
  DataSourceStore,
  PlanStore,
  RoleStore,
  SessionStore,
  SettingsStore,
} from '@loomproxy/store'
import type { DbUsers } from '@loomproxy/store'
import type { SourceHost } from '@loomproxy/source-host'
import type { LegacyCommentService } from './legacy-comment.ts'
import { createGatewayHandler, registerLegacyCommentService } from './service-dispatch.ts'
import { Ledger, RateLimiter } from '@loomproxy/gate'
import type { Pool } from '@loomproxy/pool'
import { callMetaOf, LiveCallBuffer, toCallLogRow } from './calls.ts'
import type { CallLogRow } from '@loomproxy/contract'
import { createDispatcher } from './dispatch.ts'
import { isPanelDocument, registerWebRoutes } from './web.ts'
import { registerControlRoutes } from './routes.ts'

export type ApiDeps = {
  config: Config
  logger: Logger
  upstream: Upstream
  host: SourceHost
  dataSources: DataSourceStore
  settings: SettingsStore
  /** 兼容注入的旧评论服务对象（新部署改用外部服务扩展包；未安装时 /api/* 服务路由不存在 → 404） */
  comment?: LegacyCommentService
  users?: DbUsers
  roles?: RoleStore
  plans?: PlanStore
  sessions?: SessionStore
  apiKeys?: ApiKeyStore
  callLogs?: CallLogStore
  quota?: DbQuota
  sourceConfigs?: DbSourceConfigs
  blockedIPs?: DbBlockedIPs
  devices?: DbDevices
  nameCache?: DbNameCache
  schedules?: DbSchedules
  kv?: DbKv
  pools?: { statusAll(): unknown[]; get(name: string): Pool | undefined }
  quotaExtra?: DbQuotaExtra
  sourceGroups?: DbSourceGroups
  verification?: import('@loomproxy/store').VerificationStore
  ledger?: Ledger
  limiter?: RateLimiter
}

export function buildServer(deps: ApiDeps): FastifyInstance {
  const app = Fastify({
    logger: false,
    trustProxy: true,
    routerOptions: {
      // 面板与下游都用 query 传参：值**永远是字符串**，不许被解释成 bool/数字
      // （Go 版 param-assert-check 钉的同一条：数字断言 = 静默死代码）
      querystringParser: (str: string) =>
        Object.fromEntries(new URLSearchParams(str).entries()) as Record<string, string>,
    },
  })

  // 兜底错误脱敏：未捕获异常（尤其 store 抛出的 SQL/上游错误）在 5xx 时只回统一文案，
  // 完整错误进日志供排查，绝不把内部 SQL/堆栈透给前端。4xx（fail() 主动回的）保持原样。
  app.setErrorHandler((err: unknown, req, reply) => {
    const e = err as { statusCode?: number; name?: string; message?: string }
    const status = e.statusCode && e.statusCode >= 400 && e.statusCode < 500 ? e.statusCode : 500
    if (status >= 500) {
      req.log.error({ err }, 'unhandled error')
      void reply.code(500).send({ statusCode: 500, error: 'Internal Server Error', message: '服务内部错误，请稍后重试' })
      return
    }
    void reply.code(status).send({ statusCode: status, error: e.name ?? 'Error', message: e.message ?? '' })
  })

  // 网关定位：任意来源都能带 Cookie 调用。浏览器规范不允许 `*` 配 credentials，
  // 所以这里回显 Origin（效果等同开放），而不是写死通配符。
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin
    if (typeof origin === 'string' && origin !== '') {
      reply
        .header('access-control-allow-origin', origin)
        .header('access-control-allow-credentials', 'true')
        .header('vary', 'Origin')
        .header('access-control-expose-headers', 'x-request-id, x-tz-offset')
    }
    if (req.method === 'OPTIONS') {
      const requested = req.headers['access-control-request-headers']
      reply
        .header('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
        .header(
          'access-control-allow-headers',
          typeof requested === 'string' && requested !== ''
            ? requested
            : 'authorization, content-type, x-api-key, x-tt-token',
        )
        .header('access-control-max-age', '600')
      void reply.code(204).send()
    }
  })

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id)
    // 平台时区：面板 fmtDate 据此显示时间（UTC+8），与浏览器所在时区无关
    reply.header('x-tz-offset', String(deps.config.tzOffsetHours))
  })
  const liveCalls = new LiveCallBuffer(500)
  app.addHook('onResponse', async (req, reply) => {
    const meta = callMetaOf(req)
    if (!meta || !deps.callLogs) return
    const row = toCallLogRow(meta, reply.statusCode, new Date().toISOString())
    let saved: CallLogRow
    try {
      saved = deps.callLogs.append(row)
    } catch (e) {
      // 落库失败不能影响已完成的响应；内存实时批仍要留下这一条
      deps.logger.error(`调用明细落库失败: ${e instanceof Error ? e.message : String(e)}`)
      saved = { ...row, id: liveCalls.nextSyntheticId() }
    }
    liveCalls.push(saved)
  })
  // systemctl stop/restart 走 SIGTERM → shutdown registry → app.close()；关闭前把内存里未满 500 的批落库
  app.addHook('onClose', async () => {
    try {
      const flushed = deps.callLogs?.flush?.() ?? 0
      if (flushed > 0) deps.logger.info(`进程关闭前落库调用明细 ${flushed} 条`)
    } catch (e) {
      deps.logger.error(`进程关闭前落库调用明细失败: ${e instanceof Error ? e.message : String(e)}`)
    }
  })

  // ledger/limiter 只 new 一次：控制面读数与数据面扣减必须看同一本账
  const ledger = deps.ledger ?? new Ledger()
  const limiter = deps.limiter ?? new RateLimiter()

  // 兼容注入：把旧 CommentService 对象包装为进程内 service:comment 扩展包（核心不再内置评论实现）
  if (deps.comment) registerLegacyCommentService(deps.host, deps.comment, deps.config)

  registerControlRoutes(app, {
    config: deps.config,
    host: deps.host,
    dataSources: deps.dataSources,
    liveCalls,
    ledger,
    limiter,
    ...(deps.users ? { users: deps.users } : {}),
    ...(deps.roles ? { roles: deps.roles } : {}),
    ...(deps.plans ? { plans: deps.plans } : {}),
    ...(deps.sessions ? { sessions: deps.sessions } : {}),
    ...(deps.apiKeys ? { apiKeys: deps.apiKeys } : {}),
    ...(deps.settings ? { settings: deps.settings } : {}),
    ...(deps.callLogs ? { callLogs: deps.callLogs } : {}),
    ...(deps.quota ? { quota: deps.quota } : {}),
    ...(deps.quotaExtra ? { quotaExtra: deps.quotaExtra } : {}),
    ...(deps.sourceConfigs ? { sourceConfigs: deps.sourceConfigs } : {}),
    ...(deps.sourceGroups ? { sourceGroups: deps.sourceGroups } : {}),
    ...(deps.blockedIPs ? { blockedIPs: deps.blockedIPs } : {}),
    ...(deps.devices ? { devices: deps.devices } : {}),
    ...(deps.nameCache ? { nameCache: deps.nameCache } : {}),
    ...(deps.schedules ? { schedules: deps.schedules } : {}),
    ...(deps.kv ? { kv: deps.kv } : {}),
    ...(deps.pools ? { pools: deps.pools } : {}),
    ...(deps.verification ? { verification: deps.verification } : {}),
  })
  const spaFallback = registerWebRoutes(app, { webDir: deps.config.webDist, logger: deps.logger })

  // 文档导航优先给面板：`/admin/monitor`、`/datasources` 这类路径同时也是 API，
  // 浏览器刷新页面时不该看到一坨 JSON（面板自己的 fetch 不带 text/html，所以 API 不受影响）
  app.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'GET') return
    const path = (req.url.split('?')[0] ?? '') as string
    if (!isPanelDocument(path, req.headers.accept)) return
    await spaFallback(req, reply)
    return reply
  })

  const dispatch = createDispatcher({
    config: deps.config,
    logger: deps.logger,
    upstream: deps.upstream,
    host: deps.host,
    dataSources: deps.dataSources,
    settings: deps.settings,
    ledger,
    limiter,
    // 匿名（免费档）能不能用某个源 = 内置 `free` 套餐里有没有那一行（限额即授权）。
    // 过去这里是"全放行"，于是匿名不受任何套餐约束；读不到套餐/额度时**失败关闭**。
    freePlanAllows: (source: string) => {
      const freePlanId = deps.plans?.list().find((p) => p.code === 'free')?.id
      if (freePlanId === undefined || !deps.quota) return false
      return deps.quota.hasGrant(freePlanId, source)
    },
    ...(deps.callLogs ? { callLogs: deps.callLogs } : {}),
    ...(deps.sessions ? { sessions: deps.sessions } : {}),
    ...(deps.apiKeys ? { apiKeys: deps.apiKeys } : {}),
    ...(deps.users ? { users: deps.users } : {}),
    ...(deps.quota ? { quota: deps.quota } : {}),
    ...(deps.quota ? { quota: deps.quota } : {}),
    ...(deps.sourceConfigs ? { sourceConfigs: deps.sourceConfigs } : {}),
    ...(deps.blockedIPs ? { blockedIPs: deps.blockedIPs } : {}),
    ...(deps.devices ? { devices: deps.devices } : {}),
    ...(deps.quotaExtra ? { quotaExtra: deps.quotaExtra } : {}),
    ...(deps.sourceGroups ? { sourceGroups: deps.sourceGroups } : {}),
    ...(deps.nameCache ? { nameCache: deps.nameCache } : {}),
    ...(deps.pools ? { pools: deps.pools } : {}),
    spaFallback,
  })

  // 单一网关 catch-all：动态服务路由快照 → 源 /{source}/{action} → 面板回退/404。
  // 静态路由（控制面/面板资源）由 find-my-way 的优先级先接住，不需要运行期 addRoute。
  const gateway = createGatewayHandler({
    config: deps.config,
    logger: deps.logger,
    upstream: deps.upstream,
    host: deps.host,
    settings: deps.settings,
    dataSources: deps.dataSources,
    limiter,
    ...(deps.quota ? { quota: deps.quota } : {}),
    ...(deps.quotaExtra ? { quotaExtra: deps.quotaExtra } : {}),
    ...(deps.callLogs ? { callLogs: deps.callLogs } : {}),
    ...(deps.sessions ? { sessions: deps.sessions } : {}),
    ...(deps.apiKeys ? { apiKeys: deps.apiKeys } : {}),
    ...(deps.users ? { users: deps.users } : {}),
    ...(deps.blockedIPs ? { blockedIPs: deps.blockedIPs } : {}),
    sourceDispatch: dispatch,
    spaFallback,
  })
  app.route({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'],
    url: '/*',
    handler: gateway,
  })

  app.setNotFoundHandler((_req, reply) => {
    reply.code(404).send({ code: 404, msg: 'not found' })
  })

  return app
}
