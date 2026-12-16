// 管理面 · 扩展包 / 资源 / 操作（统一治理入口）。
// 旧域（源插件、数据源、接口消耗、评论治理）都作为这里的投影或兼容适配保留。
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { fail, ok, type ExtensionKind } from '@loomproxy/contract'
import { setRankPublic } from './shared.ts'
import type { AdminContext } from './shared.ts'
import {
  COMMENT_ENDPOINTS,
  listOperationViews,
  listResourceViews,
  resolveEffectivePolicy,
  updateOperationPolicy,
  type OperationPolicyPatch,
  type PolicyDeps,
} from '../policy.ts'

function policyDepsOf(deps: AdminContext): PolicyDeps {
  return {
    config: deps.config,
    host: deps.host!,
    ...(deps.stores.settings ? { settings: deps.stores.settings } : {}),
    ...(deps.stores.quota ? { quota: deps.stores.quota } : {}),
    ...(deps.stores.quotaExtra ? { quotaExtra: deps.stores.quotaExtra } : {}),
    dataSources: (deps.dataSources ?? deps.stores.dataSources) as unknown as PolicyDeps['dataSources'],
  }
}

function sourceExtensionOf(deps: AdminContext, code: string): Record<string, unknown> | undefined {
  const host = deps.host!
  const info = host.info().find((i) => i.code === code)
  const entry = host.registryRef.get(code)
  if (!info && !entry) return undefined
  const meta = entry?.meta
  const actions = meta?.actions ?? []
  const state = info?.state ?? entry?.state ?? 'failed'
  return {
    kind: 'source',
    id: code,
    code,
    resource: `source:${code}`,
    display: meta?.display ?? code,
    description: meta?.description ?? '',
    category: meta?.category ?? '',
    version: info?.version ?? entry?.version ?? '-',
    state,
    isolation: info?.isolation ?? entry?.isolation ?? 'in-process',
    generation: info?.generation ?? entry?.generation ?? 0,
    loads: info?.loads ?? 0,
    inflight: info?.inflight ?? 0,
    dir: info?.dir ?? '',
    ...(info?.last_error ? { last_error: info.last_error } : {}),
    ...(entry?.lastError && !info?.last_error ? { last_error: entry.lastError } : {}),
    operations: actions.map((action) => ({
      id: `source.${code}.${action}`,
      action,
      method: 'GET',
      path: `/${code}/${action}`,
      display: action,
      params: entry?.params?.[action] ?? [],
      required: meta?.required_params?.[action] ?? [],
    })),
    config: (meta?.settings ?? []).map((s) => ({
      key: s.key,
      type: s.type,
      default: s.sensitive ? '' : s.default,
      description: s.description,
      sensitive: s.sensitive === true,
    })),
    diagnostics: {
      registered: !!entry,
      active: entry?.state === 'active',
      ...(info?.last_error ? { last_error: info.last_error } : {}),
    },
  }
}

function serviceExtensionOf(deps: AdminContext, id: string): Record<string, unknown> | undefined {
  const svc = deps.host!.getService(id)
  if (!svc) return undefined
  const configRaw = svc.manifest?.config
  const config = Array.isArray(configRaw) ? configRaw : svc.manifest?.settings ?? []
  return {
    kind: 'service',
    id: svc.id,
    code: svc.id,
    resource: `service:${svc.id}`,
    display: svc.name,
    description: svc.manifest?.description ?? '',
    version: svc.version,
    state: svc.state,
    isolation: svc.isolation,
    generation: svc.generation,
    loads: svc.loads,
    inflight: svc.inflight,
    ready: svc.ready,
    ...(svc.lastError ? { last_error: svc.lastError } : {}),
    operations: svc.operations.map((op) => ({
      id: `service.${svc.id}.${op.id}`,
      action: op.id,
      method: op.method,
      path: op.path,
      display: op.display,
      description: op.description,
      params: op.params,
      required: op.required,
      profile: op.profile,
    })),
    config: config.map((s) => ({
      key: s.key,
      type: s.type,
      default: s.sensitive ? '' : s.default,
      description: s.description,
      sensitive: s.sensitive === true,
    })),
    diagnostics: svc.diagnostics ?? (svc.lastError ? { last_error: svc.lastError } : undefined),
  }
}

function allExtensions(deps: AdminContext): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const info of deps.host!.info()) {
    const ext = sourceExtensionOf(deps, info.code)
    if (ext) out.push(ext)
  }
  for (const svc of deps.host!.serviceInfo()) {
    const ext = serviceExtensionOf(deps, svc.id)
    if (ext) out.push(ext)
  }
  for (const code of deps.host!.availableCodes()) {
    const kind = deps.host!.kindOfDirPublic(code)
    const ext = kind === 'source' ? sourceExtensionOf(deps, code) : undefined
    out.push({
      ...(ext ?? { kind, id: code, code, resource: `${kind}:${code}`, display: code, version: '—' }),
      state: 'unloaded',
      operations: [],
      diagnostics: { registered: false, unloaded: true },
    })
  }
  return out.sort((a, b) => String(a['kind']).localeCompare(String(b['kind'])) || String(a['id']).localeCompare(String(b['id'])))
}

function findExtension(deps: AdminContext, kind: string | undefined, id: string): { kind: ExtensionKind; id: string } | undefined {
  if (kind === 'source' || kind === 'service') {
    if (kind === 'source' && !deps.host!.registryRef.get(id) && !deps.host!.availableCodes().includes(id)) return undefined
    if (kind === 'service' && !deps.host!.getService(id) && !deps.host!.availableCodes().includes(id)) return undefined
    return { kind, id }
  }
  if (deps.host!.getService(id)) return { kind: 'service', id }
  if (deps.host!.registryRef.get(id) || deps.host!.availableCodes().includes(id)) return { kind: 'source', id }
  return undefined
}

export function registerExtensionRoutes(app: FastifyInstance, deps: AdminContext): void {
  const { config, stores, guard } = deps
  const host = deps.host!

  const admin = async (req: FastifyRequest, reply: FastifyReply): Promise<boolean> => {
    return await guard(req, reply)
  }

  // ---- 评论治理兼容读数（旧面板/脚本仍读这一条；数据来自 service:comment 资源与旧设置投影）----
  app.get('/admin/comment/status', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const svc = host.getService('comment')
    const assembled = !!svc && svc.ready && svc.state !== 'unready' && svc.state !== 'failed'
    const enabledSetting = stores.settings?.getBool('fq_comment_enabled', true) ?? false
    const enabled = enabledSetting && svc?.state !== 'disabled'
    return ok({
      assembled,
      enabled,
      auth_required: stores.settings?.getBool('fq_comment_auth_required', true) ?? true,
      para_offset: stores.settings?.getInt('fq_comment_para_offset', 0) ?? 0,
      rate_per_min: stores.settings?.getInt('fq_comment_rate_per_min', 30) ?? 30,
      endpoints: [...COMMENT_ENDPOINTS],
    })
  })

  // ---- 扩展包 ----
  app.get('/admin/extensions', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const qs = req.query as { kind?: string }
    let items = allExtensions(deps)
    if (qs.kind === 'source' || qs.kind === 'service') items = items.filter((e) => e['kind'] === qs.kind)
    return ok({
      extensions: items,
      items,
      sources: items.filter((e) => e['kind'] === 'source'),
      services: items.filter((e) => e['kind'] === 'service'),
    })
  })

  app.get('/admin/extensions/available', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const items = deps.host!.availableCodes().map((code) => ({
      kind: deps.host!.kindOfDirPublic(code),
      id: code,
      code,
      state: 'unloaded',
      version: '—',
    }))
    return ok(items)
  })

  app.post('/admin/extensions/install-package', { bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
    if (!(await admin(req, reply))) return
    const b = (req.body ?? {}) as { package?: string; kind?: string }
    if (!b.package || typeof b.package !== 'string') {
      reply.code(400).send(fail(config.errorCode, '缺少 package（zip 的 base64）'))
      return
    }
    if (!/^[A-Za-z0-9+/=\s]+$/.test(b.package)) {
      reply.code(400).send(fail(config.errorCode, 'package 不是合法的 base64'))
      return
    }
    const bytes = Buffer.from(b.package, 'base64')
    if (bytes.length === 0) {
      reply.code(400).send(fail(config.errorCode, 'package 解出来是空的'))
      return
    }
    try {
      const info = await host.installPackage({ bytes: new Uint8Array(bytes) })
      const svc = host.getService(info.code)
      const kind = svc ? 'service' : 'source'
      const state = svc ? svc.state : info.state
      return ok({
        ...info,
        state,
        ...(svc?.lastError ? { last_error: svc.lastError } : {}),
        kind,
        id: info.code,
        resource: `${kind}:${info.code}`,
      })
    } catch (e) {
      reply.code(400).send(fail(config.errorCode, e instanceof Error ? e.message : String(e)))
    }
  })

  const reloadAll = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!(await admin(req, reply))) return
    const results: Array<Record<string, unknown>> = []
    for (const info of host.info()) {
      try {
        results.push({ ...(await host.reload(info.code)), kind: 'source' })
      } catch (e) {
        results.push({ code: info.code, kind: 'source', state: 'failed', last_error: e instanceof Error ? e.message : String(e) })
      }
    }
    for (const svc of host.serviceInfo()) {
      if (!host.availableCodes().includes(svc.id) && svc.version.endsWith('-compat')) {
        // 兼容注入的服务没有磁盘源码，跳过 reload
        results.push({ code: svc.id, id: svc.id, kind: 'service', state: svc.state, version: svc.version })
        continue
      }
      try {
        const next = await host.reloadServiceById(svc.id)
        results.push({ code: svc.id, id: svc.id, kind: 'service', state: next.state, version: next.version, generation: next.generation })
      } catch (e) {
        results.push({ code: svc.id, id: svc.id, kind: 'service', state: 'failed', last_error: e instanceof Error ? e.message : String(e) })
      }
    }
    return ok(results)
  }
  app.post('/admin/extensions/reload-all', reloadAll)

  const actionOf = async (req: FastifyRequest, reply: FastifyReply, kindHint: string | undefined, id: string, action: string) => {
    if (!(await admin(req, reply))) return
    const found = findExtension(deps, kindHint, id)
    if (!found) {
      reply.code(404).send(fail(config.errorCode, `扩展包不存在：${id}`))
      return
    }
    try {
      if (action === 'reload' || action === 'register') {
        const qs = req.query as { force?: string }
        const force = ['1', 'true', 'yes', 'on'].includes(String(qs.force ?? '').toLowerCase())
        if (found.kind === 'service' && host.getService(found.id)?.version.endsWith('-compat')) {
          return ok({ id: found.id, kind: 'service', state: host.getService(found.id)?.state, version: host.getService(found.id)?.version })
        }
        const info = await host.reload(found.id, { force })
        return ok({ ...info, id: found.id, kind: found.kind })
      }
      if (action === 'enable') {
        if (found.kind === 'service') {
          const svc = host.getService(found.id)
          if (!svc) {
            // unloaded 服务：从磁盘重新加载
            const info = await host.reload(found.id)
            return ok({ ...info, id: found.id, kind: 'service' })
          }
          if (svc.state === 'disabled') host.enableService(found.id)
          else if (svc.state === 'failed') await host.reload(found.id)
          if (found.id === 'comment' && stores.settings) stores.settings.set('fq_comment_enabled', 'true')
          return ok({ ...(serviceExtensionOf(deps, found.id) ?? { id: found.id, kind: 'service' }) })
        }
        if (stores.dataSources) {
          const ds = stores.dataSources as unknown as { setStatus?(name: string, status: number): void; listAll?(): Array<{ id: number; name: string }>; update?(id: number, patch: Record<string, unknown>): void }
          const row = ds.listAll?.().find((r) => r.name === found.id)
          if (row && ds.update) ds.update(row.id, { status: 1 })
          else ds.setStatus?.(found.id, 1)
        }
        const cur = host.registryRef.get(found.id)
        const info = !cur
          ? await host.reload(found.id)
          : cur.state === 'disabled'
            ? host.enable(found.id)
            : host.info().find((i) => i.code === found.id)
        return ok({ id: found.id, kind: 'source', ...(info ?? { state: 'active' }) })
      }
      if (action === 'disable') {
        if (found.kind === 'service') {
          if (host.getService(found.id)?.state !== 'disabled') host.disableService(found.id)
          if (found.id === 'comment' && stores.settings) stores.settings.set('fq_comment_enabled', 'false')
          return ok({ id: found.id, kind: 'service', state: 'disabled' })
        }
        if (stores.dataSources) {
          const ds = stores.dataSources as unknown as { listAll?(): Array<{ id: number; name: string }>; update?(id: number, patch: Record<string, unknown>): void }
          const row = ds.listAll?.().find((r) => r.name === found.id)
          if (row && ds.update) ds.update(row.id, { status: 0 })
        }
        if (host.registryRef.get(found.id)?.state !== 'disabled') host.disable(found.id)
        return ok({ id: found.id, kind: 'source', state: 'disabled' })
      }
      if (action === 'unload') {
        await host.unload(found.id)
        return ok({ id: found.id, kind: found.kind, state: 'unloaded' })
      }
      reply.code(404).send(fail(config.errorCode, `未知操作：${action}`))
    } catch (e) {
      reply.code(400).send(fail(config.errorCode, e instanceof Error ? e.message : String(e)))
    }
  }

  const diagnosticOf = (kind: ExtensionKind, id: string): Record<string, unknown> | undefined => {
    const ext = kind === 'source' ? sourceExtensionOf(deps, id) : serviceExtensionOf(deps, id)
    if (!ext) return undefined
    const ops = listOperationViews(policyDepsOf(deps), { kind, resource: `${kind}:${id}` })
    return {
      extension: ext,
      resource: kind === 'source' ? `source:${id}` : `service:${id}`,
      state: ext['state'],
      last_error: ext['last_error'],
      operations: ops.map((o) => ({ id: o.id, path: o.path, method: o.method, enabled: o.enabled, policy: o.policy })),
      diagnostics: ext['diagnostics'],
    }
  }

  app.get('/admin/extensions/:id/diagnostics', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const { id } = req.params as { id: string }
    const found = findExtension(deps, undefined, id)
    if (!found) {
      reply.code(404).send(fail(config.errorCode, `扩展包不存在：${id}`))
      return
    }
    return ok(diagnosticOf(found.kind, id))
  })
  app.get('/admin/extensions/:kind/:id/diagnostics', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const { kind, id } = req.params as { kind: string; id: string }
    if (kind !== 'source' && kind !== 'service') {
      reply.code(400).send(fail(config.errorCode, 'kind 只能是 source 或 service'))
      return
    }
    const found = findExtension(deps, kind, id)
    if (!found) {
      reply.code(404).send(fail(config.errorCode, `扩展包不存在：${id}`))
      return
    }
    return ok(diagnosticOf(found.kind, id))
  })

  for (const action of ['reload', 'enable', 'disable', 'unload', 'register'] as const) {
    app.post(`/admin/extensions/:id/${action}`, async (req, reply) => {
      const { id } = req.params as { id: string }
      await actionOf(req, reply, undefined, id, action)
    })
    app.post(`/admin/extensions/:kind/:id/${action}`, async (req, reply) => {
      const { kind, id } = req.params as { kind: string; id: string }
      await actionOf(req, reply, kind, id, action)
    })
  }

  // ---- 资源（数据源 + 服务，统一读写）----
  app.get('/admin/resources', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const qs = req.query as { kind?: string }
    const resources = listResourceViews(policyDepsOf(deps), qs.kind)
    return ok({
      resources,
      items: resources,
      total: resources.length,
      sources: resources.filter((r) => r['kind'] === 'source'),
      services: resources.filter((r) => r['kind'] === 'service'),
    })
  })

  const resourceViewOf = (kind: ExtensionKind, id: string): Record<string, unknown> | undefined => {
    return listResourceViews(policyDepsOf(deps), kind).find((r) => r['resource_id'] === id)
  }

  app.get('/admin/resources/:kind/:id', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const { kind, id } = req.params as { kind: string; id: string }
    if (kind !== 'source' && kind !== 'service') {
      reply.code(400).send(fail(config.errorCode, 'kind 只能是 source 或 service'))
      return
    }
    const view = resourceViewOf(kind, id)
    if (!view) {
      reply.code(404).send(fail(config.errorCode, '资源不存在'))
      return
    }
    return ok(view)
  })

  app.patch('/admin/resources/:kind/:id', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const { kind, id } = req.params as { kind: string; id: string }
    const body = (req.body ?? {}) as Record<string, unknown>
    if (kind === 'source') {
      const ds = stores.dataSources as unknown as {
        listAll?(): Array<{ id: number; name: string; display_name: string }>
        update?(id: number, patch: Record<string, unknown>): void
      }
      const row = ds?.listAll?.().find((r) => r.name === id)
      if (!row) {
        reply.code(404).send(fail(config.errorCode, '数据源不存在'))
        return
      }
      const patch: Record<string, unknown> = {}
      for (const k of ['display_name', 'category', 'description', 'sort_order'] as const) {
        if (body[k] !== undefined) patch[k] = body[k]
      }
      const statusInput = body['enabled'] !== undefined ? (body['enabled'] ? 1 : 0) : body['status']
      if (statusInput !== undefined) {
        if (statusInput !== 0 && statusInput !== 1) {
          reply.code(400).send(fail(config.errorCode, 'status 只能是 0 或 1'))
          return
        }
        patch['status'] = statusInput
      }
      if (body['clear_group']) patch['group_id'] = null
      else if (body['group_id'] !== undefined) patch['group_id'] = body['group_id']
      if (Object.keys(patch).length > 0 && ds.update) ds.update(row.id, patch)
      if (body['rank_public'] !== undefined && stores.settings) {
        setRankPublic(stores.settings, id, Boolean(body['rank_public']))
      }
      if (typeof body['base_url'] === 'string' && stores.sourceConfigs) {
        stores.sourceConfigs.setPlatform(id, body['base_url'].trim())
      }
      return ok({ ...(resourceViewOf('source', id) ?? {}), ...patch })
    }
    if (kind === 'service') {
      const svc = host.getService(id)
      if (!svc) {
        reply.code(404).send(fail(config.errorCode, '服务资源不存在'))
        return
      }
      const svcConfig = (body['config'] ?? {}) as Record<string, unknown>
      const flatConfig: Record<string, unknown> = { ...svcConfig }
      for (const key of ['enabled', 'auth_required', 'para_offset', 'rate_per_min']) {
        if (body[key] !== undefined) flatConfig[key] = body[key]
      }
      for (const [key, value] of Object.entries(flatConfig)) {
        if (!stores.settings) break
        const mapped = id === 'comment'
          ? ({ enabled: 'fq_comment_enabled', auth_required: 'fq_comment_auth_required', para_offset: 'fq_comment_para_offset', rate_per_min: 'fq_comment_rate_per_min' } as Record<string, string>)[key]
          : undefined
        const settingKey = mapped ?? key
        const existing = stores.settings.list().find((s) => s.key === settingKey)
        if (!existing) {
          // 只接受服务配置里声明过的键
          const declared = svc.manifest?.config
          const declaredKeys = Array.isArray(declared) ? declared.map((d) => d.key) : svc.manifest?.settings?.map((d) => d.key) ?? []
          if (!declaredKeys.includes(settingKey) && !mapped) continue
        }
        stores.settings.register([{ key: settingKey, type: typeof value === 'boolean' ? 'bool' : typeof value === 'number' ? 'number' : 'string', default: '', description: '服务配置' }])
        stores.settings.set(settingKey, typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value ?? ''))
      }
      if (body['status'] !== undefined || body['enabled'] !== undefined) {
        const want = body['enabled'] !== undefined ? Boolean(body['enabled']) : Number(body['status']) === 1
        if (svc.state === 'disabled' && want) host.enableService(id)
        if (svc.state !== 'disabled' && !want) host.disableService(id)
        if (id === 'comment' && stores.settings) stores.settings.set('fq_comment_enabled', want ? 'true' : 'false')
      }
      return ok(resourceViewOf('service', id) ?? {})
    }
    reply.code(400).send(fail(config.errorCode, 'kind 只能是 source 或 service'))
  })

  for (const action of ['enable', 'disable'] as const) {
    app.post(`/admin/resources/:kind/:id/${action}`, async (req, reply) => {
      if (!(await admin(req, reply))) return
      const { kind, id } = req.params as { kind: string; id: string }
      if (kind === 'source') {
        const ds = stores.dataSources as unknown as { listAll?(): Array<{ id: number; name: string }>; update?(id: number, patch: Record<string, unknown>): void }
        const row = ds?.listAll?.().find((r) => r.name === id)
        if (!row) {
          reply.code(404).send(fail(config.errorCode, '数据源不存在'))
          return
        }
        ds.update?.(row.id, { status: action === 'enable' ? 1 : 0 })
        return ok(resourceViewOf('source', id) ?? {})
      }
      if (kind === 'service') {
        const svc = host.getService(id)
        if (!svc) {
          reply.code(404).send(fail(config.errorCode, '服务资源不存在'))
          return
        }
        try {
          if (action === 'disable') {
            if (svc.state !== 'disabled') host.disableService(id)
            if (id === 'comment' && stores.settings) stores.settings.set('fq_comment_enabled', 'false')
          } else if (svc.state === 'disabled') {
            host.enableService(id)
            if (id === 'comment' && stores.settings) stores.settings.set('fq_comment_enabled', 'true')
          }
          return ok(resourceViewOf('service', id) ?? {})
        } catch (e) {
          reply.code(400).send(fail(config.errorCode, e instanceof Error ? e.message : String(e)))
          return
        }
      }
      reply.code(400).send(fail(config.errorCode, 'kind 只能是 source 或 service'))
    })
  }

  app.get('/admin/resources/:kind/:id/diagnostics', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const { kind, id } = req.params as { kind: string; id: string }
    if (kind !== 'source' && kind !== 'service') {
      reply.code(400).send(fail(config.errorCode, 'kind 只能是 source 或 service'))
      return
    }
    const diag = diagnosticOf(kind, id)
    if (!diag) {
      reply.code(404).send(fail(config.errorCode, '资源不存在'))
      return
    }
    return ok({ ...diag, resource_view: resourceViewOf(kind, id) })
  })

  // ---- 操作（源动作 + 服务端点统一治理）----
  app.get('/admin/operations', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const qs = req.query as { kind?: string; resource?: string; q?: string; keyword?: string }
    const operations = listOperationViews(policyDepsOf(deps), {
      ...(qs.kind ? { kind: qs.kind } : {}),
      ...(qs.resource ? { resource: qs.resource } : {}),
      ...(qs.q || qs.keyword ? { q: qs.q ?? qs.keyword } : {}),
    })
    return ok({ operations, items: operations, total: operations.length })
  })

  app.get('/admin/operations/:id', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const { id } = req.params as { id: string }
    const op = listOperationViews(policyDepsOf(deps)).find((o) => o.id === id)
    if (!op) {
      reply.code(404).send(fail(config.errorCode, `操作不存在：${id}`))
      return
    }
    return ok(op)
  })

  app.get('/admin/operations/:id/effective-policy', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const { id } = req.params as { id: string }
    const policy = resolveEffectivePolicy(policyDepsOf(deps), id)
    if (!policy) {
      reply.code(404).send(fail(config.errorCode, `操作不存在：${id}`))
      return
    }
    return ok(policy)
  })

  app.get('/admin/operations/:id/diagnostics', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const { id } = req.params as { id: string }
    const policy = resolveEffectivePolicy(policyDepsOf(deps), id)
    const op = listOperationViews(policyDepsOf(deps)).find((o) => o.id === id)
    if (!policy || !op) {
      reply.code(404).send(fail(config.errorCode, `操作不存在：${id}`))
      return
    }
    const extDiag = diagnosticOf(op.kind, op.resource_id)
    return ok({
      operation: op,
      policy,
      diagnostics: {
        extension: extDiag?.['extension'],
        extension_diagnostics: extDiag?.['diagnostics'],
        resource: op.resource,
        operation_id: id,
      },
    })
  })

  app.patch('/admin/operations/:id', async (req, reply) => {
    if (!(await admin(req, reply))) return
    const { id } = req.params as { id: string }
    try {
      const policy = updateOperationPolicy(policyDepsOf(deps), id, (req.body ?? {}) as OperationPolicyPatch)
      const op = listOperationViews(policyDepsOf(deps)).find((o) => o.id === id)
      return ok({ ...policy, operation: op })
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode ?? 400
      reply.code(status).send(fail(config.errorCode, e instanceof Error ? e.message : String(e)))
    }
  })
}
