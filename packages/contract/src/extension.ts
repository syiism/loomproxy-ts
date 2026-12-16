// 扩展包与统一治理域的契约：扩展包（source|service）→ 资源（source:<code>|service:<id>）→ 操作。
// 平台治理策略只存在平台侧：扩展包只能声明自己提供哪些操作，不能声明/降低鉴权、额度与限流。
import { z } from 'zod'
import { settingDeclSchema } from './source-meta.ts'

export const EXTENSION_KINDS = ['source', 'service'] as const
export type ExtensionKind = (typeof EXTENSION_KINDS)[number]

export const AUTH_MODES = ['none', 'credential', 'session', 'admin'] as const
export type AuthMode = (typeof AUTH_MODES)[number]

export const OPERATION_PROFILES = ['legacy-source', 'legacy-comment', 'canonical'] as const
export type OperationProfile = (typeof OPERATION_PROFILES)[number]

export const serviceOperationSchema = z
  .object({
    id: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    method: z.string().min(1).optional(),
    path: z.string().min(1).optional(),
    display: z.string().optional(),
    description: z.string().optional(),
    params: z.array(z.string().min(1)).optional(),
    required: z.array(z.string().min(1)).optional(),
    required_params: z.array(z.string().min(1)).optional(),
    profile: z.enum(OPERATION_PROFILES).optional(),
    envelope: z.enum(['service', 'raw', 'bare']).optional(),
  })
  .passthrough()

export type ServiceOperationDecl = z.infer<typeof serviceOperationSchema>

export const serviceRouteSchema = serviceOperationSchema

export const serviceManifestSchema = z
  .object({
    kind: z.literal('service'),
    sdk_version: z.string().regex(/^[\^~]?\d+(\.\d+)*$/).optional(),
    version: z.string().regex(/^\d+\.\d+(\.\d+)?([-.][0-9A-Za-z.]+)*$/),
    isolation: z.enum(['in-process', 'worker']).optional(),
    entry: z.string().min(1).optional(),
    id: z.string().regex(/^[a-z0-9_]+$/).optional(),
    display: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    profile: z.enum(OPERATION_PROFILES).optional(),
    routes: z.array(serviceRouteSchema).optional(),
    operations: z.union([z.array(serviceOperationSchema), z.record(z.record(z.unknown()))]).optional(),
    requirements: z.record(z.unknown()).optional(),
    config: z.union([z.array(settingDeclSchema), z.record(z.unknown())]).optional(),
    settings: z.array(settingDeclSchema).optional(),
    diagnostics: z.unknown().optional(),
    meta: z.object({ code: z.string().optional(), display: z.string().optional(), description: z.string().optional() }).passthrough().optional(),
  })
  .passthrough()

export type ServiceManifest = z.infer<typeof serviceManifestSchema>

export const SERVICE_DEFAULT_OPERATION_PATH = '/:id'

export function resourceRef(kind: ExtensionKind, id: string): string {
  return `${kind}:${id}`
}

export function operationId(kind: ExtensionKind, id: string, op: string): string {
  return `${kind}.${id}.${op}`
}

export function parseOperationId(raw: string): { kind: ExtensionKind; resourceId: string; action: string } | undefined {
  const m = /^(source|service)\.([a-z0-9_]+)\.(.+)$/.exec(raw)
  if (!m) return undefined
  return { kind: m[1] as ExtensionKind, resourceId: m[2] as string, action: m[3] as string }
}

export type PolicyOrigin = 'platform' | 'resource' | 'operation' | 'legacy-comment' | 'legacy-source'

export type EffectiveOperationPolicy = {
  operation_id: string
  resource: string
  kind: ExtensionKind
  profile: OperationProfile
  enabled: boolean
  enabled_origin: PolicyOrigin
  auth: { mode: AuthMode; origin: PolicyOrigin }
  cost: { value: number; origin: PolicyOrigin }
  rate: {
    mode: 'none' | 'window' | 'interval'
    count: number
    window_ms: number
    interval_ms: number
    origin: PolicyOrigin
  }
  quota: { unlimited: boolean; scope: 'source' | 'resource'; origin: PolicyOrigin }
  package_cannot_override: true
}
