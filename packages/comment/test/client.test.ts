// 兜底链用例：主链失败/空列表时按 comment-ui 的顺序走 UGC GET，不把失败包装成成功。
import test from 'node:test'
import assert from 'node:assert/strict'
import { CommentClient } from '../src/client.ts'
import type { CommentClientDeps, CommentSession } from '../src/ports.ts'

const session: CommentSession = {
  device: {
    ua: 'ua', device_id: 'd1', iid: 'i1', channel: 'c1', version_code: '70932', version_name: '7.0.9.32',
    device_type: 'T', device_brand: 'B', os_api: 30, os_version: '11', resolution: '1920*1080', dpi: 480,
  },
  cookies: { install_id: 'i1' },
}

type Call = { url: string; method: string; body?: string; headers: Record<string, string> }

function clientOf(responses: unknown[], calls: Call[]): CommentClient {
  let i = 0
  const deps = {
    settings: { getInt: () => 0, getBool: () => true, get: () => '', list: () => [], rawValues: () => ({}), sensitiveKeys: () => [] },
    signer: (url: string, body: string | null) => ({ 'x-test-sign': body === null ? 'get' : 'post' }),
    sessions: { acquire: async () => session, report: () => undefined },
    fetchFor: () => ({
      json: async (url: string, opts: { method?: string; body?: string; headers?: Record<string, string> } = {}) => {
        calls.push({ url, method: opts.method ?? 'GET', ...(opts.body ? { body: opts.body } : {}), headers: opts.headers ?? {} })
        const next = responses[i++]
        if (next instanceof Error) throw next
        return next
      },
    }),
  } as unknown as CommentClientDeps
  return new CommentClient(deps)
}

test('气泡：POST 失败后走 UGC GET，idea_count 也认，签名 body 为 null', async () => {
  const calls: Call[] = []
  const client = clientOf([
    { code: 1, msg: '风控' },
    { code: 0, data: { idea_data: { '2': { idea_count: 6 } } } },
  ], calls)
  const out = await client.bubbles('b1', 'c1', '0')
  assert.deepEqual(out.bubbles, [{ index: 2, count: 6 }])
  assert.equal(calls.length, 2)
  assert.match(calls[0]!.url, /commentapi\/idea\/list/)
  assert.match(calls[1]!.url, /reading\.snssdk\.com\/reading\/ugc\/idea\/list\/v/)
  assert.equal(calls[1]!.headers['x-test-sign'], 'get')
  assert.equal(calls[1]!.headers['content-type'], undefined)
})

test('回复：502 空列表后换 comment_source=2，再兜底 UGC 明细', async () => {
  const calls: Call[] = []
  const client = clientOf([
    { code: 0, data: { reply_list: [] } },
    { code: 0, data: { reply_list: [{ reply_id: 'r1', text: '有回复' }] } },
  ], calls)
  const out = await client.replies({ bookId: 'b1', itemId: 'c1', commentId: 'cmt1' })
  assert.equal((out['reply_list'] as unknown[]).length, 1)
  assert.equal(calls.length, 2)
  assert.equal(JSON.parse(calls[0]!.body!)['comment_source'], 502)
  assert.equal(JSON.parse(calls[1]!.body!)['comment_source'], 2)
})

test('回复：主链 code=0 空列表时，后续兜底失败也不翻 502', async () => {
  const calls: Call[] = []
  const client = clientOf([
    { code: 0, data: { reply_list: [], comment_list_info: { total: 0, has_more: false, cursor: '0' } } },
    new Error('HTTP 403'),
    new Error('HTTP 403'),
  ], calls)
  const out = await client.replies({ bookId: 'b1', itemId: 'c1', commentId: 'cmt1' })
  assert.deepEqual(out['reply_list'], [])
  assert.equal(calls.length, 3)
})

test('书评：source_type=1 空列表后换 2，再兜底 novel_comment/book', async () => {
  const calls: Call[] = []
  const client = clientOf([
    { code: 0, data: { comment: [] } },
    { code: 0, data: { comment: [{ comment_id: 'bk1', text: '书评' }], count: 9, next_offset: 15 } },
  ], calls)
  const out = await client.bookComments('b1', 15, 0, 1)
  assert.equal((out['comment'] as unknown[]).length, 1)
  assert.equal(out['count'], 9)
  assert.equal(calls.length, 2)
  assert.match(calls[0]!.url, /source_type=1/)
  assert.match(calls[1]!.url, /source_type=2/)
})

test('作者有话说：UGC GET 的 topic 直接透出', async () => {
  const calls: Call[] = []
  const client = clientOf([{ code: 0, data: { topic: { pure_content: '作者说' } } }], calls)
  const out = await client.authorSay('b1', 'c1')
  assert.ok(out.topic)
  assert.match(calls[0]!.url, /item\/author\/speak\/v/)
})
