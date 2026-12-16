// 上游客户端：唯一出口是注入的 fetch（Upstream 门面），失败一律可判别并脱敏。
// 主链 POST + UGC GET 兜底链都在这里，normalize 只做纯映射，service 只做编排。
import { randomBytes } from 'node:crypto'
import { scrubQuery, UpstreamError } from './contract-compat.ts'
import type { CommentClientDeps } from './ports.ts'
import {
  COMMENT_PATH,
  IDEA_PATH,
  REPLY_PATH,
  UGC_AUTHOR_SAY,
  UGC_BOOK_COMMENT,
  UGC_IDEA_COMMENTS,
  UGC_IDEA_LIST,
  UGC_ITEM_COMMENT,
  UGC_POST_COMMENT,
  UGC_REPLY_DETAIL,
  clampCount,
  clampUgcCount,
  commentBody,
  commentHeaders,
  commentQuery,
  commentUrl,
  ideaBody,
  offsetOf,
  replyBody,
  ugcHeaders,
  ugcQuery,
  ugcUrl,
  type CommentInput,
} from './protocol.ts'
import {
  toAuthorSay,
  toBubbles,
  toCommentPage,
  toHotByPara,
  toReplyPage,
  toUgcCommentPage,
  type Bubble,
  type HotBubble,
} from './normalize.ts'

type Envelope = { code?: number; msg?: string; message?: string; data?: unknown }
type Attempt = () => Promise<Envelope>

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

function envelopeMessage(raw: Envelope | undefined): string {
  if (!raw) return '上游返回非 JSON'
  return raw.msg || raw.message || `上游 code=${String(raw.code)}`
}

export class CommentClient {
  private readonly deps: CommentClientDeps

  constructor(deps: CommentClientDeps) {
    this.deps = deps
  }

  private async post(action: string, path: string, resourceId: string, body: Record<string, unknown>): Promise<Envelope> {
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
    this.deps.sessions.report(undefined)
    return res
  }

  private async get(action: string, makeUrl: (session: Awaited<ReturnType<CommentClientDeps['sessions']['acquire']>>, ts: string) => string): Promise<Envelope> {
    const session = await this.deps.sessions.acquire()
    const ts = String(Date.now())
    const url = makeUrl(session, ts)
    const headers = ugcHeaders(url, session, ts, this.deps.signer)
    let raw: unknown
    try {
      raw = await this.deps.fetchFor(action).json(url, { method: 'GET', headers, timeoutMs: 10_000 })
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
    this.deps.sessions.report(undefined)
    return res
  }

  /** 按顺序试主链与兜底链；空响应/风控/非 0 code 都换下一条，不把错误包装成成功。 */
  private async firstOk(
    attempts: Attempt[],
    ok: (raw: Envelope) => boolean = (raw) => Number(raw.code) === 0,
    allowLastCode0 = false,
  ): Promise<Envelope> {
    let last: unknown = new Error('上游请求失败')
    for (let i = 0; i < attempts.length; i++) {
      try {
        const raw = await attempts[i]!()
        if (ok(raw) || (allowLastCode0 && i === attempts.length - 1 && Number(raw.code) === 0)) return raw
        last = new Error(envelopeMessage(raw))
      } catch (e) {
        last = e
      }
    }
    throw upstreamError(last)
  }

  async bubbles(bookId: string, itemId: string, itemVersion: string): Promise<{ bubbles: Bubble[]; hotByPara: Record<string, HotBubble>; itemVersion: string }> {
    const raw = await this.firstOk([
      () => this.post('bubbles', IDEA_PATH, itemId, ideaBody(itemId, itemVersion)),
      () => this.get('bubbles', (s, ts) => ugcUrl(UGC_IDEA_LIST, ugcQuery(s, ts, [
        ['book_id', bookId], ['item_id', itemId], ['item_version', '1'], ['need_total_count', '1'],
      ]))),
    ], (r) => toBubbles(r).bubbles.length > 0)
    const out = toBubbles(raw)
    return { bubbles: out.bubbles, hotByPara: out.hotByPara, itemVersion: out.itemVersion || itemVersion }
  }

  async hotComments(itemId: string, count?: number): Promise<{ byPara: Record<string, unknown> }> {
    const n = clampUgcCount(count, 50)
    const raw = await this.firstOk([1, 38].map((sourceType) => () => this.get('bubbles', (s, ts) => ugcUrl(
      UGC_POST_COMMENT,
      ugcQuery(s, ts, [
        ['post_id', itemId], ['offset', '0'], ['count', String(n)], ['sort', '1'],
        ['service_id', '1'], ['forum_book_id', ''], ['source_type', String(sourceType)],
        ['query_type', '0'], ['stick_ids', ''],
      ]),
    ))))
    return toHotByPara(raw)
  }

  async bookComments(bookId: string, count: number, offset: number, sort: number): Promise<Record<string, unknown>> {
    const firstPage = (raw: Envelope) => Number(raw.code) === 0 && ((toUgcCommentPage(raw)['comment'] as unknown[]).length > 0 || offset > 0)
    const post = (sourceType: number) => () => this.get('comments', (s, ts) => ugcUrl(
      UGC_POST_COMMENT,
      ugcQuery(s, ts, [
        ['post_id', bookId], ['offset', String(offset)], ['count', String(count)], ['sort', String(sort)],
        ['service_id', '2'], ['forum_book_id', ''], ['source_type', String(sourceType)],
        ['query_type', '0'], ['stick_ids', ''],
      ]),
    ))
    const attempts: Attempt[] = [post(1)]
    if (offset === 0) {
      attempts.push(post(2))
      attempts.push(() => this.get('comments', (s, ts) => ugcUrl(UGC_BOOK_COMMENT, ugcQuery(s, ts, [
        ['book_id', bookId], ['offset', String(offset)], ['count', String(count)],
        ['sort', String(sort)], ['sort_type', String(sort)],
      ]))))
    }
    const raw = await this.firstOk(attempts, firstPage, true)
    return toUgcCommentPage(raw)
  }

  async chapterComments(bookId: string, itemId: string, count: number, offset: number): Promise<Record<string, unknown>> {
    const attempts: Attempt[] = [() => this.get('comments', (s, ts) => ugcUrl(
      UGC_POST_COMMENT,
      ugcQuery(s, ts, [
        ['post_id', itemId], ['offset', String(offset)], ['count', String(count)], ['sort', '1'],
        ['service_id', '4'], ['forum_book_id', ''], ['source_type', '38'],
        ['query_type', '0'], ['stick_ids', ''],
      ]),
    ))]
    if (bookId) {
      attempts.push(() => this.get('comments', (s, ts) => ugcUrl(UGC_ITEM_COMMENT, ugcQuery(s, ts, [
        ['book_id', bookId], ['item_id', itemId], ['offset', String(offset)], ['count', String(count)], ['sort', '1'],
      ]))))
    }
    const raw = await this.firstOk(attempts, (r) => Number(r.code) === 0 && ((toUgcCommentPage(r)['comment'] as unknown[]).length > 0 || offset > 0), true)
    return toUgcCommentPage(raw)
  }

  async authorSay(bookId: string, itemId: string): Promise<{ topic: unknown }> {
    const raw = await this.firstOk([() => this.get('bubbles', (s, ts) => ugcUrl(
      UGC_AUTHOR_SAY, ugcQuery(s, ts, [['book_id', bookId], ['item_id', itemId]]),
    ))])
    return toAuthorSay(raw)
  }

  async comments(input: CommentInput, itemVersion: string): Promise<Record<string, unknown>> {
    const raw = await this.firstOk([
      () => this.post('comments', COMMENT_PATH, input.itemId, commentBody(input, itemVersion)),
      () => this.get('comments', (s, ts) => ugcUrl(UGC_IDEA_COMMENTS, ugcQuery(s, ts, [
        ['book_id', input.bookId], ['item_id', input.itemId], ['item_version', '1'],
        ['para_index', String(input.paraIndex ?? 0)], ['offset', String(offsetOf(input.cursor))],
        ['count', String(clampCount(input.count))], ['sort', String(input.sort) === '0' ? '0' : '1'],
      ]))),
    ])
    return toCommentPage(raw)
  }

  async replies(input: CommentInput): Promise<Record<string, unknown>> {
    const attempts: Attempt[] = [
      () => this.post('replies', REPLY_PATH, String(input.commentId ?? ''), replyBody(input, 502)),
      () => this.post('replies', REPLY_PATH, String(input.commentId ?? ''), replyBody(input, 2)),
      () => this.get('replies', (s, ts) => ugcUrl(UGC_REPLY_DETAIL, ugcQuery(s, ts, [
        ['comment_id', String(input.commentId ?? '')], ['offset', String(offsetOf(input.cursor))], ['count', String(clampCount(input.count))],
      ]))),
    ]
    // comment-ui 的回复兜底：有条目就立即返回；上游明确 code=0 的空页也算成功，
    // 不能因为后面兜底失败把已经拿到的空结果翻成 502。
    let emptyOk: Envelope | undefined
    let last: unknown = new Error('上游请求失败')
    for (const run of attempts) {
      try {
        const raw = await run()
        if (Number(raw.code) !== 0) { last = new Error(envelopeMessage(raw)); continue }
        if ((toReplyPage(raw)['reply_list'] as unknown[]).length > 0) return toReplyPage(raw)
        emptyOk ??= raw
        last = raw
      } catch (e) {
        last = e
      }
    }
    if (emptyOk) return toReplyPage(emptyOk)
    throw upstreamError(last)
  }
}
