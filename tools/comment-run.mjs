#!/usr/bin/env node
// 评论服务真网探针（不进 pnpm test）：
//   node tools/comment-run.mjs <itemId> [bookId] [commentId]
// 七条业务接口逐条调用生产 CommentClient（含 UGC GET 兜底链），只打印归一化结果；
// 签名头、Cookie、设备常量不输出。单条失败不影响其它条目。
import { loadConfig, createLogger, Upstream, TtlCache } from '../packages/kernel/src/index.ts'
import { createFetchFacade } from '../packages/source-kit/src/index.ts'
import { InMemorySettings } from '../packages/store/src/index.ts'
import { CommentClient } from '../packages/comment/src/index.ts'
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

const client = new CommentClient({
  ...ports,
  fetchFor: (action) => createFetchFacade(upstream, { source: 'fq_comment', action }),
})

function show(title, value) {
  console.log(`\n===== ${title} =====`)
  console.log(JSON.stringify(value, null, 2).slice(0, 12_000))
}

async function probe(title, run) {
  try {
    show(title, await run())
  } catch (e) {
    console.log(`\n===== ${title} 失败 =====`)
    console.log(e instanceof Error ? e.message : String(e))
  }
}

const bookId = bookIdArg || process.env['COMMENT_BOOK_ID'] || itemId
let itemVersion = '0'
let firstCommentId = commentIdArg || ''

await probe('气泡计数 + 热评', async () => {
  const out = await client.bubbles(bookId, itemId, '0')
  itemVersion = out.itemVersion || '0'
  return out
})

await probe('热门段评', () => client.hotComments(itemId, 20))

await probe('作者有话说', () => client.authorSay(bookId, itemId))

await probe('段评列表（前 3 条）', async () => {
  const page = await client.comments({ bookId, itemId, paraIndex: 0, count: 20 }, itemVersion)
  const list = page['data_list']
  if (!firstCommentId && Array.isArray(list) && list.length > 0) {
    firstCommentId = String(list[0]?.comment?.id ?? '')
  }
  return { ...page, data_list: Array.isArray(list) ? list.slice(0, 3) : [] }
})

await probe('整本书书评（前 3 条）', async () => {
  const page = await client.bookComments(bookId, 15, 0, 1)
  const list = page['comment']
  if (!firstCommentId && Array.isArray(list) && list.length > 0) {
    firstCommentId = String(list[0]?.id ?? '')
  }
  return { ...page, comment: Array.isArray(list) ? list.slice(0, 3) : [] }
})

await probe('章末章评（前 3 条）', async () => {
  const page = await client.chapterComments(bookId, itemId, 20, 0)
  const list = page['comment']
  if (!firstCommentId && Array.isArray(list) && list.length > 0) {
    firstCommentId = String(list[0]?.id ?? '')
  }
  return { ...page, comment: Array.isArray(list) ? list.slice(0, 3) : [] }
})

if (firstCommentId) {
  await probe('二级回复（前 3 条）', async () => {
    const page = await client.replies({ bookId, itemId, commentId: firstCommentId, count: 20 })
    const list = page['reply_list']
    return { ...page, reply_list: Array.isArray(list) ? list.slice(0, 3) : [] }
  })
} else {
  console.log('\n未取到 commentId，跳过二级回复；可用第三个参数显式传入')
}

upstream.close?.()
