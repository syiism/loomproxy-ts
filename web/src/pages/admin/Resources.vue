<template>
  <div>
    <PageHeader title="资源管理" subtitle="源资源（source:<code>）与服务资源（service:<id>）统一管理：启停、显示名、地址/配置项与诊断。套餐授权仍只在「套餐」页编辑。" />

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
      <router-link to="/admin/datasources" class="text-xs text-text-muted hover:text-text transition-colors">完整数据源设置（分组 / 定时）</router-link>
      <span v-if="notice" class="text-xs text-text-muted">{{ notice }}</span>
    </div>

    <UiSpinner v-if="loading" />
    <UiEmpty v-else-if="error" title="加载失败" :text="error" />
    <UiEmpty v-else-if="resources.length === 0" :title="tab === 'service' ? '暂无服务资源' : '暂无源资源'"
      :text="tab === 'service' ? '在「扩展包」上传 kind=service 的 zip 包后，服务资源会自动出现在这里。' : '先在扩展包中装载源插件，数据源会在这里统一展示。'" />

    <div v-else class="table-wrap reveal">
      <table class="table-base min-w-[860px]">
        <thead>
          <tr>
            <th>{{ tab === 'service' ? '服务' : '数据源' }}</th><th>标识</th><th>状态</th>
            <th v-if="tab === 'source'">地址</th>
            <th v-if="tab === 'service'">配置项 / 诊断</th>
            <th>操作</th><th>操作数</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in resources" :key="r.id">
            <td>
              <div class="font-serif text-base font-medium tracking-tight">{{ r.display_name || r.display }}</div>
              <div v-if="r.description" class="text-xs text-text-muted mt-0.5">{{ r.description }}</div>
            </td>
            <td class="font-mono text-xs">{{ r.resource }}</td>
            <td>
              <UiTag :tone="r.enabled ? 'green' : 'gray'" :label="r.enabled ? '启用' : '禁用'" />
              <UiTag v-if="r.kind === 'service' && r.state" class="ml-1" :tone="r.state === 'active' ? 'green' : 'gray'" :label="r.state" />
            </td>
            <td v-if="tab === 'source'">
              <input class="input w-[16rem] max-w-full font-mono text-xs" :value="addressOf(r)" @input="setAddress(r, $event.target.value)" placeholder="留空用源内置">
            </td>
            <td v-if="tab === 'service'">
              <div v-if="(r.config || []).length" class="flex flex-wrap gap-1">
                <span v-for="c in r.config" :key="c.key" class="px-1.5 py-0.5 bg-surface-alt border border-border rounded font-mono text-[11px]">{{ c.key }}:{{ c.type }}</span>
              </div>
              <span v-else class="text-xs text-text-muted">—</span>
            </td>
            <td class="whitespace-nowrap">
              <div class="flex items-center gap-2 text-xs">
                <button @click="toggle(r)" class="text-text-muted hover:text-text transition-colors">{{ r.enabled ? '禁用' : '启用' }}</button>
                <span class="text-border select-none">|</span>
                <button @click="openEdit(r)" class="text-text-muted hover:text-text transition-colors">编辑</button>
                <span class="text-border select-none">|</span>
                <button @click="openDiag(r)" class="text-text-muted hover:text-text transition-colors">诊断</button>
              </div>
            </td>
            <td class="font-mono text-xs">{{ (r.operations || []).length }}</td>
            <td class="whitespace-nowrap">
              <router-link :to="{ path: '/admin/interfaces', query: { resource: r.resource } }" class="text-xs text-text-muted hover:text-text transition-colors">查看操作</router-link>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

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
        </div>
        <div v-else class="space-y-3">
          <div v-for="c in editing.config || []" :key="c.key">
            <label class="label font-mono">{{ c.key }} <span class="text-text-muted">({{ c.type }})</span></label>
            <input v-model="editForm.config[c.key]" class="input font-mono" :placeholder="c.description || '留空保持默认'" />
          </div>
          <div v-if="(editing.config || []).length === 0" class="text-xs text-text-muted">该服务没有声明可配置项。</div>
        </div>
        <div class="flex items-center gap-2">
          <input v-model="editForm.enabled" type="checkbox" class="checkbox" :id="'resEnabled'" />
          <label for="resEnabled" class="text-sm">启用资源</label>
        </div>
      </div>
    </UiModal>

    <UiModal v-model:open="diagOpen" title="资源诊断" wide>
      <div v-if="diagLoading"><UiSpinner /></div>
      <pre v-else class="p-4 bg-surface-alt border border-border rounded-lg font-mono text-xs overflow-x-auto whitespace-pre-wrap">{{ diagText }}</pre>
    </UiModal>
  </div>
</template>

<script setup>
import { ref, onMounted, computed, nextTick } from 'vue'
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

const editOpen = ref(false)
const editing = ref(null)
const editForm = ref({ display_name: '', category: '', description: '', config: {}, enabled: true })
const saving = ref(false)

const diagOpen = ref(false)
const diagLoading = ref(false)
const diagText = ref('')

const addressOf = (r) => sourceConfigs.value.find((c) => c.source_name === r.resource_id)?.base_url || ''
const setAddress = (r, v) => {
  const hit = sourceConfigs.value.find((c) => c.source_name === r.resource_id)
  if (hit) hit.base_url = v
  else sourceConfigs.value.push({ source_name: r.resource_id, source_display: r.display, base_url: v })
}

const load = async () => {
  loading.value = resources.value.length === 0
  error.value = ''
  try {
    const data = await adminApi.listResources(tab.value)
    resources.value = data.resources || data.items || []
    if (tab.value === 'source') {
      try {
        sourceConfigs.value = await adminApi.listSourceConfigs()
      } catch {
        sourceConfigs.value = []
      }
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

const openEdit = (r) => {
  editing.value = r
  editForm.value = {
    display_name: r.display_name || r.display || '',
    category: r.category || '',
    description: r.description || '',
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
        enabled: editForm.value.enabled,
      }
      if (sourceConfigs.value.some((c) => c.source_name === r.resource_id)) {
        patch.base_url = addressOf(r)
      }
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

onMounted(load)
</script>
