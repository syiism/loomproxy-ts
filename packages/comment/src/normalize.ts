// 上游响应 → 网关 DTO。这里是本服务唯一的“源专属知识”，必须是纯函数、可单测、不连网。
// 输出形状对齐 comment-viewer 内置 adapter；GET 兜底链的松散字段也在这里收敛成同一组 DTO。

type Obj = Record<string, unknown>

function asObj(v: unknown): Obj | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

function text(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : ''
}

function number(v: unknown): number {
  const n = Number(v ?? 0)
  return Number.isFinite(n) ? n : 0
}

function boolean(v: unknown): boolean {
  return v === true || v === 1 || v === '1'
}

/** 用户信息位置有三代写法：common.user_info.base_info、顶层 user_info、Common.user_info。
 *  章评（postdata service_id=4）与部分 UGC 页把用户放在评论对象顶层，漏看就会出现
 *  「匿名用户 + 空头像」，所以这里统一收口，不要在每个调用点各写一份。 */
function userInfoOf(c: Obj, common: Obj): Obj {
  const raw = asObj(common['user_info']) ?? asObj(c['user_info']) ?? asObj(common['user']) ?? asObj(c['user'])
  if (!raw) return {}
  return asObj(raw['base_info']) ?? raw
}

function imagesOf(content: Obj | undefined): Array<{ url: string; width: number; height: number }> {
  const holder = asObj(content?.['image_data_list'])
  return asArray(holder?.['image_data'])
    .map((raw) => {
      const img = asObj(raw)
      if (!img) return undefined
      const url = text(img['expand_web_url'] || img['web_url'] || img['web_uri'])
      if (!url) return undefined
      return { url: url.replace(/`/g, '').replace('.heic', '.jpg'), width: number(img['width']), height: number(img['height']) }
    })
    .filter((x): x is { url: string; width: number; height: number } => x !== undefined)
}

function tagsOf(user: Obj, action: Obj | undefined, replyCount: number): Obj {
  return {
    isAuthor: boolean(user['is_author']),
    isVip: boolean(user['is_vip']),
    isBlueVip: boolean(user['is_blue_vip']),
    isCp: boolean(user['is_cp']),
    isOfficialCert: boolean(user['is_official_cert']),
    isAuthorStick: boolean(action?.['is_author_stick']),
    hasMedal: boolean(user['has_medal']),
    gender: number(user['gender']),
    description: text(user['description']) || undefined,
    level: number(user['level']),
    hasReply: replyCount > 0,
  }
}

export type Bubble = { index: number; count: number }
export type HotBubble = { text: string; digg_count: number }

function hotOf(node: Obj | undefined): HotBubble | undefined {
  if (!node) return undefined
  const candidates = [
    ...asArray(node['hot_list']),
    ...asArray(node['hot_comments']),
    ...asArray(node['hot_comment']),
  ]
  for (const raw of candidates) {
    const c = asObj(raw)
    if (!c) continue
    const common = asObj(c['common'])
    const content = asObj(common?.['content']) ?? asObj(c['content'])
    const value = text(content?.['text'] || content?.['pure_content'] || c['text'] || c['pure_content']).trim()
    if (!value) continue
    const stat = asObj(c['stat'])
    return { text: value, digg_count: number(stat?.['digg_count'] ?? c['digg_count']) }
  }
  return undefined
}

export function toBubbles(raw: unknown): { bubbles: Bubble[]; hotByPara: Record<string, HotBubble>; itemVersion: string } {
  const data = asObj(asObj(raw)?.['data']) ?? {}
  const counts = asObj(data['data']) ?? asObj(data['idea_data']) ?? {}
  const bubbles: Bubble[] = []
  const hotByPara: Record<string, HotBubble> = {}
  for (const [key, value] of Object.entries(counts)) {
    const entry = asObj(value)
    const count = number(entry?.['count'] ?? entry?.['idea_count'] ?? value)
    if (!Number.isFinite(Number(key)) || Number(key) < 0 || count <= 0) continue
    bubbles.push({ index: Number(key), count })
    const hot = hotOf(entry)
    if (hot) hotByPara[key] = hot
  }
  bubbles.sort((a, b) => a.index - b.index)
  return { bubbles, hotByPara, itemVersion: text(data['item_version']) }
}

/** 热门段评：按 comment_pos 的段号取每赞最高的一条。 */
export function toHotByPara(raw: unknown): { byPara: Record<string, Obj> } {
  const data = asObj(asObj(raw)?.['data']) ?? {}
  const byPara: Record<string, Obj> = {}
  for (const item of asArray(data['comment'])) {
    const c = asObj(item)
    if (!c) continue
    const pos = asObj(c['comment_pos'])
    const idx = number(pos?.['end_para_index'] || pos?.['start_para_index'])
    if (idx < 0 || !text(c['text'])) continue
    const prev = byPara[String(idx)]
    if (!prev || number(c['digg_count']) > number(prev['diggCount'])) byPara[String(idx)] = normalizeUgcComment(c)
  }
  return { byPara }
}

function normalizeComment(raw: unknown, paragraphText: string): Obj | undefined {
  const c = asObj(raw)
  if (!c) return undefined
  return normalizeUgcComment(c, paragraphText)
}

function normalizeUgcComment(c: Obj, paragraphText = ''): Obj {
  const common = asObj(c['common']) ?? asObj(c['Common']) ?? {}
  const content = asObj(common['content']) ?? asObj(c['content']) ?? {}
  const user = userInfoOf(c, common)
  const stat = asObj(c['stat']) ?? {}
  const expand = asObj(c['expand']) ?? {}
  const action = asObj(c['user_action'])
  const replyCount = number(stat['reply_count'] ?? c['reply_count'])
  const created = number(common['create_timestamp'] ?? c['create_timestamp'])
  const id = text(c['comment_id'] || c['id'])
  return {
    id,
    text: text(content['text'] || content['pure_content'] || c['text'] || c['pure_content']),
    images: imagesOf(content),
    userInfo: {
      userName: text(user['user_name'] || user['nickname'] || user['user_id'] || c['user_name']) || '匿名用户',
      avatar: text(user['user_avatar'] || user['avatar_url'] || c['avatar']),
    },
    createTs: created,
    replyCount,
    diggCount: number(stat['digg_count'] ?? c['digg_count']),
    showPv: number(stat['show_pv'] ?? c['show_pv']),
    expand: {
      score: expand['score'] ?? c['score'] ?? undefined,
      score_suffix_text: text(expand['score_suffix_text'] || c['score_suffix_text']) || undefined,
      para_src_content: text(expand['para_src_content'] || c['para_src_content']) || paragraphText || undefined,
      sortTimestamp: number(expand['sort_timestamp'] ?? c['sort_timestamp']) || created,
    },
    additionText: '',
    tags: tagsOf(user, action, replyCount),
    replies: [],
  }
}

/** comment/list 主链与 idea/comment_list 兜底链收敛成同一个 viewer 页形状。 */
export function toCommentPage(raw: unknown): Obj {
  const payload = asObj(asObj(raw)?.['data']) ?? {}
  const common = asObj(payload['common_list_info']) ?? asObj(payload['comment_list_info']) ?? {}
  const rawList = asArray(payload['data_list'] ?? payload['mix_data'] ?? payload['comment_list'] ?? payload['comments'])
    .map((item) => asObj(item)?.['comment'] ? asObj(asObj(item)?.['comment']) : asObj(item))
    .filter((item): item is Obj => item !== undefined)
  const first = asObj(rawList[0])?.['expand']
  const paragraphText = text(asObj(first)?.['para_src_content'])
  const dataList = rawList.map((item) => ({ comment: normalizeComment(item, paragraphText), data_type: 1 }))
    .filter((item) => item.comment !== undefined)
  const cursor = text(common['cursor'] ?? common['next_cursor'] ?? common['offset'] ?? common['next_offset'] ?? payload['next_cursor'] ?? payload['offset'])
  const result: Obj = {
    common_list_info: {
      cursor,
      has_more: common['has_more'] !== false,
      total: number(common['total'] ?? payload['total'] ?? dataList.length),
    },
    data_list: dataList,
  }
  if (paragraphText) result['para_src_content'] = paragraphText
  if (payload['item_version'] !== undefined) result['item_version'] = text(payload['item_version'])
  return result
}

/** 书评/章评的 UGC 页：保留 reference 的 comment/count/next_offset 三个分页键。 */
export function toUgcCommentPage(raw: unknown): Obj {
  const payload = asObj(asObj(raw)?.['data']) ?? {}
  const list = asArray(payload['comment'] ?? payload['comments'] ?? payload['data_list'] ?? payload['data'])
    .map((item) => {
      const obj = asObj(item)
      if (!obj) return undefined
      return normalizeUgcComment(asObj(obj['comment']) ?? obj)
    })
    .filter((item): item is Obj => item !== undefined)
  return {
    comment: list,
    count: number(payload['count'] ?? payload['comment_cnt'] ?? payload['total'] ?? list.length),
    has_more: payload['has_more'] !== false,
    next_offset: number(payload['next_offset'] ?? (asObj(payload['common_list_info'])?.['offset'] ?? 0)),
  }
}

function normalizeReply(raw: unknown, nested = false): Obj | undefined {
  const r = asObj(raw)
  if (!r) return undefined
  const common = asObj(r['Common']) ?? asObj(r['common']) ?? {}
  const content = asObj(common['content']) ?? {}
  const user = userInfoOf(r, common)
  const stat = asObj(r['stat']) ?? {}
  const action = asObj(r['user_action'])
  const sub = asArray(r['sub_reply'])
  const created = number(common['create_timestamp'] ?? r['create_time'])
  const id = text(r['reply_id'] ?? r['comment_id'] ?? r['id'])
  const item: Obj = {
    id,
    text: text(content['text'] || r['content'] || r['text']),
    images: imagesOf(content),
    userInfo: {
      userName: text(user['user_name'] || user['encode_user_id'] || user['user_id'] || r['user_name']) || '匿名用户',
      avatar: text(user['user_avatar'] ?? user['avatar_url'] ?? r['avatar']),
    },
    createTs: created,
    diggCount: number(stat['digg_count'] ?? r['digg_count'] ?? r['like_count']),
    isAuthor: boolean(user['is_author'] ?? r['is_author'] ?? r['has_author_digg']),
    tags: tagsOf(user, action, 0),
  }
  if (nested) return item
  item['subReplies'] = sub.map((x) => normalizeReply(x, true)).filter((x): x is Obj => x !== undefined)
  return item
}

export function toReplyPage(raw: unknown): Obj {
  const payload = asObj(asObj(raw)?.['data']) ?? {}
  // 回复接口的分页键是 comment_list_info；common_list_info 只是其它来源的写法，一并兼容。
  const common = asObj(payload['comment_list_info']) ?? asObj(payload['common_list_info']) ?? {}
  const list = asArray(payload['reply_list'] ?? payload['reply_infos'] ?? payload['replies'] ?? payload['data_list'] ?? payload['comment_list'] ?? payload['list'] ?? asObj(payload['comment'])?.['reply_list'])
  const replies = list
    .map((item) => normalizeReply(item))
    .filter((item): item is Obj => item !== undefined)
  const result: Obj = { reply_list: replies }
  if (Object.keys(common).length > 0) {
    result['common_list_info'] = {
      cursor: text(common['cursor'] ?? common['offset']),
      has_more: common['has_more'] !== false,
      total: number(common['total'] ?? replies.length),
    }
  }
  return result
}

/** 作者有话说：兜底链里 topic 可能包一层 data，也可能就是纯文本。 */
export function toAuthorSay(raw: unknown): { topic: Obj | null } {
  const data = asObj(asObj(raw)?.['data']) ?? {}
  const inner = asObj(data['data']) ?? data
  const topic = asObj(inner['topic']) ?? (text(inner['pure_content'] || inner['content'] || inner['text']) ? inner : undefined)
  if (!topic) return { topic: null }
  const content = asObj(topic['content'])
  if (!text(content?.['text'] ?? topic['pure_content'] ?? topic['content'] ?? topic['text']).trim()) return { topic: null }
  return { topic }
}
