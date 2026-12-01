// 上游响应 → 网关 DTO。这里是本服务唯一的“源专属知识”，必须是纯函数、可单测、不连网。
// 输出形状对齐 comment-viewer 内置的 paragraph/reply adapter：解析逻辑留在前端，网关不做渲染。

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

function baseInfo(common: Obj | undefined): Obj {
  const info = asObj(common?.['user_info'])
  return asObj(info?.['base_info']) ?? info ?? {}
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

export function toBubbles(raw: unknown): { bubbles: Bubble[]; itemVersion: string } {
  const data = asObj(asObj(raw)?.['data']) ?? {}
  const counts = asObj(data['data']) ?? {}
  const bubbles: Bubble[] = []
  for (const [key, value] of Object.entries(counts)) {
    const entry = asObj(value)
    const count = number(entry?.['count'])
    if (!Number.isFinite(Number(key)) || count <= 0) continue
    bubbles.push({ index: Number(key), count })
  }
  bubbles.sort((a, b) => a.index - b.index)
  return { bubbles, itemVersion: text(data['item_version']) }
}

function normalizeComment(raw: unknown, paragraphText: string): Obj | undefined {
  const c = asObj(raw)
  if (!c) return undefined
  const common = asObj(c['common']) ?? {}
  const content = asObj(common['content']) ?? {}
  const user = baseInfo(common)
  const stat = asObj(c['stat']) ?? {}
  const expand = asObj(c['expand']) ?? {}
  const action = asObj(c['user_action'])
  const replyCount = number(stat['reply_count'])
  const created = number(common['create_timestamp'])
  const id = text(c['comment_id'] || c['id'])
  return {
    id,
    text: text(content['text']),
    images: imagesOf(content),
    userInfo: {
      userName: text(user['user_name'] || user['nickname'] || user['user_id'] || c['user_name']) || '匿名用户',
      avatar: text(user['user_avatar']),
    },
    createTs: created,
    replyCount,
    diggCount: number(stat['digg_count']),
    showPv: number(stat['show_pv']),
    expand: {
      score: expand['score'] ?? undefined,
      score_suffix_text: text(expand['score_suffix_text']) || undefined,
      para_src_content: text(expand['para_src_content']) || paragraphText || undefined,
      sortTimestamp: number(expand['sort_timestamp']) || created,
    },
    additionText: '',
    tags: tagsOf(user, action, replyCount),
    replies: [],
  }
}

export function toCommentPage(raw: unknown): Obj {
  const payload = asObj(asObj(raw)?.['data']) ?? {}
  const common = asObj(payload['common_list_info']) ?? {}
  const rawList = asArray(payload['data_list'])
    .map((item) => asObj(asObj(item)?.['comment']))
    .filter((item): item is Obj => item !== undefined)
  const first = asObj(rawList[0])?.['expand']
  const paragraphText = text(asObj(first)?.['para_src_content'])
  const dataList = rawList.map((item) => ({ comment: normalizeComment(item, paragraphText), data_type: 1 }))
    .filter((item) => item.comment !== undefined)
  const result: Obj = {
    common_list_info: {
      cursor: text(common['cursor']),
      has_more: common['has_more'] !== false,
      total: number(common['total']),
    },
    data_list: dataList,
  }
  if (paragraphText) result['para_src_content'] = paragraphText
  if (payload['item_version'] !== undefined) result['item_version'] = text(payload['item_version'])
  return result
}

function normalizeReply(raw: unknown, nested = false): Obj | undefined {
  const r = asObj(raw)
  if (!r) return undefined
  const common = asObj(r['Common']) ?? asObj(r['common']) ?? {}
  const content = asObj(common['content']) ?? {}
  const user = baseInfo(common)
  const stat = asObj(r['stat']) ?? {}
  const action = asObj(r['user_action'])
  const sub = asArray(r['sub_reply'])
  const created = number(common['create_timestamp'] || r['create_time'])
  const id = text(r['reply_id'] || r['id'])
  const item: Obj = {
    id,
    text: text(content['text'] || r['content'] || r['text']),
    images: imagesOf(content),
    userInfo: {
      userName: text(user['user_name'] || user['encode_user_id'] || user['user_id'] || r['user_name']) || '匿名用户',
      avatar: text(user['user_avatar'] || r['avatar']),
    },
    createTs: created,
    diggCount: number(stat['digg_count'] || r['digg_count'] || r['like_count']),
    isAuthor: boolean(user['is_author'] || r['is_author'] || r['has_author_digg']),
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
  const result: Obj = {
    reply_list: asArray(payload['reply_list'])
      .map((item) => normalizeReply(item))
      .filter((item): item is Obj => item !== undefined),
  }
  if (Object.keys(common).length > 0) {
    result['common_list_info'] = {
      cursor: text(common['cursor']),
      has_more: common['has_more'] !== false,
      total: number(common['total']),
    }
  }
  return result
}
