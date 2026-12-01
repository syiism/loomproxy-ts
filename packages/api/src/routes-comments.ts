// 评论服务路由：网关内新治理域，不占冻结的五动作数据面契约。
// 路径沿用 comment-viewer 内置适配器，前端零改动即可从“书源桥”迁到网关签名通道。
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { fail, ok, scrubQuery, UpstreamError } from '@loomproxy/contract'
import type { Config } from '@loomproxy/kernel'
import type { RateLimiter } from '@loomproxy/gate'
import type { CommentService } from '@loomproxy/comment'
import { resolveIdentity } from './auth.ts'
import { notWired, type ApiStores } from './stores.ts'

export type CommentRouteDeps = {
  config: Config
  stores: ApiStores
  comment?: CommentService
  limiter?: RateLimiter
}

type Query = Record<string, string | undefined>

function q(req: FastifyRequest): Query {
  return req.query as Query
}

function pick(query: Query, ...keys: string[]): string {
  for (const key of keys) {
    const v = query[key]
    if (typeof v === 'string' && v !== '') return v
  }
  return ''
}

function upstreamReply(reply: FastifyReply, config: Config, e: unknown): void {
  const status = e instanceof UpstreamError && e.statusCode === 504 ? 504 : 502
  const raw = e instanceof Error ? e.message : String(e)
  const msg = scrubQuery(raw).includes('://') ? '上游请求失败，请稍后重试' : scrubQuery(raw)
  reply.code(status).send(fail(config.errorCode, msg))
}

export function registerCommentRoutes(app: FastifyInstance, deps: CommentRouteDeps): void {
  const { config, stores, comment, limiter } = deps

  // 治理面板读数：只读，管理员可见。端点清单与设置值都来自一处，不让面板自己拼。
  app.get('/admin/comment/status', async (req, reply) => {
    const id = await resolveIdentity(req, config, {
      ...(stores.sessions ? { sessions: stores.sessions } : {}),
      ...(stores.apiKeys ? { apiKeys: stores.apiKeys } : {}),
      ...(stores.users ? { users: stores.users } : {}),
    })
    if (!id.roles.includes('admin')) {
      reply.code(403).send(fail(config.errorCode, '需要管理员权限'))
      return
    }
    return ok({
      assembled: !!comment,
      enabled: stores.settings?.getBool('fq_comment_enabled', true) ?? false,
      auth_required: stores.settings?.getBool('fq_comment_auth_required', true) ?? true,
      para_offset: stores.settings?.getInt('fq_comment_para_offset', 0) ?? 0,
      rate_per_min: stores.settings?.getInt('fq_comment_rate_per_min', 30) ?? 30,
      endpoints: ['/api/paragraph/bubbles', '/api/chapter_comments', '/api/comment_replies'],
    })
  })

  async function guard(req: FastifyRequest, reply: FastifyReply, action: string): Promise<boolean> {
    if (!comment) {
      const n = notWired('评论服务未装配（缺少番茄协议树）')
      reply.code(n.status).send(fail(config.errorCode, n.msg))
      return false
    }
    if (!stores.settings?.getBool('fq_comment_enabled', true)) {
      const n = notWired('评论服务已在系统设置中关闭')
      reply.code(n.status).send(fail(config.errorCode, n.msg))
      return false
    }
    if (stores.blockedIPs?.isBlocked(req.ip)) {
      reply.code(403).send(fail(config.errorCode, '你的 IP 已被拉黑，请联系管理员'))
      return false
    }
    // 鉴权可关：关掉后匿名也能取评论，但 IP 黑名单与限频照旧；治理读数仍只给管理员。
    const authRequired = stores.settings?.getBool('fq_comment_auth_required', true) ?? true
    if (authRequired) {
      const id = await resolveIdentity(req, config, {
        ...(stores.sessions ? { sessions: stores.sessions } : {}),
        ...(stores.apiKeys ? { apiKeys: stores.apiKeys } : {}),
        ...(stores.users ? { users: stores.users } : {}),
      })
      if (id.userId === undefined || id.envKey) {
        reply.code(401).send(fail(401, '评论服务需要登录会话'))
        return false
      }
    }
    const perMin = Math.max(1, stores.settings?.getInt('fq_comment_rate_per_min', 30) ?? 30)
    if (limiter && !limiter.allow(`ip:${req.ip}:comment:${action}`, { count: perMin, windowMs: 60_000 })) {
      reply.code(429).send(fail(config.errorCode, '评论请求过于频繁，请稍后再试'))
      return false
    }
    return true
  }

  app.get('/api/paragraph/bubbles', async (req, reply) => {
    if (!(await guard(req, reply, 'bubbles'))) return
    const query = q(req)
    const bookId = pick(query, 'book_id', 'bookId')
    const itemId = pick(query, 'item_id', 'itemId')
    if (!bookId || !itemId) {
      reply.code(400).send(fail(config.errorCode, '缺少 book_id 或 item_id'))
      return
    }
    try {
      return ok(await comment!.bubbles({ bookId, itemId }))
    } catch (e) {
      upstreamReply(reply, config, e)
    }
  })

  app.get('/api/chapter_comments', async (req, reply) => {
    if (!(await guard(req, reply, 'comments'))) return
    const query = q(req)
    const bookId = pick(query, 'book_id', 'bookId')
    const itemId = pick(query, 'item_id', 'itemId')
    if (!bookId || !itemId) {
      reply.code(400).send(fail(config.errorCode, '缺少 book_id 或 item_id'))
      return
    }
    try {
      return ok(
        await comment!.comments({
          bookId,
          itemId,
          paraIndex: Number(pick(query, 'para_index', 'paraId')) || 0,
          cursor: pick(query, 'cursor'),
          count: Number(pick(query, 'count')) || 20,
          sort: Number(pick(query, 'sort')) || 1,
        }),
      )
    } catch (e) {
      upstreamReply(reply, config, e)
    }
  })

  app.get('/api/comment_replies', async (req, reply) => {
    if (!(await guard(req, reply, 'replies')) || !comment) return
    const query = q(req)
    const commentId = pick(query, 'comment_id', 'commentId')
    const bookId = pick(query, 'book_id', 'bookId')
    const itemId = pick(query, 'item_id', 'itemId')
    if (!commentId || !bookId || !itemId) {
      reply.code(400).send(fail(config.errorCode, '缺少 comment_id、book_id 或 item_id'))
      return
    }
    try {
      return ok(
        await comment.replies({
          bookId,
          itemId,
          commentId,
          cursor: pick(query, 'cursor'),
          count: Number(pick(query, 'count')) || 20,
        }),
      )
    } catch (e) {
      upstreamReply(reply, config, e)
    }
  })
}
