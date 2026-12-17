<template>
  <div :class="['table-wrap', wrapClass]">
    <table class="table-base" :class="tableClass">
      <slot />
    </table>
  </div>
</template>

<script setup>
defineProps({
  wrapClass: { type: String, default: 'reveal' },
  tableClass: { type: String, default: '' },
})
</script>
