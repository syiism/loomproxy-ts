import test from 'node:test'
import assert from 'node:assert/strict'
import {
  toAuthorSay, toBubbles, toCommentPage, toHotByPara, toReplyPage, toUgcCommentPage,
} from '../src/normalize.ts'
import {
  clampCount, clampUgcCount, commentBody, commentQuery, replyBody, ugcQuery,
} from '../src/protocol.ts'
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
  assert.deepEqual(out, { bubbles: [{ index: 3, count: 7 }, { index: 5, count: 2 }], hotByPara: {}, itemVersion: 'v9' })
})

test('气泡热评：idea/list 的 hot_list 与 UGC 兜底的 idea_count 都收进 DTO', () => {
  const out = toBubbles({
    code: 0,
    data: {
      item_version: 'v2',
      data: { '1': { count: 3, hot_list: [{ common: { content: { text: '热评' } }, stat: { digg_count: 9 } }] } },
    },
  })
  assert.deepEqual(out.bubbles, [{ index: 1, count: 3 }])
  assert.deepEqual(out.hotByPara, { '1': { text: '热评', digg_count: 9 } })
  const fallback = toBubbles({ code: 0, data: { idea_data: { '2': { idea_count: 4 } } } })
  assert.deepEqual(fallback.bubbles, [{ index: 2, count: 4 }])
})

test('章评顶层 user_info：用户名与头像不能回落成匿名为空', () => {
  // postdata/comment/v 的 service_id=4 把用户放在评论对象顶层，没有 common 包层
  const out = toUgcCommentPage({
    code: 0,
    data: {
      comment: [{
        comment_id: 'ch1',
        text: '章评正文',
        create_timestamp: 1789561733,
        digg_count: 2,
        reply_count: 0,
        user_info: {
          user_id: '#c1967_abc', user_name: '蓬恩加岛的沐璃沐璃',
          user_avatar: 'https://p3-novel.byteimg.com/a.png',
          is_author: false, is_vip: true, is_official_cert: true, has_medal: true, gender: 1, description: '简介',
        },
      }],
      count: 1, has_more: false, next_offset: 1,
    },
  })
  const c = (out['comment'] as Array<Record<string, any>>)[0]!
  assert.equal(c['userInfo']['userName'], '蓬恩加岛的沐璃沐璃')
  assert.equal(c['userInfo']['avatar'], 'https://p3-novel.byteimg.com/a.png')
  assert.equal(c['tags']['isVip'], true)
  assert.equal(c['tags']['isOfficialCert'], true)
  assert.equal(c['tags']['description'], '简介')
})

test('热门段评：按 comment_pos 段号保留每赞最高的一条', () => {
  const out = toHotByPara({
    code: 0,
    data: { comment: [
      { text: '低赞', digg_count: 1, comment_pos: { end_para_index: 2 } },
      { text: '高赞', digg_count: 5, comment_pos: { end_para_index: 2 } },
      { text: '首段', digg_count: 2, comment_pos: { start_para_index: 0 } },
    ] },
  })
  assert.equal(out.byPara['2']!.text, '高赞')
  assert.equal(out.byPara['0']!.text, '首段')
})

test('UGC 书评/章评页：comment/count/next_offset 三个分页键', () => {
  const out = toUgcCommentPage({
    code: 0,
    data: { comment: [{ comment_id: 'c1', text: '书评', digg_count: 4, comment_pos: { end_para_index: 1 } }], count: 21, has_more: true, next_offset: 15 },
  })
  assert.equal(out['count'], 21)
  assert.equal(out['has_more'], true)
  assert.equal(out['next_offset'], 15)
  const first = out['comment'] as Array<Record<string, unknown>>
  assert.equal(first[0]!['text'], '书评')
  assert.equal(first[0]!['diggCount'], 4)
})

test('作者有话说：topic 可包 data，空内容回 null', () => {
  assert.equal(toAuthorSay({ code: 0, data: { topic: { pure_content: '' } } }).topic, null)
  const out = toAuthorSay({ code: 0, data: { data: { topic: { pure_content: '作者说' } } } })
  assert.ok(out.topic)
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
  const fallbackReply = replyBody({ bookId: 'b', itemId: 'c', commentId: 'cmt' }, 2)
  assert.equal(fallbackReply['comment_source'], 2)
  assert.equal(clampCount(99), 20)
  assert.equal(clampCount(0), 1)
  assert.equal(clampUgcCount(99), 50)
  // UGC GET 的 resolution 不替换星号（与 POST 不同）；encodeURIComponent 本就不转义 *，
  // 与参考实现 fqUrlEncode 的逐字输出一致；另外多一个 cdid。
  const ugc = ugcQuery(session, '1700000000000', [['post_id', 'p1'], ['service_id', '1']])
  assert.match(ugc, /resolution=1920\*1080/)
  assert.match(ugc, /cdid=/)
  assert.match(ugc, /post_id=p1&service_id=1$/)
})
