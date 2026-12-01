// 装配的纯函数版：main.ts 与 e2e 用例共用同一条装配路径。
// 顺序：读 env → 开库/迁移 → 播种（角色/默认套餐/管理员/设置）→ 插件扫描 → 路由 → 返回。
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { TtlCache, Upstream, createLogger, loadConfig, proxyEnabledFor, type Config, type Logger } from '@loomproxy/kernel'
import {
  DbKv,
  defaultPerSourceLimit,
  seedBuiltinSettings,
  DbApiKeys,
  DbCallLogs,
  DbDataSources,
  DbPlans,
  DbRoles,
  DbSessions,
  DbBlockedIPs,
  DbDevices,
  DbNameCache,
  DbSchedules,
  DbQuotaExtra,
  DbSourceGroups,
  DbPoolDevices,
  DbQuota,
  DbSourceConfigs,
  DbSettings,
  DbUsers,
  DbVerification,
  SqliteDb,
  MysqlDb,
  type Database,
  hashPassword,
} from '@loomproxy/store'
import { createPoolRuntime } from '@loomproxy/pool'
import { SourceRegistry, createFetchFacade } from '@loomproxy/source-kit'
import { SourceHost } from '@loomproxy/source-host'
import { CommentClient, CommentService, type CommentService as CommentServiceType } from '@loomproxy/comment'
import { buildServer } from '@loomproxy/api'
import { createCommentPorts } from './comment-adapter.ts'
import type { FastifyInstance } from 'fastify'

export type ComposeOptions = {
  env?: Record<string, string | undefined>
  logger?: Logger
}

export type Composed = {
  config: Config
  app: FastifyInstance
  db: Database
  host: SourceHost
  registry: SourceRegistry
  settings: DbSettings
  dataSources: DbDataSources
  users: DbUsers
  roles: DbRoles
  plans: DbPlans
  sessions: DbSessions
  apiKeys: DbApiKeys
  callLogs: DbCallLogs
  quota: DbQuota
  sourceConfigs: DbSourceConfigs
  blockedIPs: DbBlockedIPs
  devices: DbDevices
  nameCache: DbNameCache
  schedules: DbSchedules
  kv: DbKv
  pools: ReturnType<typeof createPoolRuntime>
  comment?: CommentServiceType
  quotaExtra: DbQuotaExtra
  sourceGroups: DbSourceGroups
  verification: DbVerification
}

/** 内置角色：面板与 access 判定都按 code 读（admin/vip/user） */
const BUILTIN_ROLES = [
  { code: 'admin', name: '管理员', description: '全部权限' },
  { code: 'vip', name: 'VIP', description: '高额度用户' },
  { code: 'user', name: '普通用户', description: '基础用户' },
]

export async function compose(opts: ComposeOptions = {}): Promise<Composed> {
  // env 只读一次：配置加载与账号初始化必须看同一份（否则注入给测试的 ADMIN_PASSWORD 读不到自己）
  const env = opts.env ?? process.env
  const config = loadConfig(env)
  const logger = opts.logger ?? createLogger(config.serverLogLevel, 'loomproxy')
  for (const w of config.warnings) logger.warn(w)

  // 后端选择：显式 DB_TYPE=mysql 才用 MySQL（config 默认 mysql 但旧 .env 无此键，
  // 不能因此把一直用 SQLite 的本地/现有部署突然切到 MySQL）。其余一律 SQLite。
  const useMysql = String(env['DB_TYPE'] ?? '').toLowerCase() === 'mysql'
  const dbPath = env['DB_PATH'] ?? join(config.dataDir, 'loomproxy.db')
  let db: Database
  if (useMysql) {
    const required = ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'] as const
    const missing = required.filter((k) => !env[k])
    if (missing.length) throw new Error(`DB_TYPE=mysql 缺少环境变量: ${missing.join(', ')}`)
    db = new MysqlDb({
      host: env['DB_HOST']!,
      port: Number(env['DB_PORT'] ?? 3306),
      user: env['DB_USER']!,
      password: env['DB_PASSWORD']!,
      database: env['DB_NAME']!,
      metaPath: env['MYSQL_META_PATH'] ?? join(config.dataDir, 'loomproxy-meta.db'),
      sabMb: env['MYSQL_SAB_MB'] ? Number(env['MYSQL_SAB_MB']) : undefined,
    })
    logger.info(`数据库 MySQL ${env['DB_HOST']}:${env['DB_PORT'] ?? 3306}/${env['DB_NAME']}`)
  } else {
    db = new SqliteDb(dbPath)
    db.migrate()
  }

  const settings = new DbSettings(db)
  // 内置设置：键/初值/类型/说明与 Go 的 db/seed.go 逐条对齐（29 条），幂等且不覆盖管理员改过的值
  seedBuiltinSettings(settings, (m) => logger.info(m))
  const dataSources = new DbDataSources(db)
  const users = new DbUsers(db)
  const roles = new DbRoles(db)
  const plans = new DbPlans(db)
  const sessions = new DbSessions(db)
  const apiKeys = new DbApiKeys(db)
  const callLogs = new DbCallLogs(db)
  const quota = new DbQuota(db)
  const sourceConfigs = new DbSourceConfigs(db)
  const blockedIPs = new DbBlockedIPs(db)
  const devices = new DbDevices(db)
  const nameCache = new DbNameCache(db)
  const schedules = new DbSchedules(db)
  const quotaExtra = new DbQuotaExtra(db, quota)
  const sourceGroups = new DbSourceGroups(db, quota)
  const verification = new DbVerification(db)

  // ---- 播种：角色 → 默认套餐 → 管理员 ----
  for (const r of BUILTIN_ROLES) {
    if (!roles.list().some((x) => x.code === r.code)) roles.create(r)
  }
  // 内置设置 default_quota_plan 的值是 `free`：这条 code 必须真的存在，否则"新用户默认套餐"
  // 指向一个不存在的套餐（匿名免费档与注册用户都会因此拿不到任何源）
  const freePlan = plans.list().find((p) => p.code === 'free') ?? plans.create({ name: '免费版', code: 'free', description: '默认套餐' })
  const defaultPlan = plans.list()[0] ?? freePlan
  // ---- 管理员口令：来源标记决定了"重启后 env 里的密码还算不算数" ----
  // 现场（2026-11-17）：首启没写 ADMIN_PASSWORD → 随机生成并打印；之后把密码写进 .env 再重启，
  // 因为"已存在就不动"，env 里的密码永远不生效，登录一直失败。分不清来源就会这么猜。
  const kv = new DbKv(db)
  const adminName = (env['ADMIN_USERNAME'] ?? 'admin').trim().toLowerCase()
  const envPass = env['ADMIN_PASSWORD'] ?? ''
  const forceSync = ['1', 'true', 'yes', 'on'].includes(String(env['ADMIN_PASSWORD_SYNC'] ?? '').toLowerCase())
  const existing = users.byUsernameOrEmail(adminName)
  if (!existing) {
    const generated = envPass ? '' : randomBytes(9).toString('base64url')
    users.create({
      username: adminName,
      password: envPass || generated,
      nickname: adminName,
      planId: defaultPlan.id,
      roles: ['admin'],
    })
    kv.set(`admin_password_source:${adminName}`, envPass ? 'env' : 'generated')
    if (generated) logger.warn(`已创建管理员 ${adminName}，本次生成的登录密码是：${generated}（写进 .env 的 ADMIN_PASSWORD 后重启即生效）`)
    else logger.info(`已创建管理员 ${adminName}（口令来自 ADMIN_PASSWORD）`)
  } else {
    const source = kv.get(`admin_password_source:${adminName}`) || 'unknown'
    const envMatches = envPass !== '' && users.verify(adminName, envPass) !== undefined
    // 「来源=env」的语义必须是「env 说了算」，否则这个标记只是装饰：改了 .env 的凭证、重启后
    // 仍只有旧口令能登（连提示都写成"可能是面板上改过"，把人引到错误方向）。现场 2026-11-18。
    // 只有来源=panel（或来源未标记、可能被面板改过）才不擅自覆盖。
    const envAuthoritative = forceSync || source === 'env'
    if (envPass && !envMatches && envAuthoritative) {
      users.setPassword(existing.id, envPass)
      kv.set(`admin_password_source:${adminName}`, 'env')
      if (forceSync) logger.warn(`ADMIN_PASSWORD_SYNC=true：管理员 ${adminName} 的口令已按 env 重置（覆盖了此前的值）`)
      else logger.warn(`ADMIN_PASSWORD 变过：管理员 ${adminName} 的口令已按 env 重置（口令来源=env，env 即权威）`)
    } else if (source === 'generated' && envPass) {
      // 上次是随机生成的口令（可能只出现在一次启动日志里）→ env 是更好的来源，直接接管
      users.setPassword(existing.id, envPass)
      kv.set(`admin_password_source:${adminName}`, 'env')
      logger.warn(`管理员 ${adminName} 的口令已按 env 的 ADMIN_PASSWORD 重置（此前是启动时随机生成的）`)
    } else if (source === 'panel') {
      logger.info(`管理员 ${adminName} 的口令以面板为准（面板上改过）；如需用 env 覆盖：ADMIN_PASSWORD_SYNC=true`)
    } else if (envPass && !envMatches) {
      logger.warn(
        `ADMIN_PASSWORD 与库中口令不一致，且口令来源未标记（管理员 ${adminName}）：不敢擅自覆盖。要强制以 env 为准：ADMIN_PASSWORD_SYNC=true`,
      )
    } else if (!envPass) {
      logger.warn(`未设置 ADMIN_PASSWORD：管理员 ${adminName} 沿用库中口令（忘了就设 ADMIN_PASSWORD_SYNC=true 再重启）`)
    }
  }
  // 启动日志必须能回答"凭什么口令登不上"：库位置 + 管理员 + 口令实际来源
  const dbLabel = useMysql ? `MySQL ${env['DB_HOST']}/${env['DB_NAME']}` : dbPath
  logger.info(`数据库 ${dbLabel}　管理员 ${adminName}（口令来源：${kv.get(`admin_password_source:${adminName}`) || 'unknown'}）`)
  // hashPassword 在播种之外也要可用（改密走 users.setPassword）
  void hashPassword

  const upstreamCache = new TtlCache<unknown>({
    maxEntries: config.upstreamCacheMaxSize,
    ttlMs: config.upstreamCacheTtlSec * 1000,
  })
  const upstream = new Upstream({
    config,
    logger: logger.child('upstream'),
    cache: upstreamCache,
    // 代理门控按源/接口，名单存在设置项里（热读：管理员改完立刻生效，不烘进启动期）
    proxyAllowedFor: (scope) => proxyEnabledFor(settings.get('proxy_enabled_sources'), scope),
  })
  const registry = new SourceRegistry()
  // 池运行时：设备表由 store 实现（DeviceStore 端口声明在 contract），启停由装配层负责
  const pools = createPoolRuntime({
    store: new DbPoolDevices(db),
    logger: logger.child('pool'),
    enabled: env['POOL_ENABLED'] === undefined ? true : !['0', 'false', 'off', 'no'].includes(String(env['POOL_ENABLED']).toLowerCase()),
  })
  const host = new SourceHost({
    pluginDir: config.pluginDir,
    logger: logger.child('host'),
    registry,
    pools,
    settings,
    dataSources,
    upstream,
    // 插件生效即落两件事：① 接口成本行（缺行 = 不计费，默认只有正文计 1）；
    // ② 首次见到的源补内置套餐授权。启动扫描与运行期安装走同一条——
    // 否则"后装的源免费/匿名用不了"只会在账单和 401 上表现出来
    onPluginActive: (meta) => {
      quota.ensureDefaultCosts(meta.code, meta.actions)
      grantNewSource(meta.code)
    },
  })
  // 「新接入一个源」要给它补上各内置套餐的授权行：限额即授权，缺这一行老用户会突然
  // "没有任何可用数据源"。**只对进程内第一次见到的源码补**——已存在的源（哪怕管理员把授权
  // 删了）不碰，否则就是"删了又自己回来"那个说不清的格子。
  //
  // 判据放在这个闭包里而不是"启动期扫描循环"里：**运行期安装的插件也走同一条**
  // （onPluginActive 在 reload/安装时都会触发），否则「面板装上 → 匿名却用不了」会非常费解。
  const knownSources = new Set(dataSources.listAll().map((r) => r.name))
  const builtinPlans = plans.list().filter((p) => ['free', 'vip', 'admin'].includes(p.code))
  const grantNewSource = (code: string): void => {
    if (knownSources.has(code)) return
    knownSources.add(code)
    for (const plan of builtinPlans) {
      if (!quota.hasGrant(plan.id, code)) quota.grant(plan.id, 'source', code, defaultPerSourceLimit(plan.code))
    }
    logger.info(`新源 ${code} 已授权给内置套餐：${builtinPlans.map((p) => p.code).join(',') || '（无）'}`)
  }
  // 成本行与授权行都由 host 的 onPluginActive 钩子落（见上）：启动扫描与运行期安装同一条路径
  const infos = await host.scanSync()
  logger.info(`插件扫描完成：${infos.length} 个（active=${infos.filter((i) => i.state === 'active').length}）`)

  // 插件加载完再启动池（源的池声明在加载时登记，启动要等所有人就位）
  await pools.startAll()

  // 评论服务：签名与会话由外部协议树适配，缺失时只关这三格端点，不影响服务启动
  const commentPorts = await createCommentPorts({ config, logger: logger.child('comment'), settings, pools })
  const comment = commentPorts
    ? new CommentService({
        client: new CommentClient({
          ...commentPorts,
          fetchFor: (action) => createFetchFacade(upstream, { source: 'fq_comment', action }),
        }),
        settings,
      })
    : undefined

  const app = buildServer({
    config,
    logger: logger.child('api'),
    upstream,
    host,
    dataSources,
    settings,
    users,
    roles,
    plans,
    sessions,
    apiKeys,
    callLogs,
    quota,
    sourceConfigs,
    blockedIPs,
    devices,
    nameCache,
    schedules,
    kv,
    pools,
    ...(comment ? { comment } : {}),
    quotaExtra,
    sourceGroups,
    verification,
  })
  return { config, app, db, host, registry, settings, dataSources, users, roles, plans, sessions, apiKeys, callLogs, quota, sourceConfigs, blockedIPs, devices, nameCache, schedules, kv, pools, ...(comment ? { comment } : {}), quotaExtra, sourceGroups, verification }
}
