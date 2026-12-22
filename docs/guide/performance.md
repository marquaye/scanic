# Performance

Scanic is built to be fast and small. This page covers how it achieves that and
how to tune it for your workload.

## How it compares

| Feature | Scanic | jscanify | OpenCV.js |
| :--- | :--- | :--- | :--- |
| **Download size** | **~153 KB** (61 KB gzipped) | ~31 MB | ~30 MB |
| **Perspective speed** | **~6–18 ms** (SIMD WASM) | ~200 ms | ~5 ms |
| **WASM optimized** | ✅ | ❌ | ✅ |
| **TypeScript** | ✅ | ❌ | ✅ |

For measured speed, accuracy and download size of both detectors, see
[Benchmarks](/guide/benchmarks).

## Architecture

Scanic uses a **hybrid JavaScript + WebAssembly** approach:

- **JavaScript layer**: high-level API, DOM/canvas handling, contour scoring & corner selection, worker coordination.
- **WebAssembly layer**: the CPU-intensive inner loops:
  - Grayscale conversion & Gaussian blur with SIMD
  - Sobel gradient calculations
  - Non-maximum suppression (edge thinning)
  - Canny hysteresis thresholding
  - Morphological dilation
  - In-place Suzuki contour tracing
  - Optional neural corner detector inference (`wasm_nn`)

The perspective warp uses a **per-pixel bilinear inverse-map**: for each output
pixel, the inverse perspective matrix locates the corresponding source
coordinate, which is then bilinearly sampled. The warp runs in WebAssembly with
SIMD. Large outputs are split into horizontal bands that up to 4 worker threads
warp at the same time (Web Workers in browsers, `worker_threads` in Node); this
needs no cross-origin isolation. In browsers, the workers start from a Blob URL,
so a Content Security Policy has to allow `worker-src blob:` for them. Without
it, or without workers, the same warp runs on the calling thread and gives the
same pixels. The JavaScript warp remains the fallback without WebAssembly.

## Tuning tips

- **Downscale for detection.** [`maxProcessingDimension`](/api/reference#options)
  (default 800) caps the size Scanic detects on. Lower it (600) for speed, raise
  it (1200) for sharper corner accuracy on large images. Corners are scaled back
  to full resolution automatically.
- **Reuse a `Scanner`.** The [`Scanner`](/api/reference#scanner) class keeps the
  WASM instance warm. Essential for webcams and batch jobs. Call
  `initialize()` once.
- **Detect about 10 times per second, not on every frame.** In live preview,
  show the `<video>` itself and run `mode: 'detect'` on a timer of about 100ms.
  `requestAnimationFrame` fires 60 to 120 times per second on phones, which
  keeps the CPU busy and drains the battery without a visibly better overlay.
  Only `extract` on capture. See [Real-time scanning](/guide/web#real-time-scanning).
- **Pass the video or canvas directly.** `scan()` accepts `<video>`, canvases,
  `ImageBitmap` and `VideoFrame`. Calling `getImageData()` first copies the full
  frame for nothing; Scanic downscales before it reads any pixels.
- **Move scanning off the main thread** if the UI must stay perfectly smooth:
  detection and extraction run in a [Web Worker](/guide/web#in-a-web-worker).
- **Mind the cascade.** [`enableDetectionCascade`](/api/reference#options) retries
  hard images with extra passes. It improves accuracy but costs time; disable it
  if you control image quality and need maximum throughput.

## Measuring

Every result includes a `timings` array with a per-step breakdown:

```js
const result = await scanDocument(img, { mode: 'extract' })
console.table(result.timings) // [{ step, ms }, ...]
```
