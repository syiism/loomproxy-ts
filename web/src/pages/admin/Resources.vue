<template>
  <div>
    <PageHeader title="资源管理" subtitle="源资源（source:<code>）与服务资源（service:<id>）统一管理：启停、显示名、地址/配置项、分组、定时与诊断。套餐授权仍只在「套餐」页编辑。" />

    <div class="reveal flex flex-wrap items-center gap-3 mb-6">
      <div class="flex items-center gap-1 bg-surface border border-border rounded-lg p-0.5">
        <button
          v-for="t in tabs"
          :key="t.key"
          @click="switchTab(t.key)"
          :class="tab === t.key ? 'bg-surface-alt border border-border shadow-sm' : 'text-text-muted hover:text-text'"
          class="btn-ghost btn-sm px-3 rounded"
        >{{ t.label }}</button>
      </div>
      <button class="btn-ghost btn-sm" @click="load">刷新</button>
      <template v-if="tab === 'source'">
        <button class="btn-primary btn-sm" @click="openCreateSource">新增数据源</button>
        <button class="btn-ghost btn-sm" @click="openCreateGroup">新增分组</button>
        <button class="btn-ghost btn-sm" @click="openCreateSchedule">新增定时</button>
      </template>
      <span v-if="notice" class="text-xs text-text-muted">{{ notice }}</span>
    </div>

    <UiSpinner v-if="loading" />
    <UiEmpty v-else-if="error" title="加载失败" :text="error" />
    <UiEmpty v-else-if="resources.length === 0" :title="tab === 'service' ? '暂无服务资源' : '暂无源资源'"
      :text="tab === 'service' ? '在「扩展包」上传 kind=service 的 zip 包后，服务资源会自动出现在这里。' : '先在扩展包中装载源插件，或点击「新增数据源」登记配置位。'" />

    <template v-else>
      <div class="table-wrap reveal">
        <table class="table-base min-w-[960px]">
          <thead>
            <tr>
              <th>{{ tab === 'service' ? '服务' : '数据源' }}</th><th>标识</th><th>状态</th>
              <th v-if="tab === 'source'">分组</th>
              <th v-if="tab === 'source'">榜单</th>
              <th v-if="tab === 'source'">地址</th>
              <th v-if="tab === 'service'">配置项</th>
              <th>操作数</th><th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in resources" :key="r.id">
              <td>
                <div class="font-serif text-base font-medium tracking-tight">{{ r.display_name || r.display }}</div>
                <div v-if="r.description" class="text-xs text-text-muted mt-0.5">{{ r.description }}</div>
                <UiTag v-if="tab === 'source' && scheduleTagFor(r)" tone="blue" class="mt-1" :label="'定时 ' + scheduleTagFor(r)" />
              </td>
              <td class="font-mono text-xs">{{ r.resource }}</td>
              <td>
                <UiTag
                  :tone="statusTone(r)"
                  :label="statusLabel(r)"
                />
              </td>
              <td v-if="tab === 'source'">
                <select class="input input-sm w-32 text-xs" :value="groupOf(r)" @change="changeGroup(r, $event.target.value)">
                  <option value="">未分组</option>
                  <option v-for="g in groups" :key="g.id" :value="g.id">{{ g.name }}</option>
                </select>
              </td>
              <td v-if="tab === 'source'">
                <button class="text-xs transition-colors"
                  :class="rankOf(r) ? 'text-pale-green-fg hover:opacity-70' : 'text-text-muted hover:text-text'"
                  @click="toggleRank(r)">{{ rankOf(r) ? '榜单可见' : '榜单隐藏' }}</button>
              </td>
              <td v-if="tab === 'source'">
                <input class="input w-[14rem] max-w-full font-mono text-xs" :value="addressOf(r)" @input="setAddress(r, $event.target.value)" @change="saveAddresses" placeholder="留空用源内置">
              </td>
              <td v-if="tab === 'service'">
                <div v-if="(r.config || []).length" class="flex flex-wrap gap-1">
                  <span v-for="c in r.config" :key="c.key" class="px-1.5 py-0.5 bg-surface-alt border border-border rounded font-mono text-[11px]">{{ c.key }}:{{ c.type }}</span>
                </div>
                <span v-else class="text-xs text-text-muted">—</span>
              </td>
              <td class="font-mono text-xs">{{ (r.operations || []).length }}</td>
              <td class="whitespace-nowrap">
                <div class="flex items-center gap-1.5 text-xs">
                  <button @click="toggle(r)" class="text-text-muted hover:text-text transition-colors">{{ r.enabled ? '禁用' : '启用' }}</button>
                  <span class="text-border select-none">|</span>
                  <button @click="openEdit(r)" class="text-text-muted hover:text-text transition-colors">编辑</button>
                  <span class="text-border select-none">|</span>
                  <button @click="openDiag(r)" class="text-text-muted hover:text-text transition-colors">诊断</button>
                  <template v-if="tab === 'source'">
                    <span class="text-border select-none">|</span>
                    <button @click="removeSource(r)" class="text-pale-red-fg hover:opacity-70 transition-opacity">删除</button>
                  </template>
                  <span class="text-border select-none">|</span>
                  <router-link :to="{ path: '/admin/interfaces', query: { resource: r.resource } }" class="text-text-muted hover:text-text transition-colors">查看操作</router-link>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 源资源的分组与定时：与资源列表同一页统一管理 -->
      <template v-if="tab === 'source'">
        <section class="mt-10">
          <div class="flex items-end justify-between mb-3 pb-3 border-b border-border">
            <h2 class="font-serif text-xl md:text-2xl font-medium tracking-tight">分组管理</h2>
            <button class="btn-primary btn-sm" @click="openCreateGroup">新增分组</button>
          </div>
          <p class="text-xs text-text-muted mb-4">分组是归类标签，不参与额度、计费、限速；可在上方资源表直接切换源所属分组。</p>
          <UiEmpty v-if="groups.length === 0" title="暂无分组" text="删除分组不会删除数据源，成员回落到未分组。" />
          <div v-else class="table-wrap">
            <table class="table-base">
              <thead><tr><th>分组</th><th>说明</th><th>成员</th><th>状态</th><th>操作</th></tr></thead>
              <tbody>
                <tr v-for="g in groups" :key="g.id">
                  <td class="font-serif text-base font-medium tracking-tight">{{ g.name }}</td>
                  <td class="text-text-muted max-w-[260px] truncate" :title="g.description">{{ g.description || '—' }}</td>
                  <td class="font-mono text-xs">{{ g.member_count ?? 0 }}</td>
                  <td><UiTag :tone="g.status === 1 ? 'green' : 'gray'" :label="g.status === 1 ? '启用' : '停用'" /></td>
                  <td class="whitespace-nowrap">
                    <div class="flex items-center gap-1.5 text-xs">
                      <button @click="editGroup(g)" class="text-text-muted hover:text-text transition-colors">编辑</button>
                      <span class="text-border select-none">|</span>
                      <button @click="removeGroup(g)" class="text-pale-red-fg hover:opacity-70 transition-opacity">删除</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section class="mt-10">
          <div class="flex items-end justify-between mb-3 pb-3 border-b border-border">
            <h2 class="font-serif text-xl md:text-2xl font-medium tracking-tight">定时启用</h2>
            <button class="btn-primary btn-sm" @click="openCreateSchedule">新增定时</button>
          </div>
          <p class="text-xs text-text-muted mb-4">到点把数据源置为启用，出时段后还原成进时段前的状态；判定每 30 秒一轮。</p>
          <UiEmpty v-if="schedules.length === 0" title="暂无定时规则" text="新增一条：选数据源，再选「每天时段」或「一次性」。" />
          <div v-else class="table-wrap">
            <table class="table-base">
              <thead><tr><th>数据源</th><th>时段</th><th>状态</th><th>操作</th></tr></thead>
              <tbody>
                <tr v-for="s in schedules" :key="s.id">
                  <td>
                    <div class="font-serif text-base font-medium tracking-tight">{{ s.source_display || s.source_name }}</div>
                    <div class="font-mono text-xs text-text-muted mt-0.5">{{ s.source_name }}</div>
                  </td>
                  <td class="font-mono text-xs">{{ s.window_text }}</td>
                  <td><UiTag :tone="scheduleTone(s)" :label="scheduleStateLabel(s)" /></td>
                  <td class="whitespace-nowrap">
                    <div class="flex items-center gap-1.5 text-xs">
                      <button @click="toggleSchedule(s)" class="text-text-muted hover:text-text transition-colors">{{ s.status === 1 ? '停用' : '启用' }}</button>
                      <span class="text-border select-none">|</span>
                      <button @click="removeSchedule(s)" class="text-pale-red-fg hover:opacity-70 transition-opacity">删除</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </template>
    </template>

    <UiModal v-model:open="editOpen" title="编辑资源" @confirm="saveEdit" :confirm-loading="saving" confirm-text="保存">
      <div v-if="editing" class="space-y-4">
        <div class="font-mono text-xs text-text-muted">{{ editing.resource }}</div>
        <div v-if="editing.kind === 'source'">
          <label class="label">显示名称</label>
          <input v-model="editForm.display_name" class="input" />
          <label class="label mt-3">分类</label>
          <input v-model="editForm.category" class="input" />
          <label class="label mt-3">描述</label>
          <textarea v-model="editForm.description" class="input" rows="2"></textarea>
          <label class="label mt-3">排序</label>
          <input v-model.number="editForm.sort_order" type="number" class="input w-28 font-mono" min="0" />
        </div>
        <div v-else class="space-y-3">
          <div v-for="c in editing.config || []" :key="c.key">
            <label class="label font-mono">{{ c.key }} <span class="text-text-muted">({{ c.type }})</span></label>
            <input v-model="editForm.config[c.key]" class="input font-mono" :placeholder="c.description || '留空保持默认'" />
          </div>
          <div v-if="(editing.config || []).length === 0" class="text-xs text-text-muted">该服务没有声明可配置项。</div>
        </div>
        <div class="flex items-center gap-2">
          <input v-model="editForm.enabled" type="checkbox" class="checkbox" id="resEnabled" />
          <label for="resEnabled" class="text-sm">启用资源</label>
        </div>
      </div>
    </UiModal>

    <UiModal v-model:open="diagOpen" title="资源诊断" wide>
      <div v-if="diagLoading"><UiSpinner /></div>
      <pre v-else class="p-4 bg-surface-alt border border-border rounded-lg font-mono text-xs overflow-x-auto whitespace-pre-wrap">{{ diagText }}</pre>
    </UiModal>

    <UiModal v-model:open="createSourceOpen" title="新增数据源" @confirm="createSource" :confirm-loading="creatingSource" confirm-text="创建">
      <div class="space-y-3">
        <div><label class="label">标识名 *</label><input v-model="createSourceForm.name" class="input font-mono" placeholder="如: my_novel" maxlength="64"></div>
        <div><label class="label">显示名称 *</label><input v-model="createSourceForm.display_name" class="input" maxlength="128"></div>
        <div><label class="label">分类 *</label><input v-model="createSourceForm.category" class="input" placeholder="如: novel" maxlength="32"></div>
        <div><label class="label">描述</label><textarea v-model="createSourceForm.description" class="input" rows="2"></textarea></div>
        <div><label class="label">排序</label><input v-model.number="createSourceForm.sort_order" type="number" class="input w-28 font-mono" min="0"></div>
        <div class="flex items-center gap-2"><input v-model="createSourceForm.status" type="checkbox" class="checkbox" id="newSrcEnabled"><label for="newSrcEnabled" class="text-sm">启用</label></div>
      </div>
    </UiModal>

    <UiModal v-model:open="groupOpen" :title="groupEditingId ? '编辑分组' : '新增分组'" @confirm="saveGroup" :confirm-loading="savingGroup" confirm-text="保存">
      <div class="space-y-3">
        <div><label class="label">组名 *</label><input v-model="groupForm.name" class="input" maxlength="64"></div>
        <div><label class="label">描述</label><textarea v-model="groupForm.description" class="input" rows="2"></textarea></div>
        <div><label class="label">排序</label><input v-model.number="groupForm.sort_order" type="number" class="input w-28 font-mono" min="0"></div>
        <div class="flex items-center gap-2"><input v-model="groupForm.status" type="checkbox" class="checkbox" id="grpEnabled"><label for="grpEnabled" class="text-sm">启用</label></div>
      </div>
    </UiModal>

    <UiModal v-model:open="schedOpen" title="新增定时启用" @confirm="saveSchedule" :confirm-loading="savingSched" confirm-text="创建">
      <div class="space-y-3">
        <div>
          <label class="label">模式 *</label>
          <select v-model="schedForm.mode" class="input">
            <option value="daily">每天时段</option>
            <option value="once">一次性</option>
          </select>
        </div>
        <div v-if="schedForm.mode === 'daily'" class="grid grid-cols-2 gap-4">
          <div><label class="label">起始钟点 *</label><input v-model="schedForm.start_clock" class="input font-mono" placeholder="09:00" maxlength="5"></div>
          <div><label class="label">结束钟点 *</label><input v-model="schedForm.end_clock" class="input font-mono" placeholder="18:00" maxlength="5"></div>
        </div>
        <div v-else class="grid grid-cols-2 gap-4">
          <div><label class="label">起始时刻 *</label><input v-model="schedForm.start_at" type="datetime-local" class="input font-mono"></div>
          <div><label class="label">时长（分钟）*</label><input v-model.number="schedForm.duration_min" type="number" class="input font-mono" min="1"></div>
        </div>
        <div>
          <label class="label">数据源 *</label>
          <div class="max-h-52 overflow-y-auto border border-border rounded-lg p-3 space-y-1.5">
            <label v-for="s in legacySources" :key="s.id" class="flex items-center gap-2 text-sm cursor-pointer">
              <input type="checkbox" :value="s.id" v-model="schedForm.source_ids" class="checkbox">
              <span>{{ s.display_name }}</span>
              <span class="font-mono text-xs text-text-muted">{{ s.name }}</span>
            </label>
          </div>
        </div>
      </div>
    </UiModal>
  </div>
</template>

<script setup>
import { ref, onMounted, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import PageHeader from '../../components/PageHeader.vue'
import UiTag from '../../components/UiTag.vue'
import UiModal from '../../components/UiModal.vue'
import UiSpinner from '../../components/UiSpinner.vue'
import UiEmpty from '../../components/UiEmpty.vue'
import { adminApi } from '../../api/index.js'
import { toast, revealObserve } from '../../utils.js'

const route = useRoute()
const router = useRouter()
const tabs = [
  { key: 'source', label: '数据源资源' },
  { key: 'service', label: '服务资源' },
]
const tab = ref(route.query.tab === 'service' ? 'service' : 'source')
const resources = ref([])
const loading = ref(true)
const error = ref('')
const notice = ref('')
const sourceConfigs = ref([])
const legacySources = ref([])
const groups = ref([])
const schedules = ref([])

const editOpen = ref(false)
const editing = ref(null)
const editForm = ref({ display_name: '', category: '', description: '', sort_order: 0, config: {}, enabled: true })
const saving = ref(false)

const diagOpen = ref(false)
const diagLoading = ref(false)
const diagText = ref('')

const createSourceOpen = ref(false)
const creatingSource = ref(false)
const createSourceForm = ref({ name: '', display_name: '', category: '', description: '', sort_order: 0, status: true })

const groupOpen = ref(false)
const groupEditingId = ref(null)
const savingGroup = ref(false)
const groupForm = ref({ name: '', description: '', sort_order: 0, status: true })

const schedOpen = ref(false)
const savingSched = ref(false)
const schedForm = ref({ mode: 'daily', start_clock: '09:00', end_clock: '18:00', start_at: '', duration_min: 120, source_ids: [] })

const legacyOf = (r) => legacySources.value.find((s) => s.name === r.resource_id)
const addressOf = (r) => sourceConfigs.value.find((c) => c.source_name === r.resource_id)?.base_url || ''
const setAddress = (r, v) => {
  const hit = sourceConfigs.value.find((c) => c.source_name === r.resource_id)
  if (hit) hit.base_url = v
  else sourceConfigs.value.push({ source_name: r.resource_id, source_display: r.display, base_url: v })
}
const groupOf = (r) => {
  const gid = Number(legacyOf(r)?.group_id || 0)
  return gid > 0 ? String(gid) : ''
}
const rankOf = (r) => !!legacyOf(r)?.rank_public
const scheduleTagFor = (r) => {
  const legacy = legacyOf(r)
  if (!legacy) return ''
  const hit = schedules.value.find((s) => Number(s.data_source_id) === Number(legacy.id) && s.status === 1)
  return hit ? hit.window_text : ''
}
const scheduleStateLabel = (s) => {
  if (s.applied === 1) return '生效中'
  if (s.status === 0) return s.mode === 'once' ? '已结束' : '已停用'
  return s.in_window ? '窗口内' : '待生效'
}

// 服务资源只显示一个综合状态：扩展生命周期优先于开关位，避免同时出现「启用 + active」
const statusLabel = (r) => {
  if (r.kind === 'service') {
    if (r.state === 'disabled') return '已禁用'
    if (r.state === 'failed') return '加载失败'
    if (r.state === 'unready') return '未就绪'
    if (r.state === 'active') return r.enabled ? '生效中' : '已禁用'
    return r.enabled ? '生效中' : '已禁用'
  }
  return r.enabled ? '启用' : '禁用'
}
const statusTone = (r) => {
  if (r.kind === 'service') {
    if (r.state === 'failed') return 'red'
    if (r.state === 'unready') return 'blue'
    if (r.state === 'active' && r.enabled) return 'green'
    return 'gray'
  }
  return r.enabled ? 'green' : 'gray'
}
const scheduleTone = (s) => (s.applied === 1 ? 'green' : (s.status === 1 && s.in_window ? 'blue' : 'gray'))

const load = async () => {
  loading.value = resources.value.length === 0
  error.value = ''
  try {
    const data = await adminApi.listResources(tab.value)
    resources.value = data.resources || data.items || []
    if (tab.value === 'source') {
      const [cfgs, legacy, groupRes, scheds] = await Promise.all([
        adminApi.listSourceConfigs().catch(() => []),
        adminApi.listDataSources().catch(() => []),
        adminApi.listSourceGroups().catch(() => ({ groups: [] })),
        adminApi.listSourceSchedules().catch(() => []),
      ])
      sourceConfigs.value = cfgs || []
      legacySources.value = legacy || []
      groups.value = groupRes?.groups || []
      schedules.value = scheds || []
    }
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
    nextTick(revealObserve)
  }
}

const switchTab = (key) => {
  tab.value = key
  resources.value = []
  router.replace({ path: '/admin/resources', query: key === 'service' ? { tab: 'service' } : {} })
  load()
}

const toggle = async (r) => {
  try {
    await adminApi.resourceAction(r.kind, r.resource_id, r.enabled ? 'disable' : 'enable')
    notice.value = `${r.resource} 已${r.enabled ? '禁用' : '启用'}`
    await load()
  } catch (e) {
    toast(e.message, 'error')
  }
}

const changeGroup = async (r, value) => {
  try {
    const payload = value ? { group_id: Number(value) } : { clear_group: true }
    await adminApi.updateResource('source', r.resource_id, payload)
    await load()
  } catch (e) {
    toast(e.message, 'error')
  }
}

const toggleRank = async (r) => {
  try {
    await adminApi.updateResource('source', r.resource_id, { rank_public: !rankOf(r) })
    await load()
  } catch (e) {
    toast(e.message, 'error')
  }
}

const removeSource = async (r) => {
  const legacy = legacyOf(r)
  if (!legacy) return
  if (!window.confirm(`确认删除数据源 ${r.display_name || r.resource_id}？历史日志会保留。`)) return
  try {
    await adminApi.deleteDataSource(legacy.id)
    toast('已删除', 'success')
    await load()
  } catch (e) {
    toast(e.message, 'error')
  }
}

const openCreateSource = () => {
  createSourceForm.value = { name: '', display_name: '', category: '', description: '', sort_order: 0, status: true }
  createSourceOpen.value = true
}
const createSource = async () => {
  if (!createSourceForm.value.name || !createSourceForm.value.display_name) {
    toast('请填写标识名和显示名称', 'error')
    return
  }
  creatingSource.value = true
  try {
    await adminApi.createDataSource({ ...createSourceForm.value, status: createSourceForm.value.status ? 1 : 0 })
    toast('已创建数据源配置位', 'success')
    createSourceOpen.value = false
    await load()
  } catch (e) {
    toast(e.message, 'error')
  } finally {
    creatingSource.value = false
  }
}

const saveAddresses = async () => {
  // 编辑弹窗/行内地址统一保存：批量提交当前地址映射
  try {
    await adminApi.updateSourceConfigs(sourceConfigs.value.filter((c) => c.source_name))
    toast('地址已保存', 'success')
  } catch (e) {
    toast(e.message, 'error')
  }
}

const openEdit = (r) => {
  editing.value = r
  editForm.value = {
    display_name: r.display_name || r.display || '',
    category: r.category || '',
    description: r.description || '',
    sort_order: Number(r.sort_order) || 0,
    config: {},
    enabled: !!r.enabled,
  }
  editOpen.value = true
}

const saveEdit = async () => {
  if (!editing.value) return
  saving.value = true
  try {
    const r = editing.value
    if (r.kind === 'source') {
      const patch = {
        display_name: editForm.value.display_name,
        category: editForm.value.category,
        description: editForm.value.description,
        sort_order: Number(editForm.value.sort_order) || 0,
        enabled: editForm.value.enabled,
      }
      const addr = addressOf(r)
      if (sourceConfigs.value.some((c) => c.source_name === r.resource_id)) patch.base_url = addr
      await adminApi.updateResource('source', r.resource_id, patch)
    } else {
      const cfg = {}
      for (const [k, v] of Object.entries(editForm.value.config || {})) {
        if (v !== '' && v !== undefined && v !== null) cfg[k] = v
      }
      await adminApi.updateResource('service', r.resource_id, {
        enabled: editForm.value.enabled,
        config: cfg,
      })
    }
    toast('资源已保存', 'success')
    editOpen.value = false
    await load()
  } catch (e) {
    toast(e.message, 'error')
  } finally {
    saving.value = false
  }
}

const openDiag = async (r) => {
  diagOpen.value = true
  diagLoading.value = true
  diagText.value = ''
  try {
    const d = await adminApi.getResourceDiagnostics(r.kind, r.resource_id)
    diagText.value = JSON.stringify(d, null, 2)
  } catch (e) {
    diagText.value = e.message
  } finally {
    diagLoading.value = false
  }
}

const openCreateGroup = () => {
  groupEditingId.value = null
  groupForm.value = { name: '', description: '', sort_order: 0, status: true }
  groupOpen.value = true
}
const editGroup = (g) => {
  groupEditingId.value = g.id
  groupForm.value = { name: g.name, description: g.description || '', sort_order: Number(g.sort_order) || 0, status: g.status === 1 }
  groupOpen.value = true
}
const saveGroup = async () => {
  if (!(groupForm.value.name || '').trim()) { toast('组名不能为空', 'error'); return }
  savingGroup.value = true
  try {
    const payload = {
      name: groupForm.value.name.trim(),
      description: groupForm.value.description || '',
      sort_order: Number(groupForm.value.sort_order) || 0,
      status: groupForm.value.status ? 1 : 0,
    }
    if (groupEditingId.value) await adminApi.updateSourceGroup(groupEditingId.value, payload)
    else await adminApi.createSourceGroup(payload)
    toast('分组已保存', 'success')
    groupOpen.value = false
    await load()
  } catch (e) {
    toast(e.message, 'error')
  } finally {
    savingGroup.value = false
  }
}
const removeGroup = async (g) => {
  if (!window.confirm(`确认删除分组「${g.name}」？成员会回落到未分组。`)) return
  try {
    await adminApi.deleteSourceGroup(g.id)
    toast('分组已删除', 'success')
    await load()
  } catch (e) {
    toast(e.message, 'error')
  }
}

const openCreateSchedule = () => {
  schedForm.value = { mode: 'daily', start_clock: '09:00', end_clock: '18:00', start_at: '', duration_min: 120, source_ids: [] }
  schedOpen.value = true
}
const saveSchedule = async () => {
  if (!schedForm.value.source_ids.length) { toast('请至少选择一个数据源', 'error'); return }
  const payload = { source_ids: schedForm.value.source_ids, mode: schedForm.value.mode }
  if (schedForm.value.mode === 'daily') {
    payload.start_clock = schedForm.value.start_clock
    payload.end_clock = schedForm.value.end_clock
  } else {
    if (!schedForm.value.start_at) { toast('请填写起始时刻', 'error'); return }
    payload.start_at = new Date(schedForm.value.start_at).toISOString()
    payload.duration_min = Number(schedForm.value.duration_min) || 0
  }
  savingSched.value = true
  try {
    const res = await adminApi.createSourceSchedules(payload)
    toast(`已创建 ${res.created} 条定时规则`, 'success')
    schedOpen.value = false
    await load()
  } catch (e) {
    toast(e.message, 'error')
  } finally {
    savingSched.value = false
  }
}
const toggleSchedule = async (s) => {
  try {
    await adminApi.updateSourceSchedule(s.id, { status: s.status === 1 ? 0 : 1 })
    await load()
  } catch (e) {
    toast(e.message, 'error')
  }
}
const removeSchedule = async (s) => {
  if (!window.confirm('确认删除这条定时规则？')) return
  try {
    await adminApi.deleteSourceSchedule(s.id)
    await load()
  } catch (e) {
    toast(e.message, 'error')
  }
}

onMounted(load)
</script>
