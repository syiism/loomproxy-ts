// 评论服务的宿主适配：签名与会话仍来自外部协议树，这里只做路径/环境/端口接线。
// 协议树缺失时返回 undefined，端点走 notWired(501)，服务照常启动（AGENTS：失败不假造成功）。
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Config, Logger } from '@loomproxy/kernel'
import type { SettingsReader } from '@loomproxy/source-kit'
import type { CommentPorts, CommentSession } from '@loomproxy/comment'

type PoolSink = { get(name: string): { report(err: unknown): void } | undefined }

export type CommentAdapterDeps = {
  config: Config
  logger: Logger
  settings: SettingsReader
  pools?: PoolSink
}

type SessionModule = {
  ensureSession(): Promise<CommentSession>
  invalidateSession(): Promise<unknown>
}

type SignModule = {
  fanqieSignHeaders(url: string, body: string | null, opts: { aid: number; user_agent: string }): Record<string, string>
}

function isRisk(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /403|401|风控|not authorized|empty response|空响应/i.test(msg)
}

export async function createCommentPorts(deps: CommentAdapterDeps): Promise<CommentPorts | undefined> {
  const dir = process.env['FQ_PROTOCOL_DIR'] ?? join(deps.config.pluginDir, 'fq_novel', 'protocol')
  const signFile = join(dir, 'sign', 'index.mjs')
  const sessionFile = join(dir, 'api', 'core', 'session.mjs')
  if (!existsSync(signFile) || !existsSync(sessionFile)) {
    deps.logger.warn(`评论服务未装配：番茄协议树不在位（${dir}）`)
    return undefined
  }

  // 会话池/pinned 文件刻意放 _runtime/：/data 不能把运行状态当静态字典列出去。
  const runtimeDir = join(deps.config.dataDir, '_runtime', 'fq_novel')
  const poolPath = join(runtimeDir, 'fq-sessions.json')
  const pinnedPath = join(runtimeDir, 'pinned-session.json')
  try {
    mkdirSync(runtimeDir, { recursive: true })
    const seed = join(dir, 'api', 'core', 'fq-sessions.json')
    if (!existsSync(poolPath) && existsSync(seed)) copyFileSync(seed, poolPath)
  } catch (e) {
    deps.logger.warn(`评论服务会话池准备失败，改用默认路径: ${e instanceof Error ? e.message : String(e)}`)
  }
  // session.mjs 在模块求值时就读了这两个变量，必须在 import 之前设好。
  process.env['FQ_SESSION_POOL'] ??= poolPath
  process.env['FQWEB_SESSION'] ??= pinnedPath

  let sign: SignModule
  let session: SessionModule
  try {
    sign = (await import(pathToFileURL(signFile).href)) as SignModule
    session = (await import(pathToFileURL(sessionFile).href)) as SessionModule
  } catch (e) {
    deps.logger.warn(`评论服务协议树加载失败: ${e instanceof Error ? e.message : String(e)}`)
    return undefined
  }

  return {
    settings: deps.settings,
    signer: (url, body, s) => sign.fanqieSignHeaders(url, body, { aid: 1967, user_agent: s.device.ua }),
    sessions: {
      acquire: () => session.ensureSession(),
      report(err) {
        if (err && isRisk(err)) {
          void session.invalidateSession().catch(() => undefined)
        }
        deps.pools?.get('fq_device')?.report(err)
      },
    },
  }
}
