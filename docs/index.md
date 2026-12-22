---
layout: home

hero:
  name: Scanic
  text: Document scanning for the modern Web
  tagline: Edge detection, neural corner detection, and SIMD perspective correction in the browser and Node.js. 61 KB gzipped, powered by Rust/WebAssembly.
  image:
    src: /scanic-logo-bg.png
    alt: Scanic
  actions:
    - theme: brand
      text: Get Started
      link: /guide/getting-started
    - theme: alt
      text: Live Demo
      link: /demo/
      target: _blank
    - theme: alt
      text: View on GitHub
      link: https://github.com/marquaye/scanic

features:
  - icon: ⚡
    title: Near-native speed
    details: SIMD WebAssembly powers both edge detection (~9 ms) and multi-threaded perspective warps, with an optional neural detector down to 1.5–3.3 ms.
  - icon: 📦
    title: Featherweight
    details: 61 KB gzipped core versus 30 MB+ for OpenCV.js. All WebAssembly is inlined, so there are no extra files to host or configure.
  - icon: 🎯
    title: Classical + Neural detection
    details: Fast geometry-based Canny cascade by default, plus an opt-in neural detector (detector:'ml') on Scanic's own WASM engine for cluttered or low-contrast photos.
  - icon: 🛠️
    title: Modern API
    details: Clean, promise-based API with full TypeScript support. One call to detect, one call to extract.
  - icon: 🌐
    title: Runs everywhere
    details: Browser, Node.js, and Electron. A pure-JS fallback keeps it working even where WASM can't run.
  - icon: 🤚
    title: Manual corner editor
    details: A built-in, touch-friendly corner editor lets users fine-tune detected corners before extraction.
---

<script setup>
import { withBase } from 'vitepress'
</script>

<div class="home-video-section">
  <video
    class="home-video"
    :src="withBase('/scanic-v2-trailer.mp4')"
    :poster="withBase('/scanic-v2-poster.jpg')"
    controls
    playsinline
    preload="metadata"
  >
    Your browser does not support HTML5 video.
  </video>
</div>

## Quick start

::: code-group

```sh [npm]
npm install scanic
```

```sh [pnpm]
pnpm add scanic
```

```sh [yarn]
yarn add scanic
```

```sh [bun]
bun add scanic
```

:::

```js
import { scanDocument } from 'scanic'

// Detect the document and get a perspective-corrected crop
const result = await scanDocument(imageElement, { mode: 'extract' })

if (result.success) {
  document.body.appendChild(result.output) // a <canvas> with the flattened page
}
```

[**Read the Getting Started guide →**](/guide/getting-started)
