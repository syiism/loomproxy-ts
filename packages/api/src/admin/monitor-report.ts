// 接口监控独立报表（内存渲染、不落盘）：给运维导出/发人用的单页 HTML。
// 包含周期概览、调用趋势、接口排行、数据源/服务占比、内容维度榜与覆盖率、接口明细表。
import type { SubjectCoverageRow, SubjectDim, SubjectItem } from '@loomproxy/contract'
import type { MonitorItem, MonitorKindSummary } from './monitor.ts'

export type MonitorReportInput = {
  days: number
  since: string
  generatedAt: string
  tzOffsetHours: number
  summary: {
    total: number
    success: number
    failed: number
    in_band_failed: number
    success_rate: number
    avg_latency_ms: number
    max_latency_ms: number
    lifetime_total: number
    by_kind: Record<'source' | 'service', MonitorKindSummary>
    items: MonitorItem[]
  }
  trend: Array<{ day: string; source: string; total: number; success: number; failed: number }>
  subjects: Record<SubjectDim, SubjectItem[]>
  coverage: SubjectCoverageRow[]
  nameCache: { books: number; chapters: number }
}

const MEDIA_LABEL: Record<string, string> = { novel: '小说', audio: '音频', comic: '漫画', video: '视频' }
const DIM_TITLE: Record<SubjectDim, string> = {
  keyword: '搜索热词 Top 8',
  book: '阅读书目 Top 8',
  chapter: '章节 Top 8',
  media: '媒介分布',
}

function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string
  ))
}

const fmtInt = (n: number) => Math.round(Number(n) || 0).toLocaleString('en-US')
const pct = (n: number, d: number) => (d > 0 ? (n / d) * 100 : 0)
const rateTone = (r: number) => (r >= 95 ? 'ok' : r >= 80 ? 'warn' : 'bad')

function localTime(iso: string, tzOffsetHours: number): string {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return iso
  const base = new Date(t + tzOffsetHours * 3_600_000).toISOString()
  return `${base.slice(0, 10)} ${base.slice(11, 19)}`
}

function aggregateTrend(trend: MonitorReportInput['trend']) {
  const byDay = new Map<string, { day: string; total: number; success: number; failed: number }>()
  for (const r of trend) {
    const cur = byDay.get(r.day) ?? { day: r.day, total: 0, success: 0, failed: 0 }
    cur.total += r.total
    cur.success += r.success
    cur.failed += r.failed
    byDay.set(r.day, cur)
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day))
}

function trendChart(trend: MonitorReportInput['trend']): string {
  const rows = aggregateTrend(trend)
  if (rows.length === 0) return '<div class="empty">所选周期内暂无调用趋势（明细清理后不保留按天趋势）</div>'
  const max = Math.max(1, ...rows.map((r) => r.total))
  const cols = rows
    .map((r) => {
      const h = Math.max(2, Math.round((r.total / max) * 100))
      const failFlex = Math.max(0, r.failed)
      const okFlex = Math.max(0, r.success)
      return `<div class="trend-col" title="${esc(r.day)}：共 ${r.total}，成功 ${r.success}，失败 ${r.failed}">
        <div class="trend-num">${r.total > 0 ? fmtInt(r.total) : ''}</div>
        <div class="trend-track"><div class="trend-bar" style="height:${h}%">
          ${failFlex > 0 ? `<div class="trend-fail" style="flex:${failFlex}"></div>` : ''}
          ${okFlex > 0 ? `<div class="trend-ok" style="flex:${okFlex}"></div>` : ''}
        </div></div>
        <div class="trend-label">${esc(r.day.slice(5))}</div>
      </div>`
    })
    .join('')
  return `<div class="trend">${cols}</div>
    <div class="legend"><span><i class="dot ok"></i>成功</span><span><i class="dot bad"></i>失败</span></div>`
}

function topInterfaceBars(items: MonitorItem[]): string {
  const top = [...items].sort((a, b) => b.total - a.total).slice(0, 8)
  if (top.length === 0) return '<div class="empty">所选周期内暂无接口调用</div>'
  const max = Math.max(1, ...top.map((r) => r.total))
  return top
    .map((r) => {
      const w = Math.max(1, Math.round((r.total / max) * 100))
      const tone = r.kind === 'service' ? 'service' : 'source'
      return `<div class="hbar-row" title="${esc(r.source)} / ${esc(r.action)}">
        <div class="hbar-label">
          <span class="kind-dot ${tone}"></span>
          <span class="truncate">${esc(r.resource_name)} · ${esc(r.action_name)}</span>
        </div>
        <div class="hbar-track"><div class="hbar-fill ${tone}" style="width:${w}%"></div></div>
        <div class="hbar-val">${fmtInt(r.total)}</div>
      </div>`
    })
    .join('')
}

function kindShare(byKind: MonitorReportInput['summary']['by_kind']): string {
  const s = byKind.source.total
  const v = byKind.service.total
  const total = s + v
  if (total === 0) return '<div class="empty">暂无数据</div>'
  const sp = Math.round((s / total) * 100)
  const vp = 100 - sp
  return `<div class="share-bar">
      ${s > 0 ? `<div class="share-source" style="width:${sp}%"></div>` : ''}
      ${v > 0 ? `<div class="share-service" style="width:${vp}%"></div>` : ''}
    </div>
    <div class="share-labels">
      <div><span class="kind-dot source"></span>数据源 <b>${fmtInt(s)}</b>（${sp}%）</div>
      <div><span class="kind-dot service"></span>服务 <b>${fmtInt(v)}</b>（${vp}%）</div>
    </div>`
}

function dimCard(dim: SubjectDim, items: SubjectItem[]): string {
  const title = DIM_TITLE[dim]
  const list = (items || []).slice(0, 8)
  if (list.length === 0) {
    return `<div class="dim-card"><div class="dim-title">${title}</div><div class="empty small">暂无数据</div></div>`
  }
  const max = Math.max(1, ...list.map((it) => it.total))
  const rows = list
    .map((it, idx) => {
      const label = dim === 'media' ? (it.label || MEDIA_LABEL[it.name] || it.name || '未判定') : (it.name || '—')
      const w = Math.max(2, Math.round((it.total / max) * 100))
      const unit = dim === 'book' ? '人' : '次'
      return `<div class="dim-row">
        <div class="dim-rank">${idx + 1}</div>
        <div class="dim-main">
          <div class="dim-line"><span class="truncate" title="${esc(label)}">${esc(label)}</span><span class="dim-val">${fmtInt(it.total)} ${unit}</span></div>
          <div class="dim-track"><div class="dim-fill" style="width:${w}%"></div></div>
        </div>
      </div>`
    })
    .join('')
  return `<div class="dim-card"><div class="dim-title">${title}</div>${rows}</div>`
}

function coverageTable(rows: SubjectCoverageRow[]): string {
  const filtered = rows.filter((r) => r.rows >= 5)
  const use = (filtered.length > 0 ? filtered : rows).slice(0, 30)
  if (use.length === 0) return '<div class="empty">暂无内容维度覆盖率数据（仅统计数据源调用，服务接口不计入）</div>'
  const pctBadge = (n: number, d: number, bad: boolean) => {
    const p = pct(n, d)
    const tone = bad ? 'bad' : p >= 95 ? 'ok' : p >= 80 ? 'warn' : 'muted'
    return `<span class="badge ${tone}">${Math.round(p)}%</span>`
  }
  const body = use
    .map((r) => {
      const bookBad = r.expect_book && pct(r.has_book_name, r.rows) < 90
      const identBad = r.expect_book && pct(r.has_book_ident, r.rows) < 90
      const chapterBad = r.action === 'chapter' && pct(r.has_chapter_title, r.rows) < 90
      const mediaBad = pct(r.has_media, r.rows) < 90
      return `<tr>
        <td class="mono">${esc(r.source)} <span class="muted">/ ${esc(r.action)}</span></td>
        <td class="num">${fmtInt(r.rows)}</td>
        <td>${pctBadge(r.has_book_name, r.rows, bookBad)}</td>
        <td>${pctBadge(r.has_book_ident, r.rows, identBad)}</td>
        <td>${pctBadge(r.has_chapter_title, r.rows, chapterBad)}</td>
        <td>${pctBadge(r.has_media, r.rows, mediaBad)}</td>
        <td class="num ${r.failed > 0 ? 'bad-text' : ''}">${fmtInt(r.failed)}</td>
        <td class="num ${r.in_band_failed > 0 ? 'bad-text' : ''}">${fmtInt(r.in_band_failed)}</td>
      </tr>`
    })
    .join('')
  return `<div class="table-wrap"><table>
    <thead><tr><th>数据源 / 接口</th><th class="num">明细</th><th>书名</th><th>书目标识</th><th>章节名</th><th>媒介</th><th class="num">失败</th><th class="num">带内失败</th></tr></thead>
    <tbody>${body}</tbody>
  </table></div>
  <div class="note">只展示明细数 ≥ 5 的组合；search/explore 本就没有具体书名，空书名不标红。</div>`
}

function interfaceTable(summary: MonitorReportInput['summary']): string {
  const rows = [...summary.items].sort((a, b) => b.total - a.total)
  if (rows.length === 0) return '<div class="empty">所选周期内暂无接口调用记录</div>'
  const body = rows
    .map((r) => {
      const tone = rateTone(r.success_rate)
      const kindLabel = r.kind === 'service' ? '服务' : '数据源'
      const kindClass = r.kind === 'service' ? 'service' : 'source'
      const path = r.path ? `${r.method} ${r.path}` : r.action
      return `<tr>
        <td><span class="kind-pill ${kindClass}">${kindLabel}</span></td>
        <td>
          <div class="strong">${esc(r.resource_name)}</div>
          <div class="mono muted">${esc(r.source)}</div>
        </td>
        <td>
          <div>${esc(r.action_name)}</div>
          <div class="mono muted">${esc(path)}</div>
        </td>
        <td class="num">${fmtInt(r.total)}</td>
        <td>
          <div class="rate-cell">
            <div class="rate-track"><div class="rate-fill ${tone}" style="width:${Math.max(0, Math.min(100, r.success_rate))}%"></div></div>
            <span class="rate-text ${tone}">${r.success_rate.toFixed(1)}%</span>
          </div>
        </td>
        <td class="num ${r.failed > 0 ? 'bad-text' : ''}">${fmtInt(r.failed)}${r.in_band_failed > 0 ? `<div class="sub">带内 ${fmtInt(r.in_band_failed)}</div>` : ''}</td>
        <td class="num">${r.avg_latency_ms}ms</td>
        <td class="num muted">${r.max_latency_ms}ms</td>
        <td class="num muted">${fmtInt(r.lifetime)}</td>
      </tr>`
    })
    .join('')
  return `<div class="table-wrap"><table>
    <thead><tr><th>类型</th><th>资源</th><th>接口</th><th class="num">本期调用</th><th>成功率</th><th class="num">失败</th><th class="num">平均耗时</th><th class="num">最慢</th><th class="num">历史累计</th></tr></thead>
    <tbody>${body}</tbody>
  </table></div>`
}

export function renderMonitorReport(input: MonitorReportInput): string {
  const { summary } = input
  const periodLabel = input.days === 1 ? '近 1 天' : `近 ${input.days} 天`
  const generated = localTime(input.generatedAt, input.tzOffsetHours)
  const dims: SubjectDim[] = ['keyword', 'book', 'chapter', 'media']
  const dimHtml = dims.map((d) => dimCard(d, input.subjects[d] ?? [])).join('')

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>LoomProxy 接口监控报表</title>
<style>
:root{--bg:#f4f6f9;--card:#fff;--text:#17212f;--muted:#6b7280;--border:#e4e8ee;--blue:#3b6ef6;--green:#1f9d63;--red:#d64545;--amber:#d98a1a;--soft:#f8fafc}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:1180px;margin:0 auto;padding:26px 20px 44px}
.top{display:flex;flex-wrap:wrap;gap:14px;align-items:flex-end;justify-content:space-between;margin-bottom:18px}
h1{font-size:23px;line-height:1.2;margin:0 0 6px;letter-spacing:-.02em}
.meta{color:var(--muted);font-size:12.5px}
.toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.btn{display:inline-flex;align-items:center;gap:4px;padding:6px 11px;border:1px solid var(--border);border-radius:8px;background:#fff;color:var(--text);font-size:12.5px;text-decoration:none;cursor:pointer}
.btn:hover{border-color:#cbd2dc;background:var(--soft)}
.btn.active{background:var(--blue);border-color:var(--blue);color:#fff}
.btn.primary{background:var(--blue);border-color:var(--blue);color:#fff}
.cards{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-bottom:18px}
.card{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:15px 17px;box-shadow:0 1px 2px rgba(16,24,40,.035)}
.kpi-label{font-size:12px;color:var(--muted);margin-bottom:5px}
.kpi-value{font-size:24px;font-weight:650;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.kpi-value.ok{color:var(--green)}.kpi-value.warn{color:var(--amber)}.kpi-value.bad{color:var(--red)}
.kpi-sub{font-size:11.5px;color:var(--muted);margin-top:5px}
.panel{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:17px 18px;box-shadow:0 1px 2px rgba(16,24,40,.035);margin-bottom:18px;break-inside:avoid}
.panel h2{font-size:14.5px;margin:0 0 12px;font-weight:650}
.panel-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:12px}
.panel-head h2{margin:0}
.panel-head .note{margin:0}
.grid2{display:grid;grid-template-columns:1.35fr 1fr;gap:18px;margin-bottom:18px}
.grid2 .panel{margin-bottom:0}
.note{color:var(--muted);font-size:12px;margin-top:8px}
.empty{padding:28px 12px;text-align:center;color:var(--muted);font-size:12.5px;background:var(--soft);border-radius:10px}
.empty.small{padding:16px 8px}
.trend{display:flex;align-items:flex-end;gap:10px;height:178px;padding:6px 4px 0;border-bottom:1px solid var(--border)}
.trend-col{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;height:100%}
.trend-num{font-size:10.5px;color:var(--muted);margin-bottom:3px;font-variant-numeric:tabular-nums}
.trend-track{width:100%;max-width:38px;flex:1;display:flex;align-items:flex-end}
.trend-bar{width:100%;max-width:38px;border-radius:6px 6px 0 0;overflow:hidden;display:flex;flex-direction:column;min-height:2px;background:#dbe4f3}
.trend-fail{background:var(--red)}
.trend-ok{background:var(--green)}
.trend-label{font-size:10.5px;color:var(--muted);margin-top:6px;white-space:nowrap}
.legend{display:flex;gap:14px;font-size:11.5px;color:var(--muted);margin-top:8px;align-items:center}
.dot{width:8px;height:8px;border-radius:50%;display:inline-block;margin-right:4px}
.dot.ok{background:var(--green)}.dot.bad{background:var(--red)}
.hbar-row{display:grid;grid-template-columns:minmax(120px,1.25fr) 1fr 52px;gap:9px;align-items:center;margin-bottom:9px}
.hbar-label{display:flex;align-items:center;gap:6px;min-width:0;font-size:12.5px}
.truncate{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.hbar-track{height:8px;border-radius:999px;background:#eef1f5;overflow:hidden}
.hbar-fill{height:100%;border-radius:999px}
.hbar-fill.source{background:var(--blue)}
.hbar-fill.service{background:var(--amber)}
.hbar-val{text-align:right;font-size:12px;font-variant-numeric:tabular-nums;color:var(--muted)}
.kind-dot{width:8px;height:8px;border-radius:2px;display:inline-block;flex:none}
.kind-dot.source{background:var(--blue)}.kind-dot.service{background:var(--amber)}
.share-bar{display:flex;height:14px;border-radius:999px;overflow:hidden;background:#eef1f5;margin:4px 0 12px}
.share-source{background:var(--blue)}
.share-service{background:var(--amber)}
.share-labels{display:flex;flex-wrap:wrap;gap:14px;font-size:12.5px;color:var(--muted)}
.share-labels b{color:var(--text);font-variant-numeric:tabular-nums}
.dim-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
.dim-card{border:1px solid var(--border);border-radius:12px;padding:13px 14px;background:#fcfdfe}
.dim-title{font-size:13px;font-weight:650;margin-bottom:9px}
.dim-row{display:flex;gap:8px;align-items:flex-start;margin-bottom:8px}
.dim-rank{width:16px;flex:none;font-size:11px;color:var(--muted);text-align:right;padding-top:1px}
.dim-main{flex:1;min-width:0}
.dim-line{display:flex;justify-content:space-between;gap:8px;font-size:12px;margin-bottom:3px}
.dim-val{color:var(--muted);font-variant-numeric:tabular-nums;flex:none}
.dim-track{height:5px;border-radius:999px;background:#edf0f4;overflow:hidden}
.dim-fill{height:100%;background:#8aa8f8;border-radius:999px}
.table-wrap{overflow-x:auto;border:1px solid var(--border);border-radius:10px}
table{width:100%;border-collapse:collapse;font-size:12.5px}
th,td{padding:9px 10px;text-align:left;border-bottom:1px solid var(--border);vertical-align:middle}
th{background:var(--soft);color:var(--muted);font-weight:600;font-size:11.5px;white-space:nowrap}
tr:last-child td{border-bottom:none}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px}
.muted{color:var(--muted)}
.strong{font-weight:550}
.sub{font-size:10.5px;color:var(--muted)}
.bad-text{color:var(--red)}
.kind-pill{display:inline-block;padding:2px 7px;border-radius:999px;font-size:11px;font-weight:550;white-space:nowrap}
.kind-pill.source{background:#eaf0ff;color:#2f5bd3}
.kind-pill.service{background:#fff4e3;color:#b06a09}
.badge{display:inline-block;padding:2px 7px;border-radius:6px;font-size:11px;font-weight:550;font-variant-numeric:tabular-nums}
.badge.ok{background:#e8f6ef;color:#177a4d}
.badge.warn{background:#fff5e4;color:#a6670b}
.badge.bad{background:#fdeaea;color:#b62f2f}
.badge.muted{background:#f0f2f5;color:#6b7280}
.rate-cell{display:flex;align-items:center;gap:8px;min-width:118px}
.rate-track{flex:1;height:6px;border-radius:999px;background:#edf0f4;overflow:hidden}
.rate-fill{height:100%;border-radius:999px}
.rate-fill.ok{background:var(--green)}.rate-fill.warn{background:var(--amber)}.rate-fill.bad{background:var(--red)}
.rate-text{font-size:11.5px;font-variant-numeric:tabular-nums;min-width:44px;text-align:right}
.rate-text.ok{color:var(--green)}.rate-text.warn{color:var(--amber)}.rate-text.bad{color:var(--red)}
.footer{color:var(--muted);font-size:11.5px;margin-top:6px;line-height:1.7}
@media (max-width:900px){
  .cards{grid-template-columns:repeat(2,minmax(0,1fr))}
  .grid2{grid-template-columns:1fr}
  .dim-grid{grid-template-columns:1fr}
}
@media (max-width:560px){
  .cards{grid-template-columns:1fr}
  .wrap{padding:18px 12px 32px}
}
@media print{
  body{background:#fff}
  .wrap{max-width:none;padding:0}
  .toolbar{display:none}
  .panel,.card{box-shadow:none;break-inside:avoid}
  .panel{margin-bottom:12px}
}
</style>
</head>
<body>
<div class="wrap">
  <header class="top">
    <div>
      <h1>LoomProxy 接口监控报表</h1>
      <div class="meta">统计周期：${esc(periodLabel)}（${esc(localTime(input.since, input.tzOffsetHours))} 起）　生成时间：${esc(generated)}　时区：UTC+${input.tzOffsetHours}</div>
    </div>
    <div class="toolbar">
      <a class="btn" href="/admin/monitor">← 返回监控</a>
      <a class="btn" href="?days=${input.days}">刷新</a>
      <a class="btn ${input.days === 1 ? 'active' : ''}" href="?days=1">近 1 天</a>
      <a class="btn ${input.days === 7 ? 'active' : ''}" href="?days=7">近 7 天</a>
      <a class="btn ${input.days === 30 ? 'active' : ''}" href="?days=30">近 30 天</a>
      <button class="btn primary" onclick="window.print()">打印 / 导出 PDF</button>
    </div>
  </header>

  <div class="cards">
    <div class="card">
      <div class="kpi-label">本期总请求</div>
      <div class="kpi-value">${fmtInt(summary.total)}</div>
      <div class="kpi-sub">历史累计 ${fmtInt(summary.lifetime_total)}</div>
    </div>
    <div class="card">
      <div class="kpi-label">整体成功率</div>
      <div class="kpi-value ${rateTone(summary.success_rate)}">${summary.success_rate.toFixed(1)}%</div>
      <div class="kpi-sub">成功 ${fmtInt(summary.success)} / 失败 ${fmtInt(summary.failed)}</div>
    </div>
    <div class="card">
      <div class="kpi-label">失败请求</div>
      <div class="kpi-value ${summary.failed > 0 ? 'bad' : ''}">${fmtInt(summary.failed)}</div>
      <div class="kpi-sub">其中带内失败 ${fmtInt(summary.in_band_failed)}</div>
    </div>
    <div class="card">
      <div class="kpi-label">平均 / 最慢耗时</div>
      <div class="kpi-value">${summary.avg_latency_ms}ms</div>
      <div class="kpi-sub">最慢 ${summary.max_latency_ms}ms · 接口 ${fmtInt(summary.items.length)} 个</div>
    </div>
  </div>

  <div class="grid2">
    <div class="panel">
      <div class="panel-head"><h2>调用趋势</h2><div class="note">按天汇总，堆叠显示成功 / 失败</div></div>
      ${trendChart(input.trend)}
    </div>
    <div class="panel">
      <div class="panel-head"><h2>数据源 / 服务占比</h2></div>
      ${kindShare(summary.by_kind)}
      <div class="panel-head" style="margin-top:18px"><h2>接口调用 Top 8</h2></div>
      ${topInterfaceBars(summary.items)}
    </div>
  </div>

  <div class="panel">
    <div class="panel-head"><h2>接口统计明细</h2><div class="note">按本期调用量排序；历史累计来自 api_call_stats 聚合表</div></div>
    ${interfaceTable(summary)}
  </div>

  <div class="panel">
    <div class="panel-head"><h2>内容维度榜</h2><div class="note">仅统计数据源调用，排除服务接口；窗口与报表周期一致</div></div>
    <div class="dim-grid">${dimHtml}</div>
    <div class="note">书名榜按访问人数排序（同数据源内按用户去重），其余维度按请求数排序；命名缓存 ${fmtInt(input.nameCache.books)} 本书名 / ${fmtInt(input.nameCache.chapters)} 条章节名。</div>
  </div>

  <div class="panel">
    <div class="panel-head"><h2>内容维度覆盖率</h2><div class="note">来源：窗口内已落库明细，按 数据源 × 接口 统计</div></div>
    ${coverageTable(input.coverage)}
  </div>

  <div class="footer">
    读数为生成时刻的快照：本期数据来自 api_call_logs 明细（受 MONITOR_RETENTION_DAYS 保留期影响），历史累计来自 api_call_stats 聚合表（不随明细清零删除）。<br>
    失败 = HTTP 4xx/5xx + 带内失败（HTTP 200 但业务载荷为错误）。
  </div>
</div>
</body>
</html>`
}
