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
        <button @click="load()" class="btn-ghost btn-sm">刷新</button>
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
      <div class="card !p-4">
        <div class="text-xs text-text-muted mb-1">失败请求</div>
        <div class="font-mono text-xl font-medium" :style="currentOverview.failed > 0 ? 'color:rgb(var(--c-pale-red-fg))' : ''">{{ currentOverview.failed.toLocaleString() }}</div>
        <div class="text-xs text-text-muted mt-1">其中带内失败 {{ currentOverview.in_band_failed.toLocaleString() }}</div>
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
      <UiTable wrap-class="reveal overflow-x-auto mb-3">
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
            <td class="font-mono text-xs text-text-muted whitespace-nowrap">{{ fmtDate(r.created_at) }}</td>
            <td class="text-sm">
              <span v-if="r.username" class="font-medium">{{ r.username }}</span>
              <span v-else class="text-text-muted">匿名</span>
            </td>
            <td>
              <div class="flex items-center gap-1.5 flex-wrap">
                <UiTag :tone="isServiceSource(r.source) ? 'yellow' : 'blue'"
                       :label="isServiceSource(r.source) ? '服务' : '数据源'" />
                <span class="text-sm">{{ resourceNameOf(r.source) }}</span>
              </div>
              <div class="text-xs font-mono text-text-muted mt-0.5">{{ r.source }}</div>
            </td>
            <td class="font-mono text-xs">{{ actionNameOf(r) }}</td>
            <td class="font-mono text-xs whitespace-nowrap" :style="{ color: statusColor(r.status) }">
              {{ r.status }}<template v-if="r.in_band_error"> <span class="text-pale-red-fg">·带内失败</span><template v-if="inBandDetail(r)"> <span class="text-text-muted">{{ inBandDetail(r) }}</span></template></template>
            </td>
            <td class="text-right font-mono text-xs">{{ r.latency_ms }}ms</td>
            <td class="hidden lg:table-cell font-mono text-xs text-text-muted">{{ r.ip || '—' }}</td>
            <td><div class="max-w-72 truncate text-sm" :title="detailOf(r)">{{ detailOf(r) }}</div></td>
          </tr>
          <tr v-if="history.length === 0">
            <td colspan="8" class="text-center text-sm text-text-muted py-6">没有符合条件的调用记录</td>
          </tr>
        </tbody>
      </UiTable>
      <div class="text-xs text-text-muted mb-3">明细保留期由 MONITOR_RETENTION_DAYS 决定（默认永久）；搜索词与书名属用户阅读内容，仅管理员可见。</div>
      <UiPagination :page="historyPage" :total="historyTotal < 0 ? 0 : historyTotal" :page-size="historyPageSize" @change="loadHistory" />
    </template>

    <!-- 内容维度 -->
    <template v-else-if="activeTab === 'subjects'">
      <div class="card reveal mb-8">
        <div class="flex flex-wrap items-center gap-2 mb-3">
          <div class="text-sm font-medium flex-1">内容维度榜</div>
          <div class="flex items-center gap-1">
            <button v-for="d in DIMS" :key="d.key" @click="switchDim(d.key)"
                    :class="subjectDim === d.key ? 'btn-primary btn-sm' : 'btn-ghost btn-sm'">
              {{ d.label }}
            </button>
          </div>
          <select v-model="subjectDays" class="input input-sm w-24" @change="loadSubjects">
            <option v-for="d in [1, 3, 7, 30]" :key="d" :value="d">近 {{ d }} 天</option>
          </select>
          <input v-model="subjectSource" list="subject-source-options" placeholder="数据源"
                 class="input input-sm w-36 font-mono" @keydown.enter="loadSubjects" @change="loadSubjects">
        </div>
        <div v-if="subjectSourceUnknown" class="text-xs mb-3" style="color:rgb(var(--c-pale-yellow-fg))">
          源码「{{ subjectSource }}」不在数据源清单里：多半已下线或停用。
        </div>
        <div v-if="coverage.length" class="mb-4">
          <div class="text-xs text-text-muted mb-2">
            内容维度覆盖率（窗口内已落库明细，按 数据源×接口）：哪一格常年不满，先看同行的失败与带内失败。
          </div>
          <div class="overflow-x-auto">
            <UiTable bare>
              <thead>
                <tr><th>数据源 / 接口</th><th>明细</th><th v-for="c in COVERAGE_PCT_COLS" :key="c.k">{{ c.label }}</th></tr>
              </thead>
              <tbody>
                <tr v-for="(r, i) in coverage" :key="i">
                  <td class="font-mono text-xs">{{ r.source }} <span class="text-text-muted">/ {{ r.action }}</span></td>
                  <td class="font-mono text-xs">{{ r.rows }}</td>
                  <td v-for="m in pctCells(r)" :key="m.k" class="font-mono text-xs" :style="m.bad ? 'color:#b1263a' : ''">{{ m.text }}<span v-if="m.bad" class="text-text-muted"> ·低</span></td>
                </tr>
              </tbody>
            </UiTable>
          </div>
          <div class="text-xs text-text-muted mt-1.5">
            只统计 5 条以上的组合；search/explore 返回的是一批书，书名一栏留空是正常状态。失败 = HTTP 层失败 + 带内失败。
          </div>
        </div>
        <div v-else-if="coverageError" class="mb-3 text-xs text-pale-red-fg">
          内容维度覆盖率统计失败（不影响下面的榜单）。
        </div>
        <div v-if="subjectItems.length" class="mb-2 text-xs text-text-muted">
          书名榜按访问人数排序（同数据源内按用户去重），其余维度按请求数排序；成功率与平均耗时按请求数算。
        </div>
        <UiEmpty v-if="subjectItems.length === 0" title="该窗口内没有可统计的内容维度"
                 text="只有真正拿到响应、且源声明了媒介的调用才会入榜。" />
        <UiTable v-else wrap-class="overflow-x-auto">
          <thead>
            <tr>
              <th>{{ subjectColumn }}</th><th>访问人数</th><th>请求数</th>
              <th class="hidden md:table-cell">成功</th><th class="hidden md:table-cell">失败</th>
              <th>成功率</th><th>平均耗时</th><th class="hidden md:table-cell">最大耗时</th>
              <th class="hidden md:table-cell">0 结果</th><th class="hidden md:table-cell">数据源</th>
              <th class="hidden md:table-cell">最近</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(s, i) in subjectItems" :key="i">
              <td>
                <UiTag v-if="subjectDim === 'media'" :tone="mediaTone(s.name)" :label="s.label || mediaLabel(s.name)" />
                <div v-else class="max-w-56 truncate text-sm" :title="s.name">{{ s.name }}</div>
              </td>
              <td class="font-mono text-xs">{{ s.visitors }}</td>
              <td class="font-mono text-xs">{{ s.requests }}</td>
              <td class="hidden md:table-cell font-mono text-xs">{{ s.success }}</td>
              <td class="hidden md:table-cell font-mono text-xs">{{ s.failed }}</td>
              <td class="font-mono text-xs" :style="{ color: rateColor(s.success_rate) }">{{ s.success_rate.toFixed(1) }}%</td>
              <td class="font-mono text-xs">{{ s.avg_latency_ms }}ms</td>
              <td class="hidden md:table-cell font-mono text-xs">{{ s.max_latency_ms }}ms</td>
              <td class="hidden md:table-cell font-mono text-xs" :style="s.empty_results > 0 ? 'color:rgb(var(--c-pale-yellow-fg))' : ''">{{ s.empty_results }}</td>
              <td class="hidden md:table-cell font-mono text-xs text-text-muted">{{ (s.sources || []).join(' ') }}</td>
              <td class="hidden md:table-cell font-mono text-xs text-text-muted whitespace-nowrap">{{ s.last_called_at ? fmtDate(s.last_called_at) : '—' }}</td>
            </tr>
          </tbody>
        </UiTable>
        <div class="text-xs text-text-muted mt-3">
          媒介为「未判定」表示源既没声明、响应也没给类型。命名缓存当前 {{ subjectCache.books }} 本书名 / {{ subjectCache.chapters }} 条章节名。
        </div>
      </div>
    </template>

    <!-- 存储运维 -->
    <template v-else>
      <div class="card reveal mb-6">
        <div class="flex flex-wrap items-center gap-3 mb-3">
          <div class="text-sm font-medium flex-1">表增长（只读）</div>
          <button @click="loadGrowth" class="btn-ghost btn-sm">刷新读数</button>
          <button @click="onReset" class="btn-ghost btn-sm" :style="resetArmed ? 'color:rgb(var(--c-pale-red-fg))' : ''">
            {{ resetArmed ? '确认清零调用明细？' : '清零调用明细' }}
          </button>
        </div>
        <UiCollapse title="库里只进不出的四张表" :summary="growthSummary" storage-key="monitor-growth">
          <div class="text-xs text-text-muted mb-2">
            行数 = 活行；日增 = 近 {{ growth.window_days || 7 }} 天新增 ÷ 窗口天数。{{ growth.scope }}
          </div>
          <div class="overflow-x-auto">
            <UiTable bare>
              <thead>
                <tr>
                  <th>表</th><th class="text-right">行数</th><th class="text-right">窗口内新增</th>
                  <th class="text-right">日增</th><th>保留窗口</th>
                  <th class="hidden sm:table-cell">说明</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="t in growth.tables" :key="t.table">
                  <td class="font-mono break-all">{{ t.table }}</td>
                  <td class="text-right" :style="t.rows < 0 ? 'color:rgb(var(--c-pale-red-fg))' : ''">
                    {{ t.rows < 0 ? '读数不可用' : t.rows.toLocaleString() }}
                  </td>
                  <td class="text-right">{{ t.recent < 0 ? '—' : t.recent.toLocaleString() }}</td>
                  <td class="text-right">{{ t.per_day < 0 ? '—' : t.per_day.toLocaleString() }}</td>
                  <td>
                    {{ t.has_retention ? (t.retention_days > 0 ? `${t.retention_days} 天` : '永久') : '无' }}
                    <span v-if="t.has_retention && t.retention_days === 0" class="hidden sm:inline text-text-muted">（0＝没在清）</span>
                  </td>
                  <td class="hidden sm:table-cell text-xs text-text-muted">{{ t.note }}</td>
                </tr>
              </tbody>
            </UiTable>
          </div>
        </UiCollapse>
      </div>
      <div class="card reveal text-sm text-text-muted">
        清零只删除调用明细（api_call_logs），不影响历史聚合 api_call_stats、计费与额度流水。
      </div>
    </template>

    <datalist id="subject-source-options">
      <option v-for="o in datasourceOptions" :key="o.code" :value="o.code">{{ o.name }}</option>
    </datalist>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue'
import PageHeader from '../../components/PageHeader.vue'
import UiTag from '../../components/UiTag.vue'
import UiSpinner from '../../components/UiSpinner.vue'
import UiEmpty from '../../components/UiEmpty.vue'
import UiPagination from '../../components/UiPagination.vue'
import UiCollapse from '../../components/UiCollapse.vue'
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
  { key: 'subjects', label: '内容维度' },
  { key: 'storage', label: '存储运维' },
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
})
const autoRefresh = ref(false)
const resetArmed = ref(false)
const resourceOptions = ref([])
const history = ref([])
const historyPage = ref(1)
const historyTotal = ref(0)
const historyPageSize = 20
const historyFilter = ref({ source: '', failed: '', username: '', keyword: '' })
const subjectDim = ref('keyword')
const subjectDays = ref(7)
const subjectSource = ref('')
const subjectItems = ref([])
const subjectLoaded = ref(false)
const coverage = ref([])
const coverageError = ref(false)
const subjectCache = ref({ books: 0, chapters: 0 })
const growth = ref({ window_days: 0, tables: [], scope: '' })
const growthLoaded = ref(false)
let timer = null
let resetTimer = null

const MEDIAS = [
  { value: 'novel', label: '小说', tone: 'blue' },
  { value: 'audio', label: '音频', tone: 'yellow' },
  { value: 'comic', label: '漫画', tone: 'green' },
  { value: 'video', label: '视频', tone: 'red' },
]
const DIMS = [
  { key: 'keyword', label: '搜索词', column: '搜索词' },
  { key: 'book', label: '书名（正文）', column: '书名' },
  { key: 'chapter', label: '章节（正文）', column: '章节标题' },
  { key: 'media', label: '媒介', column: '媒介类型' },
]
const mediaLabel = (m) => (MEDIAS.find((x) => x.value === m) || {}).label || '未判定'
const mediaTone = (m) => (MEDIAS.find((x) => x.value === m) || {}).tone || 'gray'
const subjectColumn = computed(() => (DIMS.find((d) => d.key === subjectDim.value) || {}).column || '名称')

const datasourceOptions = computed(() => resourceOptions.value.filter((o) => o.kind === 'source'))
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

const growthSummary = computed(() => {
  const ts = growth.value.tables || []
  if (!ts.length) return '还没读到数'
  const bad = ts.filter((t) => (t.rows ?? -1) < 0).length
  if (bad) return `${bad} 张表读数不可用`
  const top = ts.reduce((a, b) => ((b.per_day || 0) > (a.per_day || 0) ? b : a), ts[0])
  return `${ts.length} 张只增不减的表 · 日增最高 ${top.table} ${top.per_day || 0} 行/天`
})

const rateColor = (r) => r >= 95 ? 'rgb(var(--c-pale-green-fg))' : r >= 80 ? 'rgb(var(--c-pale-yellow-fg))' : 'rgb(var(--c-pale-red-fg))'
const statusColor = (s) => s >= 500 ? 'rgb(var(--c-pale-red-fg))' : s >= 400 ? 'rgb(var(--c-pale-yellow-fg))' : 'rgb(var(--c-pale-green-fg))'
const inBandDetail = (r) => [r.in_band_reason, r.in_band_code].filter(Boolean).join('·')
const detailOf = (r) => {
  const parts = []
  if (r.keyword) parts.push(`词：${r.keyword}`)
  if (r.book_name) parts.push(`书：${r.book_name}`)
  if (r.chapter_title) parts.push(`章：${r.chapter_title}`)
  return parts.length ? parts.join(' · ') : '—'
}

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 100) : 0)
const COVERAGE_PCT_COLS = [
  { k: 'book', label: '书名', text: (r) => pct(r.has_book_name, r.rows), bad: (r) => r.expect_book && pct(r.has_book_name, r.rows) < 90 },
  { k: 'ident', label: '书目标识', text: (r) => pct(r.has_book_ident, r.rows), bad: (r) => r.expect_book && pct(r.has_book_ident, r.rows) < 90 },
  { k: 'chapter', label: '章节名', text: (r) => pct(r.has_chapter_title, r.rows), bad: (r) => r.action === 'chapter' && pct(r.has_chapter_title, r.rows) < 90 },
  { k: 'media', label: '媒介', text: (r) => pct(r.has_media, r.rows), bad: (r) => pct(r.has_media, r.rows) < 90 },
  { k: 'failed', label: '失败', text: (r) => String(r.failed), bad: () => false },
  { k: 'inband', label: '带内失败', text: (r) => String(r.in_band_failed || 0), bad: (r) => (r.in_band_failed || 0) > 0 },
  { k: 'withheld', label: '未捕获', text: (r) => String(r.withheld || 0), bad: () => false },
]
const pctCells = (r) => COVERAGE_PCT_COLS.map((c) => ({
  k: c.k, label: c.label,
  text: `${c.text(r)}${c.k === 'failed' || c.k === 'inband' || c.k === 'withheld' ? '' : '%'}`,
  bad: c.bad(r),
}))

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
    }
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
  }
  nextTick(revealObserve)
}

const loadHistory = async (page) => {
  try {
    const f = historyFilter.value
    const data = await adminApi.getMonitorHistory({
      page,
      pageSize: historyPageSize,
      source: f.source || undefined,
      kind: kindFilter.value === 'all' ? undefined : kindFilter.value,
      failed: f.failed === '' ? undefined : f.failed === '1',
      username: f.username || undefined,
      keyword: f.keyword || undefined,
    })
    history.value = data.list || []
    historyTotal.value = data.total || 0
    historyPage.value = data.page || 1
    nextTick(revealObserve)
  } catch (e) {
    historyTotal.value = -1
    toast(e.message, 'error')
  }
}

const resetHistoryFilter = () => {
  historyFilter.value = { source: '', failed: '', username: '', keyword: '' }
  loadHistory(1)
}

const loadSubjects = async () => {
  try {
    const data = await adminApi.getMonitorSubjects({
      dim: subjectDim.value,
      days: subjectDays.value,
      source: subjectSource.value || undefined,
    })
    subjectItems.value = data.items || []
    coverage.value = data.coverage || []
    coverageError.value = !!data.coverage_error
    subjectCache.value = data.name_cache || { books: 0, chapters: 0 }
    subjectLoaded.value = true
    nextTick(revealObserve)
  } catch (e) { toast(e.message, 'error') }
}

const loadGrowth = async () => {
  try {
    const s = await adminApi.stats()
    growth.value = s.table_growth || { window_days: 0, tables: [], scope: '' }
    growthLoaded.value = true
  } catch (e) { /* 保留旧数据 */ }
}

const switchDim = (key) => { subjectDim.value = key; loadSubjects() }

const switchTab = (key) => {
  activeTab.value = key
  if (key === 'calls') loadHistory(1)
  else if (key === 'subjects' && !subjectLoaded.value) loadSubjects()
  else if (key === 'storage' && !growthLoaded.value) loadGrowth()
  nextTick(revealObserve)
}

const onReset = async () => {
  if (!resetArmed.value) {
    resetArmed.value = true
    clearTimeout(resetTimer)
    resetTimer = setTimeout(() => { resetArmed.value = false }, 3000)
    return
  }
  resetArmed.value = false
  try {
    await adminApi.resetMonitor()
    toast('调用明细已清零', 'success')
    subjectLoaded.value = false
    growthLoaded.value = false
    await load(true)
    if (activeTab.value === 'calls') await loadHistory(1)
  } catch (e) { toast(e.message, 'error') }
}

const openReport = () => window.open('/admin/monitor/report.html', '_blank', 'noopener')

watch(range, () => {
  load()
  if (activeTab.value === 'calls') loadHistory(1)
})
watch(kindFilter, () => {
  if (activeTab.value === 'calls') loadHistory(1)
})
watch(autoRefresh, (v) => {
  clearInterval(timer)
  if (v) timer = setInterval(() => load(true), 10000)
})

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

const subjectSourceUnknown = computed(() =>
  subjectSource.value !== '' && datasourceOptions.value.length > 0 &&
  !datasourceOptions.value.some((o) => o.code === subjectSource.value))

onMounted(() => { load(); loadResourceOptions(); revealObserve() })
onUnmounted(() => { clearInterval(timer); clearTimeout(resetTimer) })
</script>
