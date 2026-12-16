// 外部扩展包自带的错误/脱敏实现，避免安装到用户数据目录后还要解析宿主 workspace 包。
export class UpstreamError extends Error {
  readonly statusCode: number
  constructor(statusCode: number, message: string, cause?: unknown) {
    super(message)
    this.name = 'UpstreamError'
    this.statusCode = statusCode
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause
  }
}
export function scrubQuery(s: string): string {
  return s.replace(/\?[^\s"']+/g, '?<redacted>')
}
