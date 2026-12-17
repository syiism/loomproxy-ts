<template>
  <div>
    <PageHeader title="接口监控" subtitle="统一查看数据源与服务接口的调用量、成功率与延迟；按所选时间窗口统计。" />

    <div class="card !p-4 mb-4 reveal flex flex-wrap items-center gap-x-5 gap-y-3">
      <div class="flex items-center gap-1 flex-wrap">
        <span class="text-xs text-text-muted mr-1">时间范围</span>
        <button v-for="r in RANGES" :key="r.key" @click="range = r.key"
                :class="range === r.key ? 'btn-primary btn-sm' : 'btn-ghost btn-sm'">
          {{ r.label }}
        </button>
      </div>
      <div class="flex items-center gap-1 flex-wrap">
        <span class="text-xs text-text-muted mr-1">资源类型</span>
        <button v-for="k in KINDS" :key="k.key" @click="kindFilter = k.key"
                :class="kindFilter === k.key ? 'btn-primary btn-sm' : 'btn-ghost btn-sm'">
          {{ k.label }}
        </button>
      </div>
      <div class="flex-1"></div>
      <div class="flex items-center gap-2 flex-wrap">
        <button @click="refreshNow" class="btn-ghost btn-sm">刷新</button>
        <button @click="openReport" class="btn-ghost btn-sm">生成报表</button>
        <label class="text-sm text-text-muted flex items-center gap-1.5 cursor-pointer">
          <input type="checkbox" v-model="autoRefresh"> 自动刷新
        </label>
      </div>
    </div>

    <div class="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-6 reveal">
      <div class="card !p-4">
        <div class="text-xs text-text-muted mb-1">总请求</div>
        <div class="font-mono text-xl font-medium">{{ currentOverview.total.toLocaleString() }}</div>
        <div class="text-xs text-text-muted mt-1">
          数据源 {{ overview.by_kind.source.total.toLocaleString() }} · 服务 {{ overview.by_kind.service.total.toLocaleString() }}
        </div>
      </div>
      <div class="card !p-4">
        <div class="text-xs text-text-muted mb-1">整体成功率</div>
        <div class="font-mono text-xl font-medium" :style="{ color: rateColor(currentOverview.success_rate) }">{{ currentOverview.success_rate.toFixed(1) }}%</div>
        <div class="text-xs text-text-muted mt-1">成功 {{ currentOverview.success.toLocaleString() }} / 失败 {{ currentOverview.failed.toLocaleString() }}</div>
      </div>
      <div class="card !p-4" :title="`常驻内存 RSS ${fmtBytes(overview.memory.rss)} · 堆 ${fmtBytes(overview.memory.heap_used)} / ${fmtBytes(overview.memory.heap_total)} · 外部 ${fmtBytes(overview.memory.external)}`">
        <div class="text-xs text-text-muted mb-1">内存占用</div>
        <div class="font-mono text-xl font-medium">{{ fmtBytes(overview.memory.rss) }}</div>
        <div class="text-xs text-text-muted mt-1">堆 {{ fmtBytes(overview.memory.heap_used) }} / {{ fmtBytes(overview.memory.heap_total) }} · 运行 {{ fmtUptime(overview.memory.uptime_sec) }}</div>
      </div>
      <div class="card !p-4">
        <div class="text-xs text-text-muted mb-1">平均耗时</div>
        <div class="font-mono text-xl font-medium">{{ currentOverview.avg_latency_ms }}ms</div>
        <div class="text-xs text-text-muted mt-1">最慢 {{ currentOverview.max_latency_ms }}ms · 历史累计 {{ currentOverview.lifetime_total.toLocaleString() }}</div>
      </div>
    </div>

    <div class="flex items-center gap-1 border-b border-border mb-5 overflow-x-auto reveal">
      <button v-for="t in TABS" :key="t.key" @click="switchTab(t.key)"
              class="px-3 py-2 text-sm whitespace-nowrap border-b-2 -mb-px transition-colors"
              :class="activeTab === t.key
                ? 'border-accent text-text font-medium'
                : 'border-transparent text-text-muted hover:text-text'">
        {{ t.label }}
      </button>
    </div>

    <!-- 接口统计 -->
    <template v-if="activeTab === 'interfaces'">
      <div class="reveal flex flex-wrap items-center gap-3 mb-3">
        <div class="text-sm text-text-muted">共 {{ filteredItems.length }} 个接口<span v-if="filteredItems.length !== items.length">（总计 {{ items.length }}）</span></div>
        <div class="flex-1"></div>
        <input v-model="itemQuery" placeholder="搜索资源 / 接口 / 路径" class="input input-sm sm:w-56">
      </div>
      <UiSpinner v-if="loading" />
      <UiEmpty v-else-if="error" title="加载失败" :text="error" />
      <UiEmpty v-else-if="filteredItems.length === 0" title="暂无调用数据" text="该时间范围内没有符合条件的数据源或服务接口调用。" />
      <UiTable v-else wrap-class="reveal overflow-x-auto mb-8">
        <thead>
          <tr>
            <th>类型</th>
            <th>资源</th>
            <th>接口</th>
            <th class="text-right">请求</th>
            <th class="text-right">成功率</th>
            <th class="text-right">失败</th>
            <th class="text-right">平均耗时</th>
            <th class="hidden md:table-cell text-right">最慢</th>
            <th class="hidden md:table-cell">最近调用</th>
            <th class="hidden lg:table-cell text-right">历史累计</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in filteredItems" :key="r.source + '/' + r.action">
            <td>
              <UiTag :tone="r.kind === 'service' ? 'yellow' : 'blue'"
                     :label="r.kind === 'service' ? '服务' : '数据源'" />
            </td>
            <td>
              <div class="text-sm">{{ r.resource_name }}</div>
              <div class="text-xs font-mono text-text-muted">{{ r.source }}</div>
            </td>
            <td>
              <div class="text-sm">{{ r.action_name }}</div>
              <div class="text-xs font-mono text-text-muted"><span v-if="r.path">{{ r.method }} {{ r.path }}</span><span v-else>{{ r.action }}</span></div>
            </td>
            <td class="text-right font-mono text-xs">{{ r.total.toLocaleString() }}</td>
            <td class="text-right font-mono text-xs" :style="{ color: rateColor(r.success_rate) }">{{ r.success_rate.toFixed(1) }}%</td>
            <td class="text-right font-mono text-xs" :style="r.failed > 0 ? 'color:rgb(var(--c-pale-red-fg))' : ''">
              {{ r.failed.toLocaleString() }}
              <div v-if="r.in_band_failed > 0" class="text-[11px] text-text-muted">带内 {{ r.in_band_failed }}</div>
            </td>
            <td class="text-right font-mono text-xs">{{ r.avg_latency_ms }}ms</td>
            <td class="hidden md:table-cell text-right font-mono text-xs text-text-muted">{{ r.max_latency_ms }}ms</td>
            <td class="hidden md:table-cell font-mono text-xs text-text-muted whitespace-nowrap">{{ r.last_called_at ? fmtDate(r.last_called_at) : '—' }}</td>
            <td class="hidden lg:table-cell text-right font-mono text-xs text-text-muted">{{ r.lifetime.toLocaleString() }}</td>
          </tr>
        </tbody>
      </UiTable>
    </template>

    <!-- 调用明细 -->
    <template v-else-if="activeTab === 'calls'">
      <div class="reveal flex flex-wrap items-center gap-2 mb-3">
        <div class="flex items-center gap-1">
          <button @click="setHistoryMode('live')" :class="historyMode === 'live' ? 'btn-primary btn-sm' : 'btn-ghost btn-sm'">实时调用</button>
          <button @click="setHistoryMode('history')" :class="historyMode === 'history' ? 'btn-primary btn-sm' : 'btn-ghost btn-sm'">落库明细</button>
        </div>
        <select v-model="historyFilter.source" class="input input-sm sm:w-44" @change="loadHistory(1)">
          <option value="">全部资源</option>
          <option v-for="o in resourceOptions" :key="o.code" :value="o.code">{{ o.name }}（{{ o.kind === 'service' ? '服务' : '数据源' }}）</option>
        </select>
        <select v-model="historyFilter.failed" class="input input-sm sm:w-28" @change="loadHistory(1)">
          <option value="">全部状态</option>
          <option value="1">仅失败</option>
          <option value="0">仅成功</option>
        </select>
        <input v-model="historyFilter.username" placeholder="调用者" class="input input-sm sm:w-32 font-mono"
               @keydown.enter="loadHistory(1)">
        <input v-model="historyFilter.keyword" placeholder="搜索词 / 书名 / 章节" class="input input-sm sm:w-48"
               @keydown.enter="loadHistory(1)">
        <button @click="loadHistory(1)" class="btn-ghost btn-sm">筛选</button>
        <button @click="resetHistoryFilter" class="btn-ghost btn-sm">重置</button>
        <div class="flex-1"></div>
        <span class="text-xs text-text-muted">共 {{ historyTotal < 0 ? 0 : historyTotal.toLocaleString() }} 条</span>
      </div>
      <UiTable wrap-class="reveal overflow-x-auto mb-3" table-class="min-w-[1080px]">
        <thead>
          <tr>
            <th>时间</th>
            <th>调用者</th>
            <th>资源</th>
            <th>接口</th>
            <th>状态</th>
            <th class="text-right">耗时</th>
            <th class="hidden lg:table-cell">IP</th>
            <th>内容 / 详情</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in history" :key="r.id">
            <td class="font-mono text-xs text-text-muted whitespace-nowrap align-top">{{ fmtDate(r.created_at) }}</td>
            <td class="text-sm whitespace-nowrap align-top">
              <span v-if="r.username" class="font-medium">{{ r.username }}</span>
              <span v-else class="text-text-muted">匿名</span>
            </td>
            <td class="text-sm whitespace-nowrap align-top">{{ resourceNameOf(r.source) }}</td>
            <td class="font-mono text-xs whitespace-nowrap align-top">{{ actionNameOf(r) }}</td>
            <td class="text-xs align-top">
              <span class="font-mono whitespace-nowrap" :style="{ color: statusColor(r.status) }">{{ r.status }}</span>
              <template v-if="r.in_band_error">
                <div class="text-pale-red-fg whitespace-nowrap">带内失败</div>
                <div v-if="inBandDetail(r)" class="text-text-muted max-w-40 truncate" :title="inBandDetail(r)">{{ inBandDetail(r) }}</div>
              </template>
            </td>
            <td class="text-right font-mono text-xs whitespace-nowrap align-top">{{ r.latency_ms }}ms</td>
            <td class="hidden lg:table-cell font-mono text-xs text-text-muted whitespace-nowrap align-top">{{ r.ip || '—' }}</td>
            <td class="align-top"><div class="max-w-72 min-w-[200px] truncate text-sm" :title="detailOf(r)">{{ detailOf(r) }}</div></td>
          </tr>
          <tr v-if="history.length === 0">
            <td colspan="8" class="text-center text-sm text-text-muted py-6">没有符合条件的调用记录</td>
          </tr>
        </tbody>
      </UiTable>
      <div class="text-xs text-text-muted mb-3">
        <template v-if="historyMode === 'live'">
          实时调用取自内存最近 {{ liveCapacity }} 条（本次进程启动后，重启清零），每 3 秒自动刷新；内存批超过 500 条或进程关闭时自动落库，也可切换「落库明细」查看持久历史。
        </template>
        <template v-else>明细保留期由 MONITOR_RETENTION_DAYS 决定（默认永久）；搜索词与书名属用户阅读内容，仅管理员可见。</template>
      </div>
      <UiPagination :page="historyPage" :total="historyTotal < 0 ? 0 : historyTotal" :page-size="historyPageSize" @change="loadHistory" />
    </template>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue'
import PageHeader from '../../components/PageHeader.vue'
import UiTag from '../../components/UiTag.vue'
import UiSpinner from '../../components/UiSpinner.vue'
import UiEmpty from '../../components/UiEmpty.vue'
import UiPagination from '../../components/UiPagination.vue'
import UiTable from '../../components/UiTable.vue'
import { adminApi, miscApi } from '../../api/index.js'
import { fmtDate, toast, revealObserve } from '../../utils.js'

const RANGES = [
  { key: '1h', label: '近 1 小时' },
  { key: '6h', label: '近 6 小时' },
  { key: '24h', label: '近 24 小时' },
  { key: '7d', label: '近 7 天' },
  { key: '30d', label: '近 30 天' },
  { key: 'all', label: '全部' },
]
const KINDS = [
  { key: 'all', label: '全部' },
  { key: 'source', label: '数据源' },
  { key: 'service', label: '服务' },
]
const TABS = [
  { key: 'interfaces', label: '接口统计' },
  { key: 'calls', label: '调用明细' },
]

const loading = ref(true)
const error = ref('')
const range = ref('24h')
const kindFilter = ref('all')
const activeTab = ref('interfaces')
const itemQuery = ref('')
const items = ref([])
const overview = ref({
  total: 0, success: 0, failed: 0, in_band_failed: 0, success_rate: 0,
  avg_latency_ms: 0, max_latency_ms: 0, lifetime_total: 0,
  by_kind: {
    source: { total: 0, success: 0, failed: 0, success_rate: 0, items: 0 },
    service: { total: 0, success: 0, failed: 0, success_rate: 0, items: 0 },
  },
  memory: { rss: 0, heap_total: 0, heap_used: 0, external: 0, uptime_sec: 0 },
})
const autoRefresh = ref(true)
const resourceOptions = ref([])
const history = ref([])
const historyPage = ref(1)
const historyTotal = ref(0)
const historyPageSize = 20
const historyFilter = ref({ source: '', failed: '', username: '', keyword: '' })
const historyMode = ref('live')
const liveCapacity = ref(500)
const AUTO_REFRESH_MS = 3000
let timer = null

const resourceNameMap = computed(() => new Map(resourceOptions.value.map((o) => [o.code, o.name])))
const actionMetaMap = computed(() => new Map(items.value.map((it) => [`${it.source}/${it.action}`, it])))

const isServiceSource = (source) => String(source || '').startsWith('service:')
const resourceNameOf = (source) => resourceNameMap.value.get(source) || (isServiceSource(source) ? source.slice('service:'.length) : source)
const actionNameOf = (row) => actionMetaMap.value.get(`${row.source}/${row.action}`)?.action_name || row.action

const currentOverview = computed(() => {
  if (kindFilter.value === 'all') return overview.value
  const rows = items.value.filter((it) => it.kind === kindFilter.value)
  let total = 0, success = 0, failed = 0, inBand = 0, latency = 0, max = 0, lifetime = 0
  for (const r of rows) {
    total += r.total
    success += r.success
    failed += r.failed
    inBand += r.in_band_failed || 0
    latency += r.avg_latency_ms * r.total
    max = Math.max(max, r.max_latency_ms)
    lifetime += r.lifetime
  }
  return {
    ...overview.value,
    total,
    success,
    failed,
    in_band_failed: inBand,
    success_rate: total > 0 ? (success / total) * 100 : 0,
    avg_latency_ms: total > 0 ? Math.round(latency / total) : 0,
    max_latency_ms: max,
    lifetime_total: lifetime,
  }
})

const filteredItems = computed(() => {
  const q = itemQuery.value.trim().toLowerCase()
  return items.value.filter((it) => {
    if (kindFilter.value !== 'all' && it.kind !== kindFilter.value) return false
    if (!q) return true
    return [it.source, it.resource_name, it.action, it.action_name, it.path]
      .some((v) => String(v || '').toLowerCase().includes(q))
  })
})

const rateColor = (r) => r >= 95 ? 'rgb(var(--c-pale-green-fg))' : r >= 80 ? 'rgb(var(--c-pale-yellow-fg))' : 'rgb(var(--c-pale-red-fg))'
const statusColor = (s) => s >= 500 ? 'rgb(var(--c-pale-red-fg))' : s >= 400 ? 'rgb(var(--c-pale-yellow-fg))' : 'rgb(var(--c-pale-green-fg))'
const fmtBytes = (n) => {
  let v = Number(n || 0)
  if (v < 1024) return `${Math.round(v)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let i = -1
  do { v /= 1024; i++ } while (v >= 1024 && i < units.length - 1)
  return `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`
}
const fmtUptime = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec || 0)))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}
const inBandDetail = (r) => [r.in_band_reason, r.in_band_code].filter(Boolean).join('·')
const detailOf = (r) => {
  const parts = []
  if (r.keyword) parts.push(`词：${r.keyword}`)
  if (r.book_name) parts.push(`书：${r.book_name}`)
  if (r.chapter_title) parts.push(`章：${r.chapter_title}`)
  return parts.length ? parts.join(' · ') : '—'
}

const load = async (silent) => {
  if (!silent) loading.value = true
  error.value = ''
  try {
    const data = await adminApi.getMonitor({ range: range.value })
    items.value = data.items || []
    const bk = data.by_kind || {}
    overview.value = {
      total: data.total || 0,
      success: data.success || 0,
      failed: data.failed || 0,
      in_band_failed: data.in_band_failed || 0,
      success_rate: data.success_rate || 0,
      avg_latency_ms: data.avg_latency_ms || 0,
      max_latency_ms: data.max_latency_ms || 0,
      lifetime_total: data.lifetime_total || 0,
      by_kind: {
        source: bk.source || { total: 0, success: 0, failed: 0, success_rate: 0, items: 0 },
        service: bk.service || { total: 0, success: 0, failed: 0, success_rate: 0, items: 0 },
      },
      memory: {
        rss: data.memory?.rss || 0,
        heap_total: data.memory?.heap_total || 0,
        heap_used: data.memory?.heap_used || 0,
        external: data.memory?.external || 0,
        uptime_sec: data.memory?.uptime_sec || 0,
      },
    }
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
  }
  nextTick(revealObserve)
}

const loadHistory = async (page = historyPage.value, silent = false) => {
  try {
    const f = historyFilter.value
    const data = await adminApi.getMonitorHistory({
      page,
      pageSize: historyPageSize,
      live: historyMode.value === 'live',
      source: f.source || undefined,
      kind: kindFilter.value === 'all' ? undefined : kindFilter.value,
      failed: f.failed === '' ? undefined : f.failed === '1',
      username: f.username || undefined,
      keyword: f.keyword || undefined,
    })
    history.value = data.list || []
    historyTotal.value = data.total || 0
    historyPage.value = data.page || 1
    if (data.capacity) liveCapacity.value = data.capacity
    nextTick(revealObserve)
  } catch (e) {
    if (silent) return
    historyTotal.value = -1
    toast(e.message, 'error')
  }
}

const refreshNow = async () => {
  await load()
  if (activeTab.value === 'calls') await loadHistory(historyPage.value)
}

const refreshLive = async () => {
  await load(true)
  if (activeTab.value === 'calls') await loadHistory(historyPage.value, true)
}

const startAutoRefresh = () => {
  clearInterval(timer)
  if (autoRefresh.value) timer = setInterval(refreshLive, AUTO_REFRESH_MS)
}

const resetHistoryFilter = () => {
  historyFilter.value = { source: '', failed: '', username: '', keyword: '' }
  loadHistory(1)
}

const setHistoryMode = (mode) => {
  if (historyMode.value === mode) return
  historyMode.value = mode
  loadHistory(1)
}

const switchTab = (key) => {
  activeTab.value = key
  if (key === 'calls') loadHistory(1)
  nextTick(revealObserve)
}

const openReport = () => window.open('/admin/monitor/report.html?days=7', '_blank', 'noopener')

watch(range, () => {
  load()
  if (activeTab.value === 'calls') loadHistory(1)
})
watch(kindFilter, () => {
  if (activeTab.value === 'calls') loadHistory(1)
})
watch(autoRefresh, startAutoRefresh)

const loadResourceOptions = async () => {
  try {
    const data = await adminApi.listResources()
    resourceOptions.value = (data.resources || []).map((r) => ({
      code: r.kind === 'service' ? `service:${r.resource_id}` : r.resource_id,
      name: r.display_name || r.resource_id,
      kind: r.kind,
    }))
  } catch (e) {
    try {
      const list = await miscApi.datasources()
      resourceOptions.value = (list || []).map((d) => ({ code: d.id, name: d.name || d.id, kind: 'source' }))
    } catch (e2) { /* 静默：筛选仍可手输 */ }
  }
}

onMounted(() => { load(); loadResourceOptions(); revealObserve(); startAutoRefresh() })
onUnmounted(() => { clearInterval(timer) })
</script>
