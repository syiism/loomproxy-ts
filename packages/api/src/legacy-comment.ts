// 旧版评论服务对象的形状（只用于兼容注入，不依赖 @loomproxy/comment 包）。
// 新部署通过外部服务扩展包提供评论能力；核心不再 import 评论实现。
export type CommentInputShape = {
  bookId: string
  itemId: string
  paraIndex?: number
  cursor?: string
  count?: number
  sort?: number
  commentId?: string
}

export type LegacyCommentService = {
  bubbles(input: CommentInputShape): Promise<unknown>
  hotComments(input: CommentInputShape): Promise<unknown>
  authorSay(input: CommentInputShape): Promise<unknown>
  comments(input: CommentInputShape): Promise<unknown>
  chapterComments(input: CommentInputShape): Promise<unknown>
  bookComments(input: CommentInputShape): Promise<unknown>
  replies(input: CommentInputShape): Promise<unknown>
}
