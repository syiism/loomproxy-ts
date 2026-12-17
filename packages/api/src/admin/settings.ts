// 管理面 · 设置域：平台设置与书源导入状态。个人级数据源地址已随待办收口。

import type { FastifyInstance } from 'fastify'
import { fail, ok } from '@loomproxy/contract'
import { resolveIdentity } from '../auth.ts'
import type { AdminContext } from './shared.ts'

export function registerSettingsRoutes(app: FastifyInstance, deps: AdminContext): void {
  const { config, stores, guard, unavailable } = deps

  // ---- 设置 ----
  app.get('/admin/settings', async (req, reply) => {
    if (!(await guard(req, reply))) return
    // 形状与 Go 的 ListSettings 一致：**items**（不是 list）+ sensitive_keys；
    // 源声明位里的设置项带上 source/source_display，面板据此把它们归到各自的源卡片。
    const rows = stores.settings?.list() ?? []
    const declared = new Map<string, { code: string; display: string }>()
    for (const entry of deps.host?.registryRef.list() ?? []) {
      for (const decl of entry.meta.settings ?? []) declared.set(decl.key, { code: entry.code, display: entry.meta.display })
    }
    // 服务包声明的 config 键由资源管理页维护，不再落进设置页「自定义配置」兜底卡
    const serviceDeclared = new Map<string, { code: string; display: string }>()
    for (const svc of deps.host?.serviceInfo() ?? []) {
      const raw = svc.manifest?.config
      const decls = Array.isArray(raw) ? raw : svc.manifest?.settings ?? []
      for (const decl of decls) serviceDeclared.set(decl.key, { code: `service:${svc.id}`, display: svc.name })
    }
    const items = rows.map((r) => {
      const src = declared.get(r.key)
      const svc = serviceDeclared.get(r.key)
      return {
        ...r,
        ...(src ? { source: src.code, source_display: src.display } : {}),
        ...(svc ? { service: svc.code, service_display: svc.display } : {}),
      }
    })
    return ok({ items, sensitive_keys: stores.settings?.sensitiveKeys() ?? [] })
  })
  app.post('/admin/settings', async (req, reply) => {
    if (!(await guard(req, reply))) return
    const b = (req.body ?? {}) as { key?: string; value?: string; type?: string; description?: string; sensitive?: boolean }
    if (!b.key || !b.type) {
      reply.code(400).send(fail(config.errorCode, '缺少 key 或 type'))
      return
    }
    const settings = stores.settings as unknown as { upsertRaw?: (i: { key: string; value: string; type: string; description: string; sensitive?: boolean }) => void }
    if (!settings?.upsertRaw) return unavailable(reply, '设置存储未接')
    try {
      settings.upsertRaw({ key: b.key, value: b.value ?? '', type: b.type, description: b.description ?? '', sensitive: !!b.sensitive })
    } catch (e) {
      reply.code(400).send(fail(config.errorCode, e instanceof Error ? e.message : '写入失败'))
      return
    }
    return ok({})
  })
  app.put('/admin/settings/:key', async (req, reply) => {
    if (!(await guard(req, reply))) return
    const { key } = req.params as { key: string }
    const b = (req.body ?? {}) as { value?: string }
    try {
      stores.settings?.set(key, b.value ?? '')
    } catch (e) {
      reply.code(400).send(fail(config.errorCode, e instanceof Error ? e.message : '写入失败'))
      return
    }
    return ok({})
  })
  app.delete('/admin/settings/:key', async (req, reply) => {
    if (!(await guard(req, reply))) return
    const { key } = req.params as { key: string }
    const settings = stores.settings as unknown as { remove?: (k: string) => boolean }
    settings?.remove?.(key)
    return ok({})
  })

  // 导入入口：书源文件是否托管就位（就位才在面板显示提示；rc 路径与 Go 版同形）
  app.get('/user/import-config', async (req, reply) => {
    const id = await resolveIdentity(req, config, deps.stores ?? {})
    if (id.userId === undefined) {
      reply.code(401).send(fail(401, '请先登录'))
      return
    }
    const { existsSync } = await import('node:fs')
    const { join } = await import('node:path')
    const rel = '/data/shuyuan/bookSource.json'
    const ready = existsSync(join(config.dataDir, 'shuyuan', 'bookSource.json'))
    return ok({ book_source_path: rel, ready })
  })
}
