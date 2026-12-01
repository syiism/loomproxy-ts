// 上游客户端：唯一出口是注入的 fetch（Upstream 门面），失败一律可判别并脱敏。
import { randomBytes } from 'node:crypto'
import { scrubQuery, UpstreamError } from '@loomproxy/contract'
import type { CommentClientDeps } from './ports.ts'
import {
  COMMENT_PATH,
  IDEA_PATH,
  REPLY_PATH,
  commentBody,
  commentHeaders,
  commentQuery,
  commentUrl,
  ideaBody,
  replyBody,
  type CommentInput,
} from './protocol.ts'
import { toBubbles, toCommentPage, toReplyPage, type Bubble } from './normalize.ts'

type Envelope = { code?: number; msg?: string; message?: string; data?: unknown }

function sanitize(message: string): string {
  const cleaned = scrubQuery(message)
  return cleaned.includes('://') ? '上游请求失败，请稍后重试' : cleaned
}

function upstreamError(e: unknown): UpstreamError {
  if (e instanceof UpstreamError) return e
  const raw = e instanceof Error ? e.message : String(e)
  const status = /timeout|超时|deadline/i.test(raw) ? 504 : 502
  return new UpstreamError(status, sanitize(raw), e)
}

export class CommentClient {
  private readonly deps: CommentClientDeps

  constructor(deps: CommentClientDeps) {
    this.deps = deps
  }

  private async post<T>(action: string, path: string, resourceId: string, body: Record<string, unknown>): Promise<T> {
    const session = await this.deps.sessions.acquire()
    const ts = String(Date.now())
    const url = commentUrl(path, resourceId, commentQuery(session, ts))
    const bodyText = JSON.stringify(body)
    const rand = randomBytes(4).readUInt32BE(0) >>> 0
    const headers = commentHeaders(url, bodyText, session, ts, this.deps.signer, String(rand))
    let raw: unknown
    try {
      raw = await this.deps.fetchFor(action).json(url, { method: 'POST', headers, body: bodyText, timeoutMs: 10_000 })
    } catch (e) {
      this.deps.sessions.report(e)
      throw upstreamError(e)
    }
    const res = raw as Envelope
    if (!res || typeof res !== 'object') {
      const e = upstreamError(new Error('上游返回非 JSON'))
      this.deps.sessions.report(e)
      throw e
    }
    if (res.code !== 0) {
      const e = upstreamError(new Error(res.msg || res.message || `上游 code=${String(res.code)}`))
      this.deps.sessions.report(e)
      throw e
    }
    this.deps.sessions.report(undefined)
    return res.data as T
  }

  async bubbles(itemId: string, itemVersion: string): Promise<{ bubbles: Bubble[]; itemVersion: string }> {
    const data = await this.post<unknown>('bubbles', IDEA_PATH, itemId, ideaBody(itemId, itemVersion))
    return toBubbles({ code: 0, data })
  }

  async comments(input: CommentInput, itemVersion: string): Promise<Record<string, unknown>> {
    const data = await this.post<unknown>('comments', COMMENT_PATH, input.itemId, commentBody(input, itemVersion))
    return toCommentPage({ code: 0, data })
  }

  async replies(input: CommentInput): Promise<Record<string, unknown>> {
    const data = await this.post<unknown>('replies', REPLY_PATH, String(input.commentId ?? ''), replyBody(input))
    return toReplyPage({ code: 0, data })
  }
}
