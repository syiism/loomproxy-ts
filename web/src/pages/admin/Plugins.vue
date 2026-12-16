<template>
  <div>
    <PageHeader
      title="扩展包"
      subtitle="上传 zip 即热装载：源插件（kind=source）与服务接口包（kind=service）共用安装、落盘、启停、卸载与路由换代流程，不需要重启网关。"
    />

    <div class="reveal flex flex-wrap items-center gap-4 mb-6">
      <button @click="load" class="btn-ghost btn-sm">刷新</button>
      <button @click="installOpen = !installOpen" class="btn-primary btn-sm">{{ installOpen ? '取消上传' : '上传扩展包' }}</button>
      <button @click="reloadAll" class="btn-ghost btn-sm" :disabled="busy === 'all'">
        {{ busy === 'all' ? '换代中…' : '全部 reload' }}
      </button>
      <label class="text-sm text-text-muted flex items-center gap-1.5 cursor-pointer">
        <input type="checkbox" v-model="autoRefresh" /> 每 5 秒自动刷新
      </label>
      <span v-if="notice" class="text-xs text-text-muted">{{ notice }}</span>
    </div>

    <section v-if="installOpen" class="card mb-6">
      <h2 class="font-serif text-lg font-medium tracking-tight mb-4">上传扩展包</h2>
      <div class="flex flex-wrap items-end gap-3 mb-4 pb-4 border-b border-border">
        <label class="flex flex-col gap-1 text-xs text-text-muted">扩展包（.zip）
          <input type="file" accept=".zip,application/zip" class="input text-xs" @change="onZip" />
        </label>
        <button class="btn-primary btn-sm" :disabled="installing || !zipFile" @click="installZip">
          {{ installing ? '安装中…' : '上传并装载' }}
        </button>
        <span v-if="zipFile" class="text-xs text-text-muted">{{ zipFile.name }} · {{ Math.round(zipFile.size / 1024) }} KB</span>
      </div>
      <div class="text-xs text-text-muted">
        源包 manifest 使用 meta.code；服务包 manifest 使用 <span class="font-mono">kind: "service"</span> 与
        <span class="font-mono">id / version / entry / operations</span>。装进插件目录后重启会自动重扫。
      </div>
    </section>

    <UiSpinner v-if="loading" />
    <UiEmpty v-else-if="error" title="加载失败" :text="error" />
    <UiEmpty
      v-else-if="extensions.length === 0"
      title="暂无扩展包"
      text="扩展包目录为空：上传开发者提供的源插件包或服务接口包即可热装载。"
    />

    <div v-else class="table-wrap reveal">
      <table class="table-base">
        <thead>
          <tr>
            <th>类型</th><th>标识</th><th>版本</th><th>状态</th><th>操作数</th>
            <th>世代</th><th>加载</th><th>在飞</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="ext in extensions" :key="ext.kind + ':' + ext.id">
            <td><UiTag :tone="ext.kind === 'service' ? 'blue' : 'gray'" :label="ext.kind === 'service' ? '服务' : '源'" /></td>
            <td>
              <div class="font-mono text-xs">{{ ext.id }}</div>
              <div class="text-xs text-text-muted">{{ ext.display }}</div>
            </td>
            <td class="font-mono text-xs">{{ ext.version }}</td>
            <td>
              <UiTag :tone="stateTone(ext.state)" :label="stateLabel(ext.state)" />
              <div v-if="ext.last_error" class="text-xs text-danger mt-1 break-all">{{ ext.last_error }}</div>
            </td>
            <td class="font-mono text-xs">{{ (ext.operations || []).length }}</td>
            <td class="font-mono text-xs">{{ ext.generation ?? 0 }}</td>
            <td class="font-mono text-xs text-text-muted">{{ ext.loads ?? 0 }}</td>
            <td class="font-mono text-xs">{{ ext.inflight ?? 0 }}</td>
            <td class="whitespace-nowrap">
              <div class="flex items-center gap-1.5 text-xs" style="white-space: nowrap">
                <button v-if="ext.state !== 'unloaded'" :disabled="!!busy"
                  @click="act(ext, ext.state === 'disabled' ? 'enable' : 'disable')"
                  :class="ext.state === 'disabled' ? 'text-pale-green-fg hover:opacity-70 transition-opacity' : 'text-text-muted hover:text-text transition-colors'">
                  {{ ext.state === 'disabled' ? '启用' : '禁用' }}
                </button>
                <template v-if="ext.state !== 'unloaded'"><span class="text-border select-none">|</span></template>
                <button :disabled="!!busy"
                  @click="act(ext, ext.state === 'unloaded' ? 'register' : 'reload')"
                  class="text-text-muted hover:text-text transition-colors">
                  {{ ext.state === 'unloaded' ? '注册' : 'reload' }}
                </button>
                <template v-if="ext.state !== 'unloaded'"><span class="text-border select-none">|</span></template>
                <button v-if="ext.state !== 'unloaded'" :disabled="!!busy" @click="act(ext, 'unload')"
                  class="text-pale-red-fg hover:opacity-70 transition-opacity">unload</button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<script setup>
import { ref, onMounted, onUnmounted, nextTick, watch } from 'vue'
import PageHeader from '../../components/PageHeader.vue'
import UiSpinner from '../../components/UiSpinner.vue'
import UiEmpty from '../../components/UiEmpty.vue'
import UiTag from '../../components/UiTag.vue'
import { adminApi } from '../../api/index.js'
import { toast, revealObserve } from '../../utils.js'

const extensions = ref([])
const installOpen = ref(false)
const installing = ref(false)
const zipFile = ref(null)
const loading = ref(false)
const error = ref('')
const notice = ref('')
const busy = ref('')
const autoRefresh = ref(true)
let timer = null

const stateTone = (s) => (s === 'active' ? 'green' : s === 'failed' ? 'red' : s === 'unready' ? 'blue' : 'gray')
const stateLabel = (s) => ({ active: '生效中', failed: '加载失败', disabled: '已禁用', unready: '未就绪', unloaded: '未装载' }[s] || s)

const load = async () => {
  loading.value = extensions.value.length === 0
  try {
    const data = await adminApi.listExtensions()
    extensions.value = data.extensions || data.items || []
    error.value = ''
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
    nextTick(revealObserve)
  }
}

const act = async (ext, action) => {
  busy.value = ext.id + ':' + action
  notice.value = ''
  try {
    const r = await adminApi.extensionAction(ext.kind, ext.id, action)
    notice.value = r.version ? `${ext.id} → ${r.version}（世代 ${r.generation}）` : `${ext.id} → ${r.state || action}`
    toast('已生效', 'success')
    await load()
  } catch (e) {
    toast(e.message, 'error')
  } finally {
    busy.value = ''
  }
}

const reloadAll = async () => {
  busy.value = 'all'
  notice.value = ''
  try {
    const rs = await adminApi.reloadAllExtensions()
    notice.value = `换代 ${rs.length} 个：${rs.map((r) => `${r.code || r.id}@${r.version}`).join('，')}`
    toast('已全部换代', 'success')
    await load()
  } catch (e) {
    toast(e.message, 'error')
  } finally {
    busy.value = ''
  }
}

const onZip = (e) => {
  zipFile.value = e.target.files?.[0] ?? null
}

const installZip = async () => {
  if (!zipFile.value) return
  installing.value = true
  try {
    const buf = new Uint8Array(await zipFile.value.arrayBuffer())
    let bin = ''
    for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i])
    const r = await adminApi.installExtensionPackage({ packageBase64: btoa(bin) })
    notice.value = `已装载 ${r.kind}:${r.id}@${r.version}（世代 ${r.generation}）`
    toast('已安装并生效', 'success')
    installOpen.value = false
    zipFile.value = null
    await load()
  } catch (e) {
    toast(e.message, 'error')
  } finally {
    installing.value = false
  }
}

onMounted(() => {
  load()
  timer = setInterval(() => {
    if (autoRefresh.value) load()
  }, 5000)
})
onUnmounted(() => {
  if (timer) clearInterval(timer)
})
watch(autoRefresh, () => {})
watch(installOpen, () => {
  if (installOpen.value) nextTick(revealObserve)
})
</script>
