<template>
  <div>
    <PageHeader title="评论治理" subtitle="番茄段评服务的开关、段号口径、限频与真网探针；签名与设备会话由网关外的协议树提供。" />

    <UiSpinner v-if="loading" />
    <UiEmpty v-else-if="error" title="读数失败" :text="error" />
    <template v-else>
      <!-- 服务状态：装配与否决定三条端点是否可用，必须写在最前面 -->
      <section class="card reveal mb-6">
        <div class="flex flex-wrap items-center gap-3 mb-4">
          <h2 class="font-serif text-lg md:text-xl font-medium tracking-tight">服务状态</h2>
          <UiTag :tone="status.assembled ? 'green' : 'red'" :label="status.assembled ? '已装配' : '协议树缺失'" />
          <UiTag :tone="status.enabled ? 'green' : 'gray'" :label="status.enabled ? '已启用' : '已关闭'" />
          <UiTag :tone="status.auth_required ? 'green' : 'gray'" :label="status.auth_required ? '需登录' : '匿名可访问'" />
        </div>
        <p v-if="!status.assembled" class="text-sm text-pale-red-fg mb-4">
          番茄协议树不在位，七条评论端点当前回 501（不是空数据）。请确认 plugins/fq_novel/protocol 随部署提供。
        </p>
        <div class="grid grid-cols-1 md:grid-cols-4 gap-4 text-sm">
          <div><span class="text-text-muted">评论鉴权：</span><span class="font-mono">{{ status.auth_required ? '登录会话' : '关闭（仍限频）' }}</span></div>
          <div><span class="text-text-muted">段号偏移：</span><span class="font-mono">{{ status.para_offset }}</span></div>
          <div><span class="text-text-muted">每 IP 限频：</span><span class="font-mono">{{ status.rate_per_min }}</span> 次/分</div>
          <div><span class="text-text-muted">端点：</span><span class="font-mono text-xs">{{ status.endpoints.length }} 条</span></div>
        </div>
      </section>

      <!-- 设置卡：只提交这三个键，避免整页设置互相覆盖 -->
      <section class="card reveal mb-6">
        <h2 class="font-serif text-lg md:text-xl font-medium tracking-tight mb-5">运行参数</h2>
        <form @submit.prevent="save" class="grid grid-cols-1 md:grid-cols-4 gap-5 items-end">
          <div>
            <div class="text-xs text-text-muted mb-2">启用评论服务</div>
            <UiSwitch v-model="form.enabled" label="关闭后端点回 501" />
          </div>
          <div>
            <div class="text-xs text-text-muted mb-2">评论端点需登录</div>
            <UiSwitch v-model="form.auth_required" label="关闭后匿名可访问" />
          </div>
          <UiField label="段号偏移" hint="上游 para_index=0 是第一段，一般保持 0">
            <input v-model.number="form.para_offset" type="number" min="0" max="100" class="input font-mono" />
          </UiField>
          <UiField label="每 IP 每分钟上限" hint="超限回 429">
            <input v-model.number="form.rate_per_min" type="number" min="1" max="600" class="input font-mono" />
          </UiField>
          <div class="md:col-span-4">
            <button type="submit" class="btn-primary btn-sm" :disabled="saving">{{ saving ? '保存中…' : '保存参数' }}</button>
          </div>
        </form>
      </section>

      <!-- 真网探针：管理员主动触发，走网关签名通道，不进测试 -->
      <section class="card reveal">
        <h2 class="font-serif text-lg md:text-xl font-medium tracking-tight mb-2">真网探针</h2>
        <p class="text-xs text-text-muted mb-5">验证七条上游接口是否仍可用；会真实请求番茄，不写入数据库。单条失败不影响其它探针。</p>
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
          <UiField label="itemId（章 ID）"><input v-model="probe.itemId" class="input font-mono" placeholder="7664938928574579225" /></UiField>
          <UiField label="bookId（书 ID）"><input v-model="probe.bookId" class="input font-mono" placeholder="7664938876271610905" /></UiField>
          <UiField label="commentId（可选）"><input v-model="probe.commentId" class="input font-mono" placeholder="留空取评论列表首条" /></UiField>
          <UiField label="分页 offset"><input v-model.number="probe.offset" type="number" min="0" class="input font-mono" /></UiField>
          <UiField label="条数 count"><input v-model.number="probe.count" type="number" min="1" max="50" class="input font-mono" /></UiField>
        </div>
        <div class="flex flex-wrap gap-3 mb-4">
          <button class="btn-ghost btn-sm" :disabled="probing" @click="probeAction('bubbles')">查气泡计数</button>
          <button class="btn-ghost btn-sm" :disabled="probing" @click="probeAction('hot')">查热门段评</button>
          <button class="btn-ghost btn-sm" :disabled="probing" @click="probeAction('author')">查作者有话说</button>
          <button class="btn-ghost btn-sm" :disabled="probing" @click="probeAction('comments')">查段评列表</button>
          <button class="btn-ghost btn-sm" :disabled="probing" @click="probeAction('book')">查整本书书评</button>
          <button class="btn-ghost btn-sm" :disabled="probing" @click="probeAction('chapter')">查章末章评</button>
          <button class="btn-ghost btn-sm" :disabled="probing" @click="probeAction('replies')">查二级回复</button>
        </div>
        <UiEmpty v-if="!probeResult" title="尚无探针结果" text="填入 itemId 后点一个按钮；bookId 留空则用 itemId，commentId 留空则从段评列表取首条。" />
        <pre v-else class="p-4 bg-surface-alt border border-border rounded-lg font-mono text-xs overflow-x-auto">{{ probeResult }}</pre>
      </section>
    </template>
  </div>
</template>

<script setup>
import { ref, onMounted, nextTick } from 'vue'
import PageHeader from '../../components/PageHeader.vue'
import UiEmpty from '../../components/UiEmpty.vue'
import UiField from '../../components/UiField.vue'
import UiSpinner from '../../components/UiSpinner.vue'
import UiSwitch from '../../components/UiSwitch.vue'
import UiTag from '../../components/UiTag.vue'
import { adminApi } from '../../api/index.js'
import { revealObserve, toast } from '../../utils.js'

const loading = ref(true)
const error = ref('')
const status = ref({ assembled: false, enabled: false, auth_required: true, para_offset: 0, rate_per_min: 30, endpoints: [] })
const form = ref({ enabled: true, auth_required: true, para_offset: 0, rate_per_min: 30 })
const saving = ref(false)
const probing = ref(false)
const probe = ref({ itemId: '', bookId: '', commentId: '', offset: 0, count: 20 })
const probeResult = ref('')

async function load() {
  loading.value = true
  error.value = ''
  try {
    status.value = await adminApi.commentStatus()
    form.value = {
      enabled: !!status.value.enabled,
      auth_required: !!status.value.auth_required,
      para_offset: Number(status.value.para_offset) || 0,
      rate_per_min: Number(status.value.rate_per_min) || 30,
    }
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
    // 异步渲染后必须重跑 reveal：observer 只认调用时已在 DOM 里的 .reveal:not(.in)
    nextTick(revealObserve)
  }
}

async function save() {
  saving.value = true
  try {
    const rate = Math.max(1, Math.min(600, Math.trunc(Number(form.value.rate_per_min)) || 30))
    const offset = Math.max(0, Math.trunc(Number(form.value.para_offset)) || 0)
    await adminApi.updateSetting('fq_comment_enabled', form.value.enabled ? 'true' : 'false')
    await adminApi.updateSetting('fq_comment_auth_required', form.value.auth_required ? 'true' : 'false')
    await adminApi.updateSetting('fq_comment_para_offset', String(offset))
    await adminApi.updateSetting('fq_comment_rate_per_min', String(rate))
    toast('评论服务参数已保存', 'success')
    await load()
  } catch (e) {
    toast(e.message, 'error')
  } finally {
    saving.value = false
  }
}

async function probeAction(action) {
  const itemId = probe.value.itemId.trim()
  const bookId = probe.value.bookId.trim() || itemId
  if (!itemId) {
    toast('请填写 itemId', 'error')
    return
  }
  probing.value = true
  try {
    const offset = Math.max(0, Math.trunc(Number(probe.value.offset)) || 0)
    const count = Math.max(1, Math.min(50, Math.trunc(Number(probe.value.count)) || 20))
    let data
    if (action === 'bubbles') {
      data = await adminApi.commentBubbles({ book_id: bookId, item_id: itemId })
    } else if (action === 'hot') {
      data = await adminApi.commentHotParagraphs({ item_id: itemId, count })
    } else if (action === 'author') {
      data = await adminApi.commentAuthorSay({ book_id: bookId, item_id: itemId })
    } else if (action === 'comments') {
      data = await adminApi.commentList({ book_id: bookId, item_id: itemId, para_index: offset, cursor: String(offset), count })
    } else if (action === 'book') {
      data = await adminApi.commentBookList({ book_id: bookId, offset, count, sort: 1 })
    } else if (action === 'chapter') {
      data = await adminApi.commentChapterList({ book_id: bookId, item_id: itemId, offset, count })
    } else {
      let commentId = probe.value.commentId.trim()
      if (!commentId) {
        const list = await adminApi.commentList({ book_id: bookId, item_id: itemId, count })
        commentId = String(list?.data?.data_list?.[0]?.comment?.id || '')
        if (!commentId) {
          toast('段评列表为空，请手动填 commentId', 'error')
          return
        }
      }
      data = await adminApi.commentReplies({ comment_id: commentId, book_id: bookId, item_id: itemId, count })
    }
    probeResult.value = JSON.stringify(data, null, 2).slice(0, 8000)
  } catch (e) {
    toast(e.message, 'error')
  } finally {
    probing.value = false
  }
}

onMounted(() => {
  revealObserve()
  load()
})
</script>
