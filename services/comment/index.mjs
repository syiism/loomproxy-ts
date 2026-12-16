// 评论服务扩展包（外部包，自包含）：入口只做端口接线与七条操作处理器。
// 所有治理（登录、限频、黑名单、日志）由平台统一管线执行，包内不写 HTTP 响应。
import { CommentClient, CommentService, createCommentPorts } from './lib/index.ts'

function pick(query, ...keys) {
  for (const key of keys) {
    const v = query[key]
    if (typeof v === 'string' && v !== '') return v
  }
  return ''
}

function badRequest(msg) {
  return Object.assign(new Error(msg), { statusCode: 400 })
}

export default async (sdk) => {
  const ports = await createCommentPorts({
    config: sdk.config,
    logger: sdk.logger,
    settings: sdk.settings,
    ...(sdk.pools ? { pools: sdk.pools } : {}),
  })
  if (!ports) {
    return {
      ready: false,
      diagnostics: { reason: 'protocol_tree_missing', message: '评论服务未装配（缺少番茄协议树）' },
      handlers: {},
    }
  }
  const client = new CommentClient({
    ...ports,
    fetchFor: (action) => sdk.fetchFor(action, 'fq_comment'),
  })
  const service = new CommentService({ client, settings: sdk.settings })

  return {
    ready: true,
    handlers: {
      async bubbles(ctx) {
        const q = ctx.query
        const bookId = pick(q, 'book_id', 'bookId')
        const itemId = pick(q, 'item_id', 'itemId')
        if (!bookId || !itemId) throw badRequest('缺少 book_id 或 item_id')
        return service.bubbles({ bookId, itemId })
      },
      async hot_comments(ctx) {
        const q = ctx.query
        const itemId = pick(q, 'item_id', 'itemId')
        if (!itemId) throw badRequest('缺少 item_id')
        return service.hotComments({ bookId: '', itemId, count: Number(pick(q, 'count')) || 20 })
      },
      async author_say(ctx) {
        const q = ctx.query
        const bookId = pick(q, 'book_id', 'bookId')
        const itemId = pick(q, 'item_id', 'itemId')
        if (!bookId || !itemId) throw badRequest('缺少 book_id 或 item_id')
        return service.authorSay({ bookId, itemId })
      },
      async comments(ctx) {
        const q = ctx.query
        const bookId = pick(q, 'book_id', 'bookId')
        const itemId = pick(q, 'item_id', 'itemId')
        if (!bookId || !itemId) throw badRequest('缺少 book_id 或 item_id')
        return service.comments({
          bookId,
          itemId,
          paraIndex: Number(pick(q, 'para_index', 'paraId')) || 0,
          cursor: pick(q, 'cursor'),
          count: Number(pick(q, 'count')) || 20,
          sort: Number(pick(q, 'sort')) || 1,
        })
      },
      async chapter_reviews(ctx) {
        const q = ctx.query
        const bookId = pick(q, 'book_id', 'bookId')
        const itemId = pick(q, 'item_id', 'itemId')
        if (!bookId || !itemId) throw badRequest('缺少 book_id 或 item_id')
        return service.chapterComments({
          bookId,
          itemId,
          count: Number(pick(q, 'count')) || 20,
          cursor: pick(q, 'offset', 'cursor'),
        })
      },
      async book_comments(ctx) {
        const q = ctx.query
        const bookId = pick(q, 'book_id', 'bookId')
        if (!bookId) throw badRequest('缺少 book_id')
        return service.bookComments({
          bookId,
          itemId: '',
          count: Number(pick(q, 'count')) || 15,
          cursor: pick(q, 'offset', 'cursor'),
          sort: Number(pick(q, 'sort')) || 1,
        })
      },
      async replies(ctx) {
        const q = ctx.query
        const commentId = pick(q, 'comment_id', 'commentId')
        const bookId = pick(q, 'book_id', 'bookId')
        const itemId = pick(q, 'item_id', 'itemId')
        if (!commentId || !bookId || !itemId) throw badRequest('缺少 comment_id、book_id 或 item_id')
        return service.replies({
          bookId,
          itemId,
          commentId,
          cursor: pick(q, 'cursor'),
          count: Number(pick(q, 'count')) || 20,
        })
      },
    },
  }
}
