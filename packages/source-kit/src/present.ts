// 出口的两个平台改写（迁移-TS-1 §5.4）：打标与观测抽取。
// source 字段写数据源码（下游据此路由详情/正文）；kind 首项写数据源中文显示名（给人看的标签）。
import type { BookItem, CallSubject, SearchResponse } from '@loomproxy/contract'

/**
 * kind 首项打标；保持原形状（字符串/数组）。
 * 已有同名项（中文显示名或旧源码）都剔掉后放到最前，不重复第二遍；其它项原样保留。
 */
export function prependSourceToKind(v: unknown, source: string, drop?: string): unknown {
  const dropped = (s: string): boolean => s === source || (drop !== undefined && s === drop)
  if (v === undefined || v === null || v === '') return source
  if (typeof v === 'string') {
    const rest = v
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p !== '' && !dropped(p))
    return rest.length === 0 ? source : [source, ...rest].join(',')
  }
  if (Array.isArray(v)) {
    const rest = v.filter((e) => !(typeof e === 'string' && dropped(e.trim())))
    return [source, ...rest]
  }
  return v
}

/** 没有 bookList 这个键就不打标：带内错误正文长这样，打标等于给失败响应塞空列表 */
export function stampSearchSource(result: unknown, source: string, kindLabel = source): unknown {
  if (!result || typeof result !== 'object') return result
  if (!('bookList' in (result as Record<string, unknown>))) return result
  const r = result as SearchResponse
  if (!Array.isArray(r.bookList)) return result
  const label = kindLabel || source
  const bookList = r.bookList.map((b) => ({
    ...b,
    source,
    kind: prependSourceToKind(b.kind, label, source),
  }))
  return { ...r, bookList }
}
