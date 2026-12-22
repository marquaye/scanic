# How It Works

Scanic turns a casual photo of a document into a clean, flat scan in two phases:
**detection** (find the four corners) and **extraction** (warp the quad into a
rectangle). Here's the journey of a single image, kept conceptual. You don't
need to understand any of it to use the library.

## Classical detection pipeline (default)

```
Image ─▶ Downscale ─▶ [WASM Frame: Grayscale ─▶ Blur ─▶ Sobel ─▶ NMS ─▶ Hysteresis ─▶ Dilate ─▶ Suzuki contours]
      ─▶ Score & pick best quad ─▶ Order corners ─▶ [WASM SIMD Warp] ─▶ Scan
         └──────────────────────── detection ────────────────────────┘   └─────── extraction ──────┘
```

### 1. Downscale & prepare

The source image is drawn to a reused scratch canvas and scaled down so its
longest side is at most [`maxProcessingDimension`](/api/reference#options)
(800px by default). Working on a smaller image makes detection dramatically
faster, and the detected corners are scaled back up to full resolution at the
end.

### 2. Edge detection & contour tracing (SIMD WASM)

The downscaled RGBA pixels go straight into a single **Rust/WebAssembly** frame
with SIMD optimizations, which performs:

- **Grayscale conversion** (BT.709 luminance) without round-tripping through JS
- **Gaussian blur** to smooth out noise and paper texture
- **Sobel gradients** and **non-maximum suppression** to thin edges to one pixel
- **Adaptive hysteresis thresholding** (or pinned [`lowThreshold`](/api/reference#options) / `highThreshold`)
- **Morphological dilation** (tunable via [`dilationKernelSize`](/api/reference#options)) to reconnect broken border fragments
- **In-place Suzuki contour tracing** that follows every border once

::: tip Shared cascade frame
If the first pass isn't confident enough
([`minCascadeTriggerConfidence`](/api/reference#options)), Scanic retries with
alternative threshold/dilation profiles (`enableDetectionCascade`). Blur,
gradients, and non-maximum suppression are computed only **once per frame** and
reused across every cascade pass.
:::

### 3. Candidate scoring & corner selection

Scanic scores the largest contours to find the one that best looks like a
document, checking area coverage, fill ratio, aspect ratio, and how close its
corners are to right angles. The winning contour is approximated to a four-point
polygon, and its points are ordered into `topLeft`, `topRight`, `bottomRight`,
`bottomLeft`.

## Neural detection (`detector: 'ml'`)

For cluttered desks, low contrast, or heavy perspective, you can opt into
Scanic's neural corner detector with `detector: 'ml'`. It downscales the image
to 224×224 RGBA and runs a channel-slimmed SimCC model (DocCornerNet LEAN) on
Scanic's own **Rust/WebAssembly inference engine (`wasm_nn`)** using SIMD /
relaxed SIMD and up to 4 worker threads where cross-origin isolation is
available. See [ML Detection](/guide/ml-detection) for details.

## Extraction: the SIMD perspective warp

In `extract` mode (or [`extractDocument`](/api/reference#extractdocument)), the
four corners define a quadrilateral mapped onto a clean rectangle. Scanic uses a
**bilinear inverse-map** implemented in **SIMD WebAssembly (`wasm_warp`)**: for
every output pixel it computes the corresponding source coordinate via the
inverse perspective matrix and blends four pixels per step in 16-bit fixed
point. Large outputs are split into horizontal bands across up to 4 worker
threads (no cross-origin isolation needed), cutting 9.5 MP warps down to ~60 ms
with no seam artifacts.

## Why hybrid JS + WASM?

- **JavaScript layer**: the high-level API, DOM/canvas handling, contour scoring, corner ordering, worker coordination, and the interactive [Corner Editor](/guide/corner-editor).
- **WebAssembly layer**: all pixel-crunching hot loops — grayscale, blur, Sobel gradients, non-maximum suppression, hysteresis, dilation, Suzuki contour tracing, the SIMD perspective warp, and the lazy-loaded ML inference engine.

This split keeps the core bundle tiny (**61 KB gzipped**) while delivering
near-native speed where it matters.

::: info Graceful fallback
If an engine can't run SIMD WebAssembly (for example, very old Chromium in some
Electron builds), Scanic transparently falls back to pure-JavaScript
implementations for classical detection and extraction. See the
[Electron guide](/guide/electron).
:::
