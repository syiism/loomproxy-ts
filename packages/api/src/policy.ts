// 统一治理策略解析：资源（source:<code>|service:<id>）→ 操作（source.x.action / service.x.op）。
// 兼容旧数据（quota_costs）只是投影：读的时候归一到同一份 EffectiveOperationPolicy。
import {
  AUTH_MODES,
  operationId as makeOperationId,
  parseOperationId,
  resourceRef,
  type AuthMode,
  type EffectiveOperationPolicy,
  type ExtensionKind,
  type OperationProfile,
} from '@loomproxy/contract'
import type { Config } from '@loomproxy/kernel'
import type { DbQuota, SettingsStore } from '@loomproxy/store'
import type { SourceHost } from '@loomproxy/source-host'

export type PolicyDeps = {
  config: Config
  host: SourceHost
  settings?: SettingsStore
  quota?: DbQuota
  quotaExtra?: {
    rateSpecFor(planId: number | null, source: string, action: string): { intervalMs?: number; count?: number; windowMs?: number }
  }
  dataSources?: { get(name: string): { status?: number } | undefined }
}

export const COMMENT_ENDPOINTS = [
  '/api/paragraph/bubbles',
  '/api/paragraph/hot_comments',
  '/api/paragraph/author_say',
  '/api/chapter_comments',
  '/api/chapter_reviews',
  '/api/book_comments',
  '/api/comment_replies',
] as const

export const COMMENT_OPERATION_IDS = [
  'bubbles',
  'hot_comments',
  'author_say',
  'comments',
  'chapter_reviews',
  'book_comments',
  'replies',
] as const

export function costGroupOf(kind: ExtensionKind, resourceId: string): string {
  return kind === 'source' ? resourceId : `service:${resourceId}`
}

/** 操作治理唯一事实源是 quota_costs 行：auth_mode 空串 = 走平台默认 */
function authModeFromRow(row: { auth_mode?: string } | undefined): AuthMode | undefined {
  const raw = (row?.auth_mode ?? '').trim()
  return (AUTH_MODES as readonly string[]).includes(raw) ? (raw as AuthMode) : undefined
}

/** 启动迁移：把旧版 operation_enabled:* / operation_auth:* settings 键折叠进 quota_costs 并删除旧键 */
export function migrateLegacyOperationSettings(
  settings: SettingsStore | undefined,
  quota: DbQuota | undefined,
): number {
  if (!settings || !quota) return 0
  const ENABLED_PREFIX = 'operation_enabled:'
  const AUTH_PREFIX = 'operation_auth:'
  let moved = 0
  for (const row of settings.list()) {
    const isEnabled = row.key.startsWith(ENABLED_PREFIX)
    const isAuth = row.key.startsWith(AUTH_PREFIX)
    if (!isEnabled && !isAuth) continue
    const opId = row.key.slice((isEnabled ? ENABLED_PREFIX : AUTH_PREFIX).length)
    const parsed = parseOperationId(opId)
    if (!parsed) continue
    const group = costGroupOf(parsed.kind, parsed.resourceId)
    const cur = quota.costOf(group, parsed.action)
    const next = {
      group_code: group,
      interface: parsed.action,
      cost: cur?.cost ?? 0,
      status: cur?.status ?? 1,
      interval: cur?.interval ?? 0,
      limit_count: cur?.limit_count ?? 0,
      window_sec: cur?.window_sec ?? 60,
      auth_mode: cur?.auth_mode ?? '',
    }
    if (isEnabled) {
      const raw = row.value.trim()
      if (raw !== '') next.status = raw === 'true' ? 1 : 0
    } else {
      const raw = row.value.trim()
      if ((AUTH_MODES as readonly string[]).includes(raw)) next.auth_mode = raw
    }
    quota.upsertCost(next)
    settings.remove?.(row.key)
    moved++
  }
  return moved
}

function rateFromRow(row: { interval?: number; limit_count?: number; window_sec?: number } | undefined) {
  if (!row) return undefined
  if ((row.limit_count ?? 0) > 0) {
    return { mode: 'window' as const, count: row.limit_count as number, window_ms: Math.max(1, row.window_sec ?? 60) * 1000, interval_ms: 0 }
  }
  if ((row.interval ?? 0) > 0) {
    return { mode: 'interval' as const, count: 0, window_ms: 0, interval_ms: Math.max(1, row.interval as number) * 1000 }
  }
  return undefined
}

export function profileOf(kind: ExtensionKind, resourceId: string, action: string, host: SourceHost): OperationProfile {
  if (kind === 'source') return 'legacy-source'
  const svc = host.getService(resourceId)
  const op = svc?.operations.find((o) => o.id === action)
  if (op?.profile) return op.profile
  return resourceId === 'comment' ? 'legacy-comment' : 'canonical'
}

export function resolveEffectivePolicy(deps: PolicyDeps, opId: string): EffectiveOperationPolicy | undefined {
  const parsed = parseOperationId(opId)
  if (!parsed) return undefined
  const { kind, resourceId, action } = parsed
  if (kind === 'source') {
    const entry = deps.host.registryRef.get(resourceId)
    if (!entry || !entry.meta.actions.includes(action as never)) return undefined
    const group = costGroupOf('source', resourceId)
    const row = deps.quota?.costOf(group, action)
    const ds = deps.dataSources?.get(resourceId)
    const resourceEnabled = ds ? ds.status === 1 : true
    const opEnabled = row ? row.status === 1 : true
    const entryActive = entry.state === 'active'
    const enabled = resourceEnabled && opEnabled && entryActive
    const authOverride = authModeFromRow(row)
    const defaultAuth: AuthMode = deps.config.authEnabled ? 'credential' : 'none'
    const spec = deps.quotaExtra?.rateSpecFor(null, group, action) ?? {}
    const rowRate = rateFromRow(row)
    let rate: EffectiveOperationPolicy['rate'] = { mode: 'none', count: 0, window_ms: 0, interval_ms: 0, origin: 'platform' }
    if (spec.count !== undefined && spec.windowMs !== undefined) {
      rate = { mode: 'window', count: spec.count, window_ms: spec.windowMs, interval_ms: 0, origin: rowRate ? 'operation' : 'platform' }
    } else if (spec.intervalMs !== undefined) {
      rate = { mode: 'interval', count: 0, window_ms: 0, interval_ms: spec.intervalMs, origin: rowRate ? 'operation' : 'platform' }
    } else if (rowRate) {
      rate = { ...rowRate, origin: 'operation' }
    } else if (row) {
      rate = { mode: 'none', count: 0, window_ms: 0, interval_ms: 0, origin: 'operation' }
    }
    return {
      operation_id: opId,
      resource: resourceRef('source', resourceId),
      kind,
      profile: 'legacy-source',
      enabled,
      enabled_origin: !resourceEnabled || !entryActive ? 'resource' : row ? 'operation' : 'platform',
      auth: authOverride ? { mode: authOverride, origin: 'operation' } : { mode: defaultAuth, origin: 'platform' },
      cost: { value: row?.cost ?? 0, origin: row ? 'operation' : 'platform' },
      rate,
      quota: { unlimited: false, scope: 'source', origin: 'platform' },
      package_cannot_override: true,
    }
  }

  const svc = deps.host.getService(resourceId)
  if (!svc) return undefined
  const op = svc.operations.find((o) => o.id === action)
  if (!op) return undefined
  const profile: OperationProfile = op.profile ?? (resourceId === 'comment' ? 'legacy-comment' : 'canonical')
  const group = costGroupOf('service', resourceId)
  const row = deps.quota?.costOf(group, action)
  const rowEnabled = row ? row.status === 1 : true
  const svcEnabled = svc.state === 'active'
  const legacy = profile === 'legacy-comment'
  const enabled = rowEnabled && svcEnabled && svc.ready
  const enabledOrigin: EffectiveOperationPolicy['enabled_origin'] =
    row ? 'operation' : svc.state !== 'active' || !svc.ready ? 'resource' : 'platform'

  const authOverride = authModeFromRow(row)
  let authMode: AuthMode
  let authOrigin: EffectiveOperationPolicy['auth']['origin']
  if (authOverride) {
    authMode = authOverride
    authOrigin = 'operation'
  } else if (legacy) {
    // 兼容评论档默认要求登录会话；匿名/其他模式由操作治理的 auth 覆写决定
    authMode = 'session'
    authOrigin = 'platform'
  } else {
    authMode = deps.config.authEnabled ? 'credential' : 'none'
    authOrigin = 'platform'
  }

  const rowRate = rateFromRow(row)
  let rate: EffectiveOperationPolicy['rate']
  if (rowRate) {
    rate = { ...rowRate, origin: 'operation' }
  } else if (row) {
    // 该操作已有独立策略行且次数/间隔均为 0 → 明确为不限
    rate = { mode: 'none', count: 0, window_ms: 0, interval_ms: 0, origin: 'operation' }
  } else if (legacy) {
    // 兼容评论档默认 30 次/分；各操作一旦有独立策略行就只认自己的行
    rate = { mode: 'window', count: 30, window_ms: 60_000, interval_ms: 0, origin: 'platform' }
  } else {
    const spec = deps.quotaExtra?.rateSpecFor(null, group, action) ?? {}
    if (spec.count !== undefined && spec.windowMs !== undefined) {
      rate = { mode: 'window', count: spec.count, window_ms: spec.windowMs, interval_ms: 0, origin: 'platform' }
    } else if (spec.intervalMs !== undefined) {
      rate = { mode: 'interval', count: 0, window_ms: 0, interval_ms: spec.intervalMs, origin: 'platform' }
    } else {
      rate = { mode: 'none', count: 0, window_ms: 0, interval_ms: 0, origin: 'platform' }
    }
  }

  return {
    operation_id: opId,
    resource: resourceRef('service', resourceId),
    kind: 'service',
    profile,
    enabled,
    enabled_origin: enabledOrigin,
    auth: { mode: authMode, origin: authOrigin },
    cost: { value: row?.cost ?? 0, origin: row ? 'operation' : 'platform' },
    rate,
    quota: { unlimited: true, scope: 'resource', origin: 'platform' },
    package_cannot_override: true,
  }
}

function ensureCostRow(
  deps: PolicyDeps,
  group: string,
  iface: string,
  current?: EffectiveOperationPolicy,
): { cost: number; status: number; interval: number; limit_count: number; window_sec: number; auth_mode: string } {
  const quota = deps.quota
  if (!quota) throw new Error('额度存储未接')
  const cur = quota.costOf(group, iface)
  if (cur) {
    return {
      cost: cur.cost,
      status: cur.status,
      interval: cur.interval,
      limit_count: cur.limit_count,
      window_sec: cur.window_sec,
      auth_mode: cur.auth_mode ?? '',
    }
  }
  // 首次为该操作建策略行时，把当前生效的默认档快照下来（如评论旧默认 30 次/分），
  // 之后该操作独立演化，不再被别的操作或全局兼容设置串改。
  // 新策略行的启停只由操作自身配置决定，不继承资源/扩展当前未就绪导致的 enabled=false
  const row = { cost: current?.cost.value ?? 0, status: 1, interval: 0, limit_count: 0, window_sec: 60, auth_mode: '' }
  if (current?.rate.mode === 'window') {
    row.limit_count = current.rate.count
    row.window_sec = Math.max(1, Math.round(current.rate.window_ms / 1000))
  } else if (current?.rate.mode === 'interval') {
    row.interval = Math.max(1, Math.round(current.rate.interval_ms / 1000))
  }
  quota.upsertCost({ group_code: group, interface: iface, ...row })
  return row
}

export type OperationPolicyPatch = {
  enabled?: boolean
  auth?: AuthMode | { mode?: AuthMode }
  auth_mode?: AuthMode
  cost?: number
  rate?: { count?: number; window_ms?: number; window_sec?: number; interval?: number; interval_ms?: number }
  interval?: number
  limit_count?: number
  window_sec?: number
  status?: number
}

export function updateOperationPolicy(deps: PolicyDeps, opId: string, patch: OperationPolicyPatch): EffectiveOperationPolicy {
  const parsed = parseOperationId(opId)
  if (!parsed) throw Object.assign(new Error(`非法操作标识：${opId}`), { statusCode: 400 })
  const current = resolveEffectivePolicy(deps, opId)
  if (!current) throw Object.assign(new Error(`操作不存在：${opId}`), { statusCode: 404 })
  if (!deps.quota) throw Object.assign(new Error('额度存储未接'), { statusCode: 501 })

  const { kind, resourceId, action } = parsed
  const group = costGroupOf(kind, resourceId)

  const authRaw = typeof patch.auth === 'string' ? patch.auth : patch.auth?.mode ?? patch.auth_mode
  if (authRaw !== undefined) {
    if (!(AUTH_MODES as readonly string[]).includes(authRaw)) {
      throw Object.assign(new Error(`非法鉴权模式：${authRaw}`), { statusCode: 400 })
    }
  }

  const row = ensureCostRow(deps, group, action, current)
  let changed = Boolean(patch.enabled !== undefined || patch.cost !== undefined || patch.status !== undefined || patch.interval !== undefined || patch.limit_count !== undefined || patch.window_sec !== undefined || patch.rate !== undefined || authRaw !== undefined)
  if (patch.enabled !== undefined) row.status = patch.enabled ? 1 : 0
  if (patch.status !== undefined) row.status = patch.status === 0 ? 0 : 1
  if (authRaw !== undefined) row.auth_mode = authRaw
  if (patch.cost !== undefined) {
    if (!Number.isFinite(patch.cost) || patch.cost < 0) throw Object.assign(new Error('cost 必须是非负数字'), { statusCode: 400 })
    row.cost = Math.trunc(patch.cost)
  }
  const ratePatch = patch.rate
  const count = ratePatch?.count ?? patch.limit_count
  const windowSec = ratePatch?.window_sec ?? (ratePatch?.window_ms !== undefined ? Math.max(1, Math.round(ratePatch.window_ms / 1000)) : patch.window_sec)
  const interval = ratePatch?.interval ?? (ratePatch?.interval_ms !== undefined ? Math.max(0, Math.round(ratePatch.interval_ms / 1000)) : patch.interval)
  if (count !== undefined) row.limit_count = Math.max(0, Math.trunc(count))
  if (windowSec !== undefined) row.window_sec = Math.max(1, Math.trunc(windowSec))
  if (interval !== undefined) row.interval = Math.max(0, Math.trunc(interval))
  // 面板按窗口次数改限流时（包括设 0=不限），要把旧的固定间隔档一起清掉，否则 0 仍会落回旧间隔
  if (
    (ratePatch && ratePatch.count !== undefined && ratePatch.interval === undefined && ratePatch.interval_ms === undefined) ||
    (patch.limit_count !== undefined && patch.interval === undefined)
  ) {
    row.interval = 0
  }
  if (changed) {
    deps.quota.upsertCost({ group_code: group, interface: action, ...row })
  }
  return resolveEffectivePolicy(deps, opId) as EffectiveOperationPolicy
}

export function createOperationId(kind: ExtensionKind, resourceId: string, action: string): string {
  return makeOperationId(kind, resourceId, action)
}

export type OperationView = {
  id: string
  operation_id: string
  kind: ExtensionKind
  resource_kind: ExtensionKind
  resource_id: string
  resource: string
  action: string
  name: string
  display: string
  description: string
  method: string
  path: string
  enabled: boolean
  auth_mode: AuthMode
  cost: number
  rate: EffectiveOperationPolicy['rate']
  params: string[]
  required: string[]
  required_params: string[]
  extension_version: string
  extension_state: string
  profile: OperationProfile
  policy: EffectiveOperationPolicy
}

export function listOperationViews(deps: PolicyDeps, filter: { kind?: string; resource?: string; q?: string } = {}): OperationView[] {
  const out: OperationView[] = []
  for (const entry of deps.host.registryRef.list()) {
    if (filter.kind && filter.kind !== 'source') continue
    for (const action of entry.meta.actions) {
      const id = makeOperationId('source', entry.code, action)
      if (filter.resource && filter.resource !== entry.code && filter.resource !== `source:${entry.code}`) continue
      const policy = resolveEffectivePolicy(deps, id)
      if (!policy) continue
      const op = {
        id,
        operation_id: id,
        kind: 'source' as const,
        resource_kind: 'source' as const,
        resource_id: entry.code,
        resource: `source:${entry.code}`,
        action,
        name: action,
        display: `${entry.meta.display}/${action}`,
        description: entry.meta.description ?? '',
        method: 'GET',
        path: `/${entry.code}/${action}`,
        enabled: policy.enabled,
        auth_mode: policy.auth.mode,
        cost: policy.cost.value,
        rate: policy.rate,
        params: [...(entry.params?.[action] ?? [])],
        required: [...(entry.meta.required_params?.[action] ?? [])],
        required_params: [...(entry.meta.required_params?.[action] ?? [])],
        extension_version: entry.version,
        extension_state: entry.state,
        profile: policy.profile,
        policy,
      }
      out.push(op)
    }
  }
  for (const svc of deps.host.serviceInfo()) {
    if (filter.kind && filter.kind !== 'service') continue
    if (filter.resource && filter.resource !== svc.id && filter.resource !== `service:${svc.id}`) continue
    for (const op of svc.operations) {
      const id = makeOperationId('service', svc.id, op.id)
      const policy = resolveEffectivePolicy(deps, id)
      if (!policy) continue
      out.push({
        id,
        operation_id: id,
        kind: 'service',
        resource_kind: 'service',
        resource_id: svc.id,
        resource: `service:${svc.id}`,
        action: op.id,
        name: op.id,
        display: op.display,
        description: op.description || svc.name,
        method: op.method,
        path: op.path,
        enabled: policy.enabled,
        auth_mode: policy.auth.mode,
        cost: policy.cost.value,
        rate: policy.rate,
        params: op.params,
        required: op.required,
        required_params: op.required,
        extension_version: svc.version,
        extension_state: svc.state,
        profile: policy.profile,
        policy,
      })
    }
  }
  const q = filter.q?.trim().toLowerCase()
  return q
    ? out.filter((o) => `${o.id} ${o.display} ${o.path} ${o.description}`.toLowerCase().includes(q))
    : out
}

export function listResourceViews(deps: PolicyDeps, kind?: string) {
  const out: Array<Record<string, unknown>> = []
  if (!kind || kind === 'source') {
    const dsStore = deps.dataSources as unknown as { listAll?(): Array<Record<string, unknown>>; get?(name: string): Record<string, unknown> | undefined } | undefined
    const rows = dsStore?.listAll?.() ?? []
    for (const row of rows) {
      const code = String(row['name'])
      const entry = deps.host.registryRef.get(code)
      out.push({
        id: `source:${code}`,
        resource: `source:${code}`,
        kind: 'source',
        resource_id: code,
        code,
        name: code,
        display: String(row['display_name'] ?? entry?.meta.display ?? code),
        display_name: String(row['display_name'] ?? entry?.meta.display ?? code),
        category: String(row['category'] ?? entry?.meta.category ?? ''),
        description: String(row['description'] ?? entry?.meta.description ?? ''),
        enabled: Number(row['status'] ?? 0) === 1,
        status: Number(row['status'] ?? 0),
        state: entry?.state ?? (row['status'] === 1 ? 'active' : 'disabled'),
        extension_state: entry?.state ?? 'absent',
        installed: entry !== undefined,
        extension_version: entry?.version ?? '',
        actions: entry?.meta.actions ?? [],
        operations: (entry?.meta.actions ?? []).map((a) => makeOperationId('source', code, a)),
        config: (entry?.meta.settings ?? []).map((s) => ({ key: s.key, type: s.type, description: s.description, sensitive: s.sensitive === true })),
      })
    }
  }
  if (!kind || kind === 'service') {
    for (const svc of deps.host.serviceInfo()) {
      out.push({
        id: `service:${svc.id}`,
        resource: `service:${svc.id}`,
        kind: 'service',
        resource_id: svc.id,
        code: svc.id,
        name: svc.id,
        display: svc.name,
        display_name: svc.name,
        description: svc.manifest?.description ?? '',
        enabled: svc.state === 'active',
        status: svc.state === 'active' ? 1 : 0,
        state: svc.state,
        extension_state: svc.state,
        installed: true,
        ready: svc.ready,
        extension_version: svc.version,
        actions: svc.operations.map((o) => o.id),
        operations: svc.operations.map((o) => makeOperationId('service', svc.id, o.id)),
        config: (svc.manifest?.config && Array.isArray(svc.manifest.config) ? svc.manifest.config : svc.manifest?.settings ?? []).map((s) => {
          const raw = s.sensitive ? '' : deps.settings?.get(s.key)
          return {
            key: s.key,
            type: s.type,
            description: s.description,
            sensitive: s.sensitive === true,
            value: raw !== undefined && raw !== '' ? raw : String(s.default ?? ''),
          }
        }),
        diagnostics: svc.diagnostics ?? (svc.lastError ? { last_error: svc.lastError } : undefined),
      })
    }
  }
  return out
}
