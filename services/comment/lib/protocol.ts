// 上游请求装配：只拼 URL、query、body 与普通头；签名由注入的 CommentSigner 完成。
// 参数顺序与 comment-ui/js/api.js 的 fqCommentQuery/fqBuildSignedUgcGet 对齐，避免上游签名串漂移。
import type { CommentSession, CommentSigner } from './ports.ts'

export const COMMENT_HOST = 'https://api5-normal-sinfonlinec.fqnovel.com'
export const UGC_HOST = 'https://reading.snssdk.com'

export const IDEA_PATH = '/novel/commentapi/idea/list/'
export const COMMENT_PATH = '/novel/commentapi/comment/list/'
export const REPLY_PATH = '/novel/commentapi/reply/list/'

// GET 兜底链（comment-ui 的 reading/ugc/* 系列）：与 POST 主机不同，不能混用签名 query。
export const UGC_IDEA_LIST = '/reading/ugc/idea/list/v'
export const UGC_POST_COMMENT = '/reading/ugc/postdata/comment/v'
export const UGC_BOOK_COMMENT = '/reading/ugc/novel_comment/book/v'
export const UGC_ITEM_COMMENT = '/reading/ugc/novel_comment/item/v'
export const UGC_AUTHOR_SAY = '/reading/ugc/item/author/speak/v'
export const UGC_IDEA_COMMENTS = '/reading/ugc/idea/comment_list/v'
export const UGC_REPLY_DETAIL = '/reading/ugc/reply/item_detail/v'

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

/** POST 公共设备参数：顺序照 fqCommentQuery；resolution 的 * 在 jslib 里换成 x。 */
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

/** GET 公共设备参数：照 fqBuildSignedUgcGet，resolution 不替换 *，多一个 cdid。 */
export function ugcQuery(session: CommentSession, ts: string, extra: Array<[string, unknown]> = []): string {
  const dev = session.device
  const pairs: Array<[string, unknown]> = [
    ['aid', 1967],
    ['app_name', 'novelapp'],
    ['device_platform', 'android'],
    ['os', 'android'],
    ['ac', 'wifi'],
    ['language', 'zh'],
    ['ssmix', 'a'],
    ['channel', dev.channel || '43536133a'],
    ['device_id', dev.device_id || ''],
    ['iid', dev.iid || ''],
    ['device_type', dev.device_type || 'MI11'],
    ['device_brand', dev.device_brand || 'Xiaomi'],
    ['os_api', String(dev.os_api ?? 33)],
    ['os_version', String(dev.os_version ?? '13')],
    ['version_code', String(dev.version_code ?? '70932')],
    ['version_name', String(dev.version_name ?? '7.0.9.32')],
    ['update_version_code', String(dev.update_version_code ?? dev.version_code ?? '70932')],
    ['manifest_version_code', String(dev.manifest_version_code ?? dev.version_code ?? '70932')],
    ['resolution', String(dev.resolution || '2400*1080')],
    ['dpi', String(dev.dpi ?? '480')],
    ['cdid', String(dev.cdid ?? '')],
    ['_rticket', ts],
    ...extra,
  ]
  return pairs.map(([k, v]) => `${k}=${enc(v)}`).join('&')
}

export function commentUrl(path: string, resourceId: string, query: string): string {
  return `${COMMENT_HOST}${path}${enc(resourceId)}/v1?${query}`
}

export function ugcUrl(path: string, query: string): string {
  return `${UGC_HOST}${path}?${query}`
}

export function clampCount(raw: number | undefined): number {
  const n = Math.trunc(Number(raw ?? 20))
  if (!Number.isFinite(n)) return 20
  return Math.max(1, Math.min(20, n))
}

/** UGC GET 允许 50 条（热评）；仍设上限，不让调用方把上游拖爆。 */
export function clampUgcCount(raw: number | undefined, max = 50): number {
  const n = Math.trunc(Number(raw ?? 20))
  if (!Number.isFinite(n)) return 20
  return Math.max(1, Math.min(max, n))
}

export function offsetOf(raw: number | string | undefined): number {
  const n = Math.trunc(Number(raw ?? 0))
  return Number.isFinite(n) && n > 0 ? n : 0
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

export function replyBody(input: CommentInput, source = 502): Record<string, unknown> {
  const cursor = String(input.cursor ?? '')
  const body: Record<string, unknown> = {
    business_param: { book_id: String(input.bookId), need_count: true },
    comment_id: String(input.commentId ?? ''),
    comment_source: source,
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

function withCookie(headers: Record<string, string>, session: CommentSession): void {
  const cookie = Object.entries(session.cookies ?? {})
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${String(v)}`)
    .join('; ')
  if (cookie) headers['Cookie'] = cookie
}

/** POST 头：body 参与签名，content-type 固定；签名器拿到 JSON 原文。 */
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
  withCookie(headers, session)
  for (const [k, v] of Object.entries(signer(url, body, session))) headers[k] = v
  headers['content-type'] = 'application/json; charset=utf-8'
  return headers
}

/** GET 头：签名 body 必须传 null（REFERENCE 的 fanqieSignHeaders(url, null)），否则 x-ss-stub 会漂移。 */
export function ugcHeaders(
  url: string,
  session: CommentSession,
  ts: string,
  signer: CommentSigner,
): Record<string, string> {
  const headers: Record<string, string> = {
    'x-xs-from-web': '0',
    'x-vc-bdturing-sdk-version': '4.0.3.cn',
    lc: '101',
    'sdk-version': '2',
    'passport-sdk-version': '5051451',
    'x-tt-store-region': 'cn-sc',
    'x-tt-store-region-src': 'did',
    'x-ss-dp': '1967',
    'user-agent': session.device.ua,
    'User-Agent': session.device.ua,
    'x-ss-req-ticket': ts,
    'x-reading-request': `${ts}-169628604`,
  }
  withCookie(headers, session)
  for (const [k, v] of Object.entries(signer(url, null, session))) headers[k] = v
  return headers
}
