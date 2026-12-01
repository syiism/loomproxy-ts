import test from 'node:test'
import assert from 'node:assert/strict'
import { toBubbles, toCommentPage, toReplyPage } from '../src/normalize.ts'
import { clampCount, commentBody, commentQuery, replyBody } from '../src/protocol.ts'
import type { CommentSession } from '../src/ports.ts'

const session: CommentSession = {
  device: {
    ua: 'ua', device_id: 'd1', iid: 'i1', channel: 'c1', version_code: '70932', version_name: '7.0.9.32',
    device_type: 'T', device_brand: 'B', os_api: 30, os_version: '11', resolution: '1920*1080', dpi: 480,
  },
  cookies: { install_id: 'i1' },
}

test('气泡计数：只留正数、按段号升序并回写版本', () => {
  const out = toBubbles({ code: 0, data: { item_version: 'v9', data: { '5': { count: 2 }, '0': { count: 0 }, '3': { count: 7 } } } })
  assert.deepEqual(out, { bubbles: [{ index: 3, count: 7 }, { index: 5, count: 2 }], itemVersion: 'v9' })
})

test('评论列表：映射 viewer 字段并带出段落原文', () => {
  const out = toCommentPage({
    code: 0,
    data: {
      common_list_info: { cursor: 'abc', has_more: true, total: 11 },
      item_version: 'v1',
      data_list: [{
        comment: {
          comment_id: 'cmt1',
          common: {
            content: { text: '好评', image_data_list: { image_data: [{ expand_web_url: '`https://x/a.heic`', width: 10, height: 20 }] } },
            user_info: { base_info: { user_name: '张三', user_avatar: 'a', is_vip: true } },
            create_timestamp: 123,
          },
          stat: { reply_count: 2, digg_count: 5 },
          expand: { para_src_content: '原文', score: '5', sort_timestamp: 99 },
          user_action: { is_author_stick: true },
        },
      }],
    },
  }) as { common_list_info: Record<string, unknown>; data_list: Array<{ comment: Record<string, any> }>; para_src_content: string; item_version: string }
  assert.equal(out.common_list_info['total'], 11)
  assert.equal(out['item_version'], 'v1')
  assert.equal(out.para_src_content, '原文')
  const c = out.data_list[0]!.comment
  assert.equal(c['id'], 'cmt1')
  assert.equal(c['text'], '好评')
  assert.equal(c['userInfo']['userName'], '张三')
  assert.equal(c['expand']['para_src_content'], '原文')
  assert.equal(c['images'][0]['url'], 'https://x/a.jpg')
  assert.equal(c['tags']['isVip'], true)
  assert.equal(c['tags']['isAuthorStick'], true)
})

test('二级回复：展开 sub_reply 且不污染嵌套项', () => {
  const out = toReplyPage({
    code: 0,
    data: {
      comment_list_info: { cursor: '1', has_more: false, total: 1 },
      reply_list: [{
        reply_id: 'r1',
        Common: { content: { text: '顶' }, user_info: { base_info: { user_name: '李四' } }, create_timestamp: 7 },
        stat: { digg_count: 3 },
        sub_reply: [{ reply_id: 'r2', common: { content: { text: '回' }, user_info: { base_info: { user_name: '王五' } } } }],
      }],
    },
  }) as { reply_list: Array<Record<string, any>>; common_list_info: Record<string, unknown> }
  assert.equal(out.common_list_info['total'], 1)
  const r = out.reply_list[0]!
  assert.equal(r['text'], '顶')
  assert.equal(r['userInfo']['userName'], '李四')
  assert.equal(r['subReplies'][0]['text'], '回')
  assert.equal(r['subReplies'][0]['subReplies'], undefined)
})

test('请求装配：参数顺序、首页 need_count、游标与上限', () => {
  const query = commentQuery(session, '1700000000000')
  assert.match(query, /^iid=i1&device_id=d1&ac=wifi&channel=c1&aid=1967/)
  assert.match(query, /resolution=1920x1080/)
  assert.match(query, /_rticket=1700000000000$/)
  const first = commentBody({ bookId: 'b', itemId: 'c', paraIndex: 2 }, '0') as { business_param: Record<string, unknown> }
  assert.equal(first['business_param']['need_count'], true)
  assert.equal(first['business_param']['para_index'], 2)
  assert.ok(!Object.hasOwn(first, 'cursor'))
  const next = commentBody({ bookId: 'b', itemId: 'c', cursor: '20' }, '0') as { business_param: Record<string, unknown>; cursor?: string }
  assert.equal(next['business_param']['need_count'], false)
  assert.equal(next['cursor'], '20')
  const reply = replyBody({ bookId: 'b', itemId: 'c', commentId: 'cmt' }) as { comment_source: number; server_channel: number }
  assert.equal(reply['comment_source'], 502)
  assert.equal(reply['server_channel'], 18)
  assert.equal(clampCount(99), 20)
  assert.equal(clampCount(0), 1)
})
