// 评论服务编排：item_version 缓存、段号偏移、调用 client 并归一化。
// 设置项都在这里或 api 路由里读取，避免“声明了没人读”的装饰位。
import type { SettingsReader } from '@loomproxy/source-kit'
import { CommentClient } from './client.ts'
import type { Bubble } from './normalize.ts'
import type { CommentInput } from './protocol.ts'

type VersionEntry = { value: string; expiresAt: number }
const VERSION_TTL_MS = 10 * 60_000

export type CommentServiceDeps = { client: CommentClient; settings: SettingsReader }

export class CommentService {
  private readonly versions = new Map<string, VersionEntry>()
  private readonly deps: CommentServiceDeps

  constructor(deps: CommentServiceDeps) {
    this.deps = deps
  }

  private itemVersion(itemId: string): string {
    const hit = this.versions.get(itemId)
    if (hit && hit.expiresAt > Date.now()) return hit.value
    return '0'
  }

  private rememberVersion(itemId: string, version: string): void {
    if (!version) return
    this.versions.set(itemId, { value: version, expiresAt: Date.now() + VERSION_TTL_MS })
  }

  private paraIndex(raw: number | undefined): number {
    const offset = this.deps.settings.getInt('fq_comment_para_offset', 0)
    return Math.max(0, Math.trunc(Number(raw ?? 0)) || 0) + Math.max(0, offset)
  }

  async bubbles(input: CommentInput): Promise<{ bubbles: Bubble[] }> {
    const result = await this.deps.client.bubbles(input.itemId, this.itemVersion(input.itemId))
    this.rememberVersion(input.itemId, result.itemVersion)
    return { bubbles: result.bubbles }
  }

  async comments(input: CommentInput): Promise<Record<string, unknown>> {
    const result = await this.deps.client.comments({ ...input, paraIndex: this.paraIndex(input.paraIndex) }, this.itemVersion(input.itemId))
    // idea/list 不一定回 item_version；comment/list 的 data.item_version 是真值，命中后同样要缓存。
    this.rememberVersion(input.itemId, String(result['item_version'] ?? ''))
    return result
  }

  async replies(input: CommentInput): Promise<Record<string, unknown>> {
    return this.deps.client.replies(input)
  }
}
