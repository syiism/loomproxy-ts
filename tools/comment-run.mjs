#!/usr/bin/env node
// 评论服务真网探针（不进 pnpm test）：
//   node tools/comment-run.mjs <itemId> [bookId] [commentId]
// 只打印上游响应与归一化结果；签名头、Cookie、设备常量不输出。
import { loadConfig, createLogger, Upstream, TtlCache } from '../packages/kernel/src/index.ts'
import { createFetchFacade } from '../packages/source-kit/src/index.ts'
import { InMemorySettings } from '../packages/store/src/index.ts'
import { randomBytes } from 'node:crypto'
import {
  COMMENT_HOST, IDEA_PATH, COMMENT_PATH, REPLY_PATH,
  commentHeaders, commentQuery, commentUrl, ideaBody, commentBody, replyBody,
  toBubbles, toCommentPage, toReplyPage,
} from '../packages/comment/src/index.ts'
import { createCommentPorts } from '../apps/server/src/comment-adapter.ts'

const [itemId, bookIdArg, commentIdArg] = process.argv.slice(2)
if (!itemId) {
  console.error('用法: node tools/comment-run.mjs <itemId> [bookId] [commentId]')
  process.exit(2)
}

const config = loadConfig(process.env)
const logger = createLogger(config.serverLogLevel === 'debug' ? 'debug' : 'info', 'comment-probe')
const settings = new InMemorySettings()
const cache = new TtlCache({ maxEntries: 128, ttlMs: config.upstreamCacheTtlSec * 1000 })
const upstream = new Upstream({ config, logger, cache })
const ports = await createCommentPorts({ config, logger, settings })
if (!ports) {
  console.error('协议树不在位，探针无法运行')
  process.exit(2)
}

async function rawPost(action, path, resourceId, body) {
  const session = await ports.sessions.acquire()
  const ts = String(Date.now())
  const url = commentUrl(path, resourceId, commentQuery(session, ts))
  const text = JSON.stringify(body)
  const rand = randomBytes(4).readUInt32BE(0) >>> 0
  const headers = commentHeaders(url, text, session, ts, ports.signer, String(rand))
  const raw = await createFetchFacade(upstream, { source: 'fq_comment', action }).json(url, {
    method: 'POST', headers, body: text, timeoutMs: 15_000,
  })
  logger.info(`${action} ${url.split('?')[0]}`)
  return raw
}

function show(title, value) {
  console.log(`\n===== ${title} =====`)
  console.log(JSON.stringify(value, null, 2).slice(0, 12_000))
}

const idea = await rawPost('bubbles', IDEA_PATH, itemId, ideaBody(itemId, '0'))
show('idea/list 原始响应', idea)
const bubbles = toBubbles(idea)
show('气泡归一化', bubbles)

const bookId = bookIdArg || process.env['COMMENT_BOOK_ID'] || itemId
const list = await rawPost('comments', COMMENT_PATH, itemId, commentBody({ bookId, itemId, paraIndex: 0 }, bubbles.itemVersion || '0'))
show('comment/list 原始响应', list)
const page = toCommentPage(list)
show('评论列表归一化（前 3 条）', { ...page, data_list: page['data_list'].slice(0, 3) })

const first = page['data_list'][0]?.comment
const commentId = commentIdArg || first?.id
if (commentId) {
  const replies = await rawPost('replies', REPLY_PATH, commentId, replyBody({ bookId, itemId, commentId }))
  show('reply/list 原始响应', replies)
  show('回复归一化（前 3 条）', { reply_list: toReplyPage(replies)['reply_list'].slice(0, 3) })
} else {
  console.log('\n评论列表为空，跳过 reply/list；可用第三个参数显式传 commentId')
}

upstream.close?.()
