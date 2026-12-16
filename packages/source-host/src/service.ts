// 服务型扩展包（kind=service）：manifest 归一化、动态路由条目、工厂加载与上下文类型。
// 与源插件共用 zip 安装/落盘/换代语义，但入口返回的是 HTTP 操作而不是五动作 handler。
import {
  UpstreamError,
  scrubQuery,
  serviceManifestSchema,
  type ServiceManifest,
  type ServiceOperationDecl,
  type SettingDecl,
  type OperationProfile,
} from '@loomproxy/contract'
import { createFetchFacade, type FetchFacade, type SettingsReader } from '@loomproxy/source-kit'
import type { Config, Logger, Upstream } from '@loomproxy/kernel'

export type ServiceHandlerContext = {
  service: string
  operation: string
  method: string
  path: string
  /** query 参数（值永远是字符串） */
  query: Record<string, string>
  /** 路径参数（如 /api/:id） */
  params: Record<string, string>
  headers: Record<string, string | string[] | undefined>
  body: unknown
  ip: string
  userId?: number
  username?: string
  roles: string[]
  settings: SettingsReader
  fetchFor(action?: string, scope?: string): FetchFacade
  logger: Logger
}

export type ServiceHandler = (ctx: ServiceHandlerContext) => Promise<unknown> | unknown

export type ServiceDefinition = {
  /** false = 已安装但依赖未就绪（例如评论服务协议树缺失）：路由仍在，命中回 501/503 */
  ready?: boolean
  diagnostics?: unknown
  handlers?: Record<string, ServiceHandler>
  routes?: ServiceOperationDecl[]
  onBoot?: (ctx: { settings: SettingsReader; log: (msg: string) => void }) => void | Promise<void>
  dispose?: () => void | Promise<void>
}

export type ServiceSdk = {
  id: string
  version: string
  config: Config
  logger: Logger
  settings: SettingsReader
  pools?: { get(name: string): unknown }
  fetchFor(action?: string, scope?: string): FetchFacade
  scrubQuery: typeof scrubQuery
  upstreamError(statusCode: number, message: string): UpstreamError
}

export type ServiceFactory = (sdk: ServiceSdk) => ServiceDefinition | Promise<ServiceDefinition>

export type ServiceOperation = {
  id: string
  method: string
  path: string
  display: string
  description: string
  params: string[]
  required: string[]
  profile: OperationProfile
  envelope: 'service' | 'raw' | 'bare'
  /** 规范化后的路由正则与参数名 */
  matcher: RegExp
  paramNames: string[]
}

export type NormalizedServiceManifest = {
  id: string
  display: string
  description: string
  version: string
  entry: string
  isolation: 'in-process' | 'worker'
  profile: OperationProfile
  operations: ServiceOperation[]
  config: SettingDecl[]
  diagnostics: unknown
  raw: ServiceManifest
}

export type ServiceState = 'active' | 'failed' | 'disabled' | 'unready'

export type RegisteredService = {
  id: string
  name: string
  kind: 'service'
  resource: string
  version: string
  state: ServiceState
  isolation: 'in-process' | 'worker'
  generation: number
  loads: number
  inflight: number
  lastError?: string
  ready: boolean
  diagnostics?: unknown
  manifest?: ServiceManifest
  operations: ServiceOperation[]
  handlers: Record<string, ServiceHandler>
  def?: ServiceDefinition
}

export type ServiceRouteMatch = {
  service: RegisteredService
  operation: ServiceOperation
  params: Record<string, string>
}

export type ServiceRouteSnapshot = {
  generation: number
  routes: Array<{ method: string; path: string; matcher: RegExp; paramNames: string[]; serviceId: string; operationId: string }>
  services: Map<string, RegisteredService>
  match(method: string, path: string): ServiceRouteMatch | undefined
}

const ID_RE = /^[a-z0-9_]+$/

function opIdOf(raw: Record<string, unknown>, fallback: string): string {
  const v = raw['id'] ?? raw['name'] ?? raw['operation'] ?? raw['key']
  return typeof v === 'string' && v !== '' ? v : fallback
}

function compilePath(path: string): { matcher: RegExp; paramNames: string[] } {
  const clean = path.split('?')[0] ?? path
  const names: string[] = []
  const parts = clean.split('/').map((seg) => {
    if (seg.startsWith(':')) {
      names.push(seg.slice(1))
      return '([^/]+)'
    }
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  })
  return { matcher: new RegExp(`^${parts.join('/')}/?$`), paramNames: names }
}

function normalizeOperations(id: string, raw: ServiceManifest): ServiceOperation[] {
  const collected: Array<Record<string, unknown>> = []
  const ops = raw.operations
  if (Array.isArray(ops)) {
    for (const o of ops) collected.push({ ...(o as Record<string, unknown>) })
  } else if (ops && typeof ops === 'object') {
    for (const [key, val] of Object.entries(ops)) {
      collected.push({ id: key, ...((val ?? {}) as Record<string, unknown>) })
    }
  }
  // routes 既可能是“路由声明”，也可能引用 operations 里的定义；按 operation id/路径合并
  for (const r of raw.routes ?? []) {
    const rr = { ...(r as Record<string, unknown>) }
    const oid = opIdOf(rr, typeof rr['path'] === 'string' ? String(rr['path']).split('/').filter(Boolean).pop() ?? 'op' : 'op')
    const existing = collected.find((o) => opIdOf(o, '') === oid)
    if (existing) {
      for (const [k, v] of Object.entries(rr)) if (v !== undefined) existing[k] = v
    } else {
      collected.push({ ...rr, id: oid })
    }
  }

  const seen = new Set<string>()
  const out: ServiceOperation[] = []
  for (let i = 0; i < collected.length; i++) {
    const rawOp = collected[i] as Record<string, unknown>
    const oid = opIdOf(rawOp, `op${i + 1}`)
    if (seen.has(oid)) continue
    seen.add(oid)
    const method = String(rawOp['method'] ?? 'GET').toUpperCase()
    const path = typeof rawOp['path'] === 'string' && rawOp['path'] !== ''
      ? rawOp['path']
      : (method === 'GET' ? `/api/${id}/${oid}` : `/api/${id}/${oid}`)
    const params = Array.isArray(rawOp['params']) ? (rawOp['params'] as unknown[]).map(String) : []
    const requiredRaw = rawOp['required'] ?? rawOp['required_params'] ?? []
    const required = Array.isArray(requiredRaw) ? (requiredRaw as unknown[]).map(String) : []
    const profile = (rawOp['profile'] ?? raw.profile ?? 'canonical') as OperationProfile
    const envelope = (rawOp['envelope'] ?? 'service') as ServiceOperation['envelope']
    const { matcher, paramNames } = compilePath(path)
    out.push({
      id: oid,
      method,
      path,
      display: typeof rawOp['display'] === 'string' ? rawOp['display'] : oid,
      description: typeof rawOp['description'] === 'string' ? rawOp['description'] : '',
      params,
      required,
      profile,
      envelope,
      matcher,
      paramNames,
    })
  }
  return out
}

function normalizeConfig(raw: ServiceManifest): SettingDecl[] {
  if (Array.isArray(raw.config)) return raw.config
  const list: SettingDecl[] = [...(raw.settings ?? [])]
  // config 也允许是 { key: { type, default, description } } 的兼容写法
  if (raw.config && typeof raw.config === 'object') {
    for (const [key, def] of Object.entries(raw.config as Record<string, unknown>)) {
      const d = (def ?? {}) as Record<string, unknown>
      const type = d['type']
      const valid = ['string', 'bool', 'number', 'json', 'json_object'].includes(String(type))
      if (!valid) continue
      list.push({
        key,
        type: type as SettingDecl['type'],
        default: String(d['default'] ?? ''),
        description: typeof d['description'] === 'string' ? d['description'] : '',
        ...(d['sensitive'] === true ? { sensitive: true } : {}),
      })
    }
  }
  return list
}

export function parseServiceManifest(raw: unknown, fallbackId?: string): NormalizedServiceManifest {
  const manifest = serviceManifestSchema.parse(raw)
  const explicit = manifest.id ?? manifest.meta?.code ?? (fallbackId ? undefined : manifest.name)
  const id = explicit ?? fallbackId ?? ''
  if (!ID_RE.test(id)) throw new Error(`service id 缺失或非法（只允许小写字母/数字/下划线）：${id}`)
  if (fallbackId && id !== fallbackId) {
    throw new Error(`service id=${id} 与提交的标识 ${fallbackId} 不一致`)
  }
  const display = manifest.display ?? manifest.name ?? manifest.meta?.display ?? id
  const description = manifest.description ?? manifest.meta?.description ?? ''
  return {
    id,
    display,
    description,
    version: manifest.version,
    entry: manifest.entry ?? './index.mjs',
    isolation: manifest.isolation ?? 'in-process',
    profile: manifest.profile ?? 'canonical',
    operations: normalizeOperations(id, manifest),
    config: normalizeConfig(manifest),
    diagnostics: manifest.diagnostics,
    raw: manifest,
  }
}

export function createServiceSdk(input: {
  id: string
  version: string
  config: Config
  logger: Logger
  settings: SettingsReader
  upstream: Upstream
  pools?: { get(name: string): unknown }
}): ServiceSdk {
  return {
    id: input.id,
    version: input.version,
    config: input.config,
    logger: input.logger,
    settings: input.settings,
    ...(input.pools ? { pools: input.pools } : {}),
    fetchFor: (action?: string, scope?: string) =>
      createFetchFacade(input.upstream, {
        source: scope ?? `service.${input.id}`,
        action: action ?? 'call',
      }),
    scrubQuery,
    upstreamError: (statusCode, message) => new UpstreamError(statusCode, message),
  }
}

export function buildRouteSnapshot(
  generation: number,
  services: Map<string, RegisteredService>,
): ServiceRouteSnapshot {
  const routes: ServiceRouteSnapshot['routes'] = []
  for (const svc of services.values()) {
    if (svc.state === 'failed' && svc.operations.length === 0) continue
    for (const op of svc.operations) {
      routes.push({
        method: op.method,
        path: op.path,
        matcher: op.matcher,
        paramNames: op.paramNames,
        serviceId: svc.id,
        operationId: op.id,
      })
    }
  }
  const frozen = new Map(services)
  return {
    generation,
    routes,
    services: frozen,
    match(method: string, path: string): ServiceRouteMatch | undefined {
      const m = method.toUpperCase()
      const clean = path.split('?')[0] ?? path
      for (const r of routes) {
        if (r.method !== m && !(m === 'HEAD' && r.method === 'GET')) continue
        const hit = r.matcher.exec(clean)
        if (!hit) continue
        const svc = frozen.get(r.serviceId)
        if (!svc) continue
        const op = svc.operations.find((o) => o.id === r.operationId)
        if (!op) continue
        const params: Record<string, string> = {}
        for (let i = 0; i < r.paramNames.length; i++) {
          const name = r.paramNames[i] as string
          params[name] = decodeURIComponent(hit[i + 1] ?? '')
        }
        return { service: svc, operation: op, params }
      }
      return undefined
    },
  }
}
