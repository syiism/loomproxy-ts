<template>
  <div>
    <PageHeader title="操作管理" subtitle="源动作与服务端点统一在一个操作视图：启停、鉴权模式、单次消耗与限流都由平台策略决定，扩展包不能降低这些策略。" />

    <div class="reveal flex flex-wrap items-center gap-3 mb-5">
      <input v-model="keyword" class="input w-64 font-mono text-sm" placeholder="搜索操作标识 / 路径 / 说明" @keyup.enter="load">
      <select v-model="kindFilter" class="input w-32 text-sm">
        <option value="">全部类型</option>
        <option value="source">源操作</option>
        <option value="service">服务操作</option>
      </select>
      <input v-model="resourceFilter" class="input w-44 font-mono text-xs" placeholder="资源，如 source:qm_novel" @keyup.enter="load">
      <button class="btn-primary btn-sm" @click="load">查询</button>
      <span class="text-xs text-text-muted">共 {{ operations.length }} 条</span>
    </div>

    <UiSpinner v-if="loading" />
    <UiEmpty v-else-if="error" title="加载失败" :text="error" />
    <UiEmpty v-else-if="operations.length === 0" title="暂无操作" text="扩展包装载后，其声明的动作/端点会自动出现在这里。" />

    <UiTable v-else table-class="min-w-[1080px]">
        <thead>
          <tr>
            <th>操作</th><th>资源</th><th>入口</th><th>鉴权</th>
            <th>单次消耗</th><th>限流（次/秒）</th><th>状态</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="op in operations" :key="op.id">
            <td>
              <div class="font-mono text-xs">{{ op.id }}</div>
              <div class="text-xs text-text-muted">{{ op.display }}</div>
            </td>
            <td>
              <div class="font-mono text-xs">{{ op.resource }}</div>
              <UiTag :tone="op.kind === 'service' ? 'blue' : 'gray'" :label="op.kind === 'service' ? '服务' : '源'" />
            </td>
            <td class="font-mono text-xs">{{ op.method }} {{ op.path }}</td>
            <td class="font-mono text-xs">{{ op.auth_mode }}</td>
            <td class="font-mono text-xs">{{ op.cost }}</td>
            <td class="font-mono text-xs">{{ formatRate(op.rate) }}</td>
            <td>
              <UiTag :tone="op.enabled ? 'green' : 'gray'" :label="op.enabled ? '启用' : '禁用'" />
              <div v-if="op.extension_state && op.extension_state !== 'active'" class="text-xs text-text-muted mt-1">{{ op.extension_state }}</div>
            </td>
            <td class="whitespace-nowrap">
              <div class="flex items-center gap-2 text-xs">
                <button @click="openEdit(op)" class="text-text-muted hover:text-text transition-colors">编辑</button>
                <span class="text-border select-none">|</span>
                <button @click="openDetail(op)" class="text-text-muted hover:text-text transition-colors">生效策略</button>
              </div>
            </td>
          </tr>
        </tbody>
    </UiTable>

    <UiModal v-model:open="editOpen" title="编辑操作策略" @confirm="saveEdit" :confirm-loading="saving" confirm-text="保存">
      <div v-if="editingOp" :key="editingOp.id" class="space-y-4">
        <div class="font-mono text-xs text-text-muted">{{ editingOp.id }}</div>
        <div class="flex items-center gap-2">
          <input v-model="editForm.enabled" type="checkbox" class="checkbox" id="opEnabled" />
          <label for="opEnabled" class="text-sm">启用该操作</label>
        </div>
        <div>
          <label class="label">鉴权模式</label>
          <select v-model="editForm.auth_mode" class="input">
            <option value="">跟随平台默认（{{ editingOp.auth_mode }}）</option>
            <option value="none">none · 不要求凭证</option>
            <option value="credential">credential · 需任意凭证</option>
            <option value="session">session · 需登录会话</option>
            <option value="admin">admin · 仅管理员</option>
          </select>
        </div>
        <div class="grid grid-cols-2 gap-4">
          <div>
            <label class="label">单次消耗</label>
            <input v-model.number="editForm.cost" type="number" min="0" class="input font-mono" />
          </div>
          <div>
            <label class="label">限流次数（0=不限）</label>
            <input v-model.number="editForm.limit_count" type="number" min="0" class="input font-mono" />
          </div>
          <div>
            <label class="label">限流窗口（秒）</label>
            <input v-model.number="editForm.window_sec" type="number" min="1" class="input font-mono" />
          </div>
        </div>
      </div>
    </UiModal>

    <UiModal v-model:open="detailOpen" title="生效策略与诊断" wide>
      <div v-if="detailLoading"><UiSpinner /></div>
      <pre v-else class="p-4 bg-surface-alt border border-border rounded-lg font-mono text-xs overflow-x-auto whitespace-pre-wrap">{{ detailText }}</pre>
    </UiModal>
  </div>
</template>

<script setup>
import { ref, onMounted, nextTick } from 'vue'
import { useRoute } from 'vue-router'
import PageHeader from '../../components/PageHeader.vue'
import UiTag from '../../components/UiTag.vue'
import UiModal from '../../components/UiModal.vue'
import UiSpinner from '../../components/UiSpinner.vue'
import UiEmpty from '../../components/UiEmpty.vue'
import UiTable from '../../components/UiTable.vue'
import { adminApi } from '../../api/index.js'
import { toast, revealObserve } from '../../utils.js'

const route = useRoute()
const loading = ref(true)
const error = ref('')
const operations = ref([])
const keyword = ref('')
const kindFilter = ref('')
const resourceFilter = ref(typeof route.query.resource === 'string' ? route.query.resource : '')

const editOpen = ref(false)
const editingOp = ref(null)
const editForm = ref({ enabled: true, auth_mode: '', cost: 0, limit_count: 0, window_sec: 60 })
const saving = ref(false)

const detailOpen = ref(false)
const detailLoading = ref(false)
const detailText = ref('')

const formatRate = (r) => {
  if (!r || r.mode === 'none') return '不限'
  if (r.mode === 'window') {
    if (!r.count || r.count <= 0) return '不限'
    return `${r.count}/${Math.max(1, Math.round((r.window_ms || 60000) / 1000))}`
  }
  if (r.mode === 'interval') return `1/${Math.max(1, Math.round((r.interval_ms || 0) / 1000))}`
  return '不限'
}

const load = async () => {
  loading.value = operations.value.length === 0
  error.value = ''
  try {
    const data = await adminApi.listOperations({
      kind: kindFilter.value,
      resource: resourceFilter.value.trim(),
      q: keyword.value.trim(),
    })
    operations.value = data.operations || []
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
    nextTick(revealObserve)
  }
}

const openEdit = (op) => {
  editingOp.value = op
  editForm.value = {
    enabled: !!op.enabled,
    auth_mode: '',
    cost: Number(op.cost) || 0,
    limit_count: op.rate && op.rate.mode === 'window' ? op.rate.count : 0,
    window_sec: op.rate && op.rate.mode === 'window' ? Math.max(1, Math.round(op.rate.window_ms / 1000)) : 60,
  }
  editOpen.value = true
}

const saveEdit = async () => {
  if (!editingOp.value) return
  const opId = editingOp.value.id
  saving.value = true
  try {
    const payload = {
      enabled: editForm.value.enabled,
      cost: Number(editForm.value.cost) || 0,
      rate: { count: Number(editForm.value.limit_count) || 0, window_sec: Number(editForm.value.window_sec) || 60 },
    }
    if (editForm.value.auth_mode) payload.auth_mode = editForm.value.auth_mode
    await adminApi.updateOperation(opId, payload)
    toast('操作策略已保存', 'success')
    editOpen.value = false
    await load()
  } catch (e) {
    toast(e.message, 'error')
  } finally {
    saving.value = false
  }
}

const openDetail = async (op) => {
  detailOpen.value = true
  detailLoading.value = true
  detailText.value = ''
  try {
    const [policy, diag] = await Promise.all([
      adminApi.getEffectivePolicy(op.id),
      adminApi.getOperationDiagnostics(op.id).catch(() => null),
    ])
    detailText.value = JSON.stringify({ effective_policy: policy, diagnostics: diag }, null, 2)
  } catch (e) {
    detailText.value = e.message
  } finally {
    detailLoading.value = false
  }
}

onMounted(load)
</script>
