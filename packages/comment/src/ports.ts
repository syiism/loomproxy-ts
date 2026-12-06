// 评论服务的注入端口。签名、会话、取数都不由本包实现：
// 协议树在插件目录里，宿主在装配时把它接进来；本包只认这些形状。
import type { FetchFacade, SettingsReader } from '@loomproxy/source-kit'

export type CommentDevice = {
  ua: string
  device_id: string | number
  iid: string | number
  channel: string | number
  version_code: string | number
  version_name: string
  device_type: string
  device_brand: string
  os_api: string | number
  os_version: string
  resolution: string
  dpi: string | number
  [key: string]: unknown
}

export type CommentSession = {
  device: CommentDevice
  cookies?: Record<string, string | number | undefined>
}

/** 签名只返回要覆盖/追加的请求头；算法与密钥留在外部协议树，不进本仓。
 *  GET 兜底链必须传 null（与参考实现的 fanqieSignHeaders(url, null) 同形），否则会多出 x-ss-stub。 */
export type CommentSigner = (url: string, body: string | null, session: CommentSession) => Record<string, string>

export type SessionProvider = {
  acquire(): Promise<CommentSession>
  /** 上游判为风控/失效时换号并冷却；成功时传 undefined。 */
  report(err: unknown): void
}

export type CommentPorts = {
  settings: SettingsReader
  signer: CommentSigner
  sessions: SessionProvider
}

export type CommentClientDeps = CommentPorts & {
  /** scope 必须带：代理门控按源与源/接口两级判，不能让 Upstream 自己拆 URL。 */
  fetchFor(action: string): FetchFacade
}
