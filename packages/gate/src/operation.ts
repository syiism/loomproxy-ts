// 统一治理闸：源操作与服务操作走同一组判定函数，只按兼容档位保留旧顺序与旧文案。
// 平台策略是唯一事实：扩展包 manifest 里的任何鉴权/额度/限流声明都不参与这里。
import type { AuthMode, OperationProfile } from '@loomproxy/contract'
import type { LimitSpec, RateLimiter } from './ratelimit.ts'

export type GateResult = { ok: true } | { ok: false; status: number; msg: string }

export function gateBlockedIP(blocked: boolean): GateResult {
  if (!blocked) return { ok: true }
  return { ok: false, status: 403, msg: '你的 IP 已被拉黑，请联系管理员' }
}

export function gateAuth(input: {
  profile: OperationProfile
  authMode: AuthMode
  authEnabled: boolean
  whitelisted: boolean
  hasCredential: boolean
  userId?: number
  envKey: boolean
  roles: string[]
}): GateResult {
  if (input.profile === 'legacy-comment') {
    if (input.authMode === 'none') return { ok: true }
    if (input.userId === undefined || input.envKey) {
      return { ok: false, status: 401, msg: '评论服务需要登录会话' }
    }
    if (input.authMode === 'admin' && !input.roles.includes('admin')) {
      return { ok: false, status: 403, msg: '需要管理员权限' }
    }
    return { ok: true }
  }
  if (input.profile === 'legacy-source') {
    if (input.authEnabled && !input.hasCredential && !input.whitelisted) {
      return {
        ok: false,
        status: 401,
        msg: '缺少鉴权凭证（Authorization Bearer / Cookie / X-API-Key / api_key）',
      }
    }
    return { ok: true }
  }
  // canonical：按平台解析出的 auth_mode 判；none 只放过明确配置为 none 的操作
  switch (input.authMode) {
    case 'none':
      return { ok: true }
    case 'credential':
      if (!input.hasCredential) {
        return {
          ok: false,
          status: 401,
          msg: '缺少鉴权凭证（Authorization Bearer / Cookie / X-API-Key / api_key）',
        }
      }
      return { ok: true }
    case 'session':
      if (input.userId === undefined || input.envKey) {
        return { ok: false, status: 401, msg: '该接口需要登录会话' }
      }
      return { ok: true }
    case 'admin':
      if (!input.roles.includes('admin')) return { ok: false, status: 403, msg: '需要管理员权限' }
      return { ok: true }
    default:
      return { ok: false, status: 401, msg: '缺少鉴权凭证' }
  }
}

export function gateRate(
  limiter: RateLimiter,
  keys: readonly string[],
  spec: LimitSpec | undefined,
  profile: OperationProfile,
): GateResult {
  if (!spec || keys.length === 0) return { ok: true }
  // IP 与用户双维度都要放行（先判 IP 再判用户，旧口径不变）
  for (const key of keys) {
    if (!limiter.allow(key, spec)) {
      return {
        ok: false,
        status: 429,
        msg: profile === 'legacy-comment' ? '评论请求过于频繁，请稍后再试' : '接口请求过于频繁，请稍后重试',
      }
    }
  }
  return { ok: true }
}

export function gateQuota(input: {
  profile: OperationProfile
  cost: number
  limit: number
  used: number
  resourceLabel: string
}): GateResult {
  if (input.cost <= 0) return { ok: true }
  if (input.limit < 0) return { ok: true }
  if (input.used + input.cost <= input.limit) return { ok: true }
  if (input.profile === 'legacy-comment') {
    return { ok: false, status: 429, msg: '评论服务今日额度已用完，请联系管理员调整套餐' }
  }
  return {
    ok: false,
    status: 429,
    msg: `今日 ${input.resourceLabel} 额度已用完（${input.used}/${input.limit}），请明日再来或联系管理员调整套餐`,
  }
}

/** 计费只认成功且非带内失败；带内错误是 HTTP 200 也不算成功 */
export function billableOutcome(input: { success: boolean; inBandError: boolean; cost: number }): boolean {
  return input.success && !input.inBandError && input.cost > 0
}

/** 限流规格从 quotaExtra 形状归一成 RateLimiter 口径 */
export function limitSpecOf(spec: { intervalMs?: number; count?: number; windowMs?: number }): LimitSpec | undefined {
  if (spec.count !== undefined && spec.windowMs !== undefined) return { count: spec.count, windowMs: spec.windowMs }
  if (spec.intervalMs !== undefined) return { intervalMs: spec.intervalMs }
  return undefined
}
