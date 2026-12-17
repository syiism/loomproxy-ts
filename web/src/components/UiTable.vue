<template>
  <table v-if="bare" class="table-base" :class="tableClass">
    <slot />
  </table>
  <div v-else :class="['table-wrap', wrapClass]">
    <table class="table-base" :class="tableClass">
      <slot />
    </table>
  </div>
</template>

<script setup>
defineProps({
  wrapClass: { type: String, default: 'reveal' },
  tableClass: { type: String, default: '' },
  bare: { type: Boolean, default: false },
})
</script>
