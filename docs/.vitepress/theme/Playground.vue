<script setup>
import { ref, computed, watch, onMounted } from 'vue'
import { useData, withBase } from 'vitepress'

const { isDark } = useData()
const iframeRef = ref(null)
const mounted = ref(false)
const initialDark = ref(false)

onMounted(() => {
  initialDark.value = isDark.value
  mounted.value = true
})

const embedSrc = computed(() =>
  withBase(`/demo/?embed=1&theme=${initialDark.value ? 'dark' : 'light'}`)
)

const fullDemoHref = withBase('/demo/')

function syncTheme() {
  const win = iframeRef.value?.contentWindow
  if (!win) return
  win.postMessage({ type: 'scanic-theme', dark: isDark.value }, window.location.origin)
}

watch(isDark, syncTheme)
</script>

<template>
  <ClientOnly>
    <div class="pg-embed">
      <iframe
        v-if="mounted"
        ref="iframeRef"
        class="pg-frame"
        :src="embedSrc"
        title="Scanic interactive document scanner demo"
        allow="camera; clipboard-write"
        loading="lazy"
        @load="syncTheme"
      />
      <div class="pg-bar">
        <span>Runs locally in your browser via WebAssembly (neural detector).</span>
        <a :href="fullDemoHref" target="_blank" rel="noopener">
          Open full-screen demo (4 threads) ↗
        </a>
      </div>
    </div>
  </ClientOnly>
</template>

<style scoped>
.pg-embed {
  margin: 1.5rem 0;
  border: 1px solid var(--vp-c-divider);
  border-radius: 14px;
  overflow: hidden;
  background: var(--vp-c-bg-soft);
}

.pg-frame {
  display: block;
  width: 100%;
  height: 600px;
  border: 0;
}

.pg-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem 1rem;
  padding: 0.6rem 1rem;
  border-top: 1px solid var(--vp-c-divider);
  font-size: 0.85em;
  color: var(--vp-c-text-2);
}

.pg-bar a {
  font-weight: 600;
  color: var(--vp-c-brand-1);
  text-decoration: none;
}

.pg-bar a:hover {
  text-decoration: underline;
}

@media (max-width: 640px) {
  .pg-frame {
    height: 760px;
  }
}
</style>
