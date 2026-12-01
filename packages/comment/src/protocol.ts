// 上游请求装配：只拼 URL、query、body 与普通头；签名由注入的 CommentSigner 完成。
// 参数顺序与 fq-hg-mini 的 fqCommentQuery/fqCommentPost 对齐，避免上游签名串漂移。
import type { CommentSession, CommentSigner } from './ports.ts'

export const COMMENT_HOST = 'https://api5-normal-sinfonlinec.fqnovel.com'
export const IDEA_PATH = '/novel/commentapi/idea/list/'
export const COMMENT_PATH = '/novel/commentapi/comment/list/'
export const REPLY_PATH = '/novel/commentapi/reply/list/'

export type CommentInput = {
  bookId: string
  itemId: string
  paraIndex?: number
  commentId?: string
  cursor?: string
  count?: number
  sort?: number
}

const enc = (v: unknown): string => encodeURIComponent(String(v ?? ''))

/** 公共设备参数：顺序照 fqCommentQuery；resolution 的 * 在 jslib 里换成 x。 */
export function commentQuery(session: CommentSession, ts: string): string {
  const dev = session.device
  const pairs: Array<[string, unknown]> = [
    ['iid', dev.iid],
    ['device_id', dev.device_id],
    ['ac', 'wifi'],
    ['channel', dev.channel],
    ['aid', '1967'],
    ['app_name', 'novelapp'],
    ['version_code', dev.version_code],
    ['version_name', dev.version_name],
    ['device_platform', 'android'],
    ['os', 'android'],
    ['ssmix', 'a'],
    ['device_type', dev.device_type],
    ['device_brand', dev.device_brand],
    ['language', 'zh'],
    ['os_api', dev.os_api],
    ['os_version', dev.os_version],
    ['manifest_version_code', dev.version_code],
    ['resolution', String(dev.resolution ?? '').replace('*', 'x')],
    ['dpi', dev.dpi],
    ['update_version_code', dev.version_code],
    ['_rticket', ts],
  ]
  return pairs.map(([k, v]) => `${k}=${enc(v)}`).join('&')
}

export function commentUrl(path: string, resourceId: string, query: string): string {
  return `${COMMENT_HOST}${path}${enc(resourceId)}/v1?${query}`
}

export function clampCount(raw: number | undefined): number {
  const n = Math.trunc(Number(raw ?? 20))
  if (!Number.isFinite(n)) return 20
  return Math.max(1, Math.min(20, n))
}

export function ideaBody(itemId: string, itemVersion: string): Record<string, unknown> {
  return { comment_source: 3, item_id: String(itemId), item_version: String(itemVersion || '0') }
}

export function commentBody(input: CommentInput, itemVersion: string): Record<string, unknown> {
  const cursor = String(input.cursor ?? '')
  const first = cursor === '' || cursor === '0'
  const body: Record<string, unknown> = {
    business_param: {
      book_id: String(input.bookId),
      fold_type: 1,
      item_count: 0,
      item_version: String(itemVersion || '0'),
      max_item_count: 0,
      need_count: first,
      para_index: Math.trunc(Number(input.paraIndex ?? 0)) || 0,
      read_item_count: 0,
      req_type: 0,
    },
    comment_source: 2,
    comment_type: 1,
    count: clampCount(input.count),
    group_id: String(input.itemId),
    group_type: 15,
    sort: Number(input.sort) === 0 ? 0 : 1,
  }
  if (!first) body['cursor'] = cursor
  return body
}

export function replyBody(input: CommentInput): Record<string, unknown> {
  const cursor = String(input.cursor ?? '')
  const body: Record<string, unknown> = {
    business_param: { book_id: String(input.bookId), need_count: true },
    comment_id: String(input.commentId ?? ''),
    comment_source: 502,
    comment_type: 1,
    count: clampCount(input.count),
    group_id: String(input.itemId),
    group_type: 15,
    server_channel: 18,
  }
  if (cursor !== '' && cursor !== '0') body['cursor'] = cursor
  return body
}

const BASE_HEADERS: Record<string, string> = {
  accept: 'application/json; charset=utf-8,application/x-protobuf',
  'x-xs-from-web': '0',
  'x-vc-bdturing-sdk-version': '3.7.2.cn',
  lc: '101',
  'sdk-version': '2',
  'passport-sdk-version': '5051451',
  'x-tt-store-region': 'cn-sc',
  'x-tt-store-region-src': 'did',
  'x-ss-dp': '1967',
}

export function commentHeaders(
  url: string,
  body: string,
  session: CommentSession,
  ts: string,
  signer: CommentSigner,
  readingRequest: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...BASE_HEADERS,
    'x-ss-req-ticket': ts,
    'x-reading-request': `${ts}-${readingRequest}`,
    'user-agent': session.device.ua,
    'User-Agent': session.device.ua,
  }
  const cookie = Object.entries(session.cookies ?? {})
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${String(v)}`)
    .join('; ')
  if (cookie) headers['Cookie'] = cookie
  for (const [k, v] of Object.entries(signer(url, body, session))) headers[k] = v
  headers['content-type'] = 'application/json; charset=utf-8'
  return headers
}
