# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **A [Benchmarks](https://marquaye.github.io/scanic/guide/benchmarks) page in the docs** with the speed, accuracy and download size of both detectors, compared with 1.8. `npm run bench:accuracy` and `npm run bench:extract` reproduce its accuracy and extraction numbers.

## [2.0.0] - 2026-12-21

### Changed
- **Breaking for self hosted ML assets: the ML detector runs on scanic's own WebAssembly inference engine instead of ONNX Runtime.** `scanDocument(image, { detector: 'ml' })` and its result are unchanged, and so is the model (DocCornerNet LEAN, fp32). The corners match the ONNX Runtime results to within 0.003 px. The engine ships inside scanic as three lazy chunks of which a page loads only the one it needs (29 to 37 KB gzipped together with the ML code), so the only other download is the weights file `doccornernet_lean.bin` (1.74 MB) from scanic-ml 0.3.0 on jsDelivr. If you self host the ML assets, serve `doccornernet_lean.bin` from scanic-ml 0.3.0 instead of the old `.ort` and `ort-wasm-simd-threaded` files; weights of the wrong size fail with an error that says so. If you installed `onnxruntime-web` only for scanic, you can remove it.
- **The ML detector is faster.** On an Intel Core Ultra 7 155H laptop, inference in Chromium takes about 4.1 ms on 1 thread and 1.4 to 1.7 ms on 4 threads, against about 6 ms on 4 threads with ONNX Runtime. In Node a full ML detection takes about 6.5 ms on 1 thread and about 3.3 ms on 4 threads (was about 16 ms and about 9 ms). The weights download while the engine compiles and its worker threads start, so a cold start (fetch, compile, first result) takes about 32 to 39 ms in Chromium from a local server (was 90 to 106 ms with ONNX Runtime). Results are bit identical at every thread count.
- **ML threads no longer depend on the first session**: each thread count gets its own engine (about 10 MB of shared memory), so a later call can use a different `numThreads` instead of reusing the count of the first one. In browsers the worker threads start from a Blob URL, so a Content Security Policy needs `worker-src blob:` for threads; without it scanic runs on 1 thread with the same results. Threads also need WebAssembly relaxed SIMD, so Safari runs on 1 thread, on a plain SIMD build whose results agree to within 1e-4. The ML detector needs WebAssembly SIMD.
- **The UMD build gets ML without extra setup**: it loads the ML code on first use from `scanic-mlDetector.js` and one `scanic-wasm_nn_<build>_base64.js` engine build, which the npm package ships next to `scanic.umd.cjs`. Adding `onnxruntime-web` to the page is no longer needed.
- **ML preprocessing runs in WebAssembly**: the engine takes the 224x224 RGBA pixels and normalizes them itself.
- **Classical detection is about 6x faster**: about 9 ms instead of about 55 ms on the same laptop in Node. Blur, gradients, non-maximum suppression, hysteresis and grayscale conversion use SIMD, the cascade computes blur, gradients and non-maximum suppression once per frame instead of once per pass, grayscale conversion runs inside the WebAssembly frame, and contours are traced in place by a Suzuki tracer that follows every border exactly once instead of tracing large borders many times. Mean IoU on the 17 test images improved from 0.77 to 0.81 and mean corner error dropped from 205 px to 87 px.
- **Extraction uses a WebAssembly perspective warp**, in `extractDocument` and in scans with `mode: 'extract'`. It blends two pixels at a time in 16-bit fixed point (Q15 weights), so a channel can differ by at most 1 from the JavaScript warp, which remains the fallback without WebAssembly. Large outputs are warped in horizontal bands on up to 4 worker threads (Web Workers in browsers, `worker_threads` in Node, with no cross-origin isolation needed). In browsers, a Content Security Policy needs `worker-src blob:` for the workers; without it the warp runs on the calling thread with the same pixels. The workers make extraction about 1.75x faster than the WebAssembly warp on one thread, with identical pixels.
- **The Node.js guide uses `@napi-rs/canvas` instead of `canvas`**: it ships prebuilt binaries, is what jsdom 31 and newer use for `<canvas>`, and is built on Skia like Chrome. The test suite runs on it too, with jsdom 31, and the classical baseline was regenerated: results now match Chrome exactly on 12 of the 17 test images.

### Deprecated
- **`ml.wasmPaths` is ignored**: the engine is bundled, so there is no wasm to locate. It is still accepted so existing calls keep working.

### Removed
- **`onnxruntime-web` is no longer a dependency**, and scanic-ml 0.3.0 no longer ships `doccornernet_lean.ort`, `ort-wasm-simd-threaded.wasm` or `ort-wasm-simd-threaded.mjs`.

### Fixed
- **A `@napi-rs/canvas` Canvas passed as input crashed** with "parameter 1 is not of type 'ImageData'": it has a `data()` method, so it was mistaken for `ImageData`. ImageData is now recognised by its pixel array.
- **`lowThreshold: null` and `highThreshold: null` found no document**: null was not treated as unset, so detection ran with no usable thresholds. Null now means the same as leaving the option out.
- **The type of `result.contour` was wrong**: `scanic.d.ts` declared it as `Point[]`, but it has always been an object with `id`, `points`, `isOuter`, `area` and `boundingBox`. It is now typed as `DetectedContour`. Its points are in the coordinates of the downscaled image that detection runs on, not of the input image.
- **The corner editor sized itself from an `<img>`'s rendered width** when the image was scaled by CSS, so it did not match the detected corners. It now uses the intrinsic size, like detection does.

## [1.8.0] - 2026-11-17

### Added
- **`isValid` on the scan result**: with the classical detector it tells you whether the returned quad passed the geometry checks. `false` means the quad is a best guess, not a confirmed document. It is `null` for the ML detector.

### Changed
- **New demo design**: controls on the left, the result in a large preview on the right, with size, time and confidence underneath and the corner editor and download next to the result. On phones the page scrolls to the result after a scan. The live camera mode only locks onto a page when its confidence is at least 0.5. The gallery shows 8 curated samples, and only those are published with the demo.

### Fixed
- **`minDetectionConfidence` now works**: it was in the types and docs but never read. When set, a result whose `confidence` is below it comes back as `success: false`. It is unset by default, so the best guess is still returned for still photos. For live camera frames, 0.5 is a good starting point; the camera examples in the guides now use it. ([#47](https://github.com/marquaye/scanic/issues/47))
- **`confidence` of exactly 0 was reported as `null`.**
- **Docs**: the API reference now explains `confidence` and `isValid`, and no longer describes the ignored `dilationIterations` option as working.

## [1.7.1] - 2026-10-15

1.7.0 was tagged but never reached npm, so this is the first published release with the 1.7.0 changes below.

### Changed
- **Releases are published through npm trusted publishing**: the release workflow authenticates with GitHub's OIDC token instead of a long-lived npm token, publishes with provenance, and runs the test suite before publishing.

### Fixed
- **Extraction of large photos was sometimes 3x slower**: the per-pixel warp loop sat inside one large function, so V8 had to optimize it mid-run through on-stack replacement and threw that code away at the end of every row (83 deoptimizations in 15 extractions of a 12 MP photo). On unlucky runs it stayed slow for the whole image, about 1 second instead of 300ms. Each output row is now sampled by its own small function, which V8 optimizes normally (2 deoptimizations). Output is bit-identical.

## [1.7.0] - 2026-10-13

### Added
- **`<video>`, `ImageBitmap`, `VideoFrame` and `OffscreenCanvas` as input**: `scanDocument`, `extractDocument` and `Scanner` now take these directly. For a live camera, pass the `<video>` instead of calling `getImageData()` first: that full-resolution copy per frame is wasted work, since Scanic downscales before it reads any pixels. The types export a `ScanicImageSource` union, with structural `OffscreenCanvasLike` and `VideoFrameLike` types so the definitions still compile on TypeScript 4.7 to 5.0.
- **Detection and extraction run in a Web Worker**: without a DOM, Scanic uses `OffscreenCanvas`, and `output: 'canvas'` returns one. `output: 'dataurl'` works there too. Needs `OffscreenCanvas` (Safari 16.4+).
- **`Scanner.extract()` is now in the TypeScript definitions.** It already existed at runtime.

### Changed
- **The live camera examples and the demo detect about 10 times per second instead of on every animation frame.** They show the `<video>` itself as the preview with a transparent overlay canvas, pass the video straight to `scan()` and skip work while the tab is hidden. In the demo this cut main-thread load from about 100% to about 37% with the same overlay.
- **Adaptive Canny thresholds are computed once per frame**: every cascade pass that leaves the thresholds unset shares one gradient histogram instead of rebuilding it (about 2ms per extra pass on desktop). Results are unchanged.
- **Extraction reads only the part of the image under the document**: a canvas or image source is read for the quad's bounding box instead of in full (a 12 MP photo is 48 MB of pixels), and `ImageData` is sampled in place. The `'imagedata'` output no longer reads the canvas back. Output is bit-identical.
- **The scaling canvas is reused between scans**, so a live preview no longer allocates a new canvas per frame.
- **Smaller, faster WASM**: a release profile (LTO, one codegen unit, `panic = "abort"`) shrinks the module from 45.3 KB to 43.3 KB and makes the Canny pass about 5% faster with identical output.
- **`onnxruntime-web` is pinned to `~1.27.0`** and Dependabot no longer proposes newer versions. The custom wasm in `scanic-ml` is ABI-locked to 1.27, and a newer runtime breaks ML detection in the browser while every Node test passes.

### Fixed
- **An `<img>` displayed at a different size was scanned wrong**: the source size came from `img.width`, which is the rendered width once the image is laid out, instead of `naturalWidth`. Detection then drew the wrong source rectangle.
- **Tiny images crashed the WASM module**: 0x0, 1x1 and images narrower than 4 pixels trapped, and with a blur kernel of 7 or more a SIMD store wrote past the end of the row. They now return empty edges, and `scanDocument` reports images under 8 pixels as too small instead of running Canny on them. Very wide or tall inputs can no longer round a downscaled side to 0.
- **Near-flat frames (covered lens, blank wall) produced noise edges**: the adaptive high threshold could fall to 2 while the low threshold had a floor of 5, so the two were swapped and sensor noise passed as edges. A frame with no gradient at all now keeps the fallback thresholds, and the high threshold has a floor of 10. Only frames whose gradient pivot is below 7 are affected.
- **The kernel 3 blur saturated the first column** in WASM (the first pixel skipped the fixed-point shift). Not reachable through the public API, which always blurs with kernel 5.
- **The `onnxruntime-web` version guard never ran**: `require('onnxruntime-web/package.json')` is blocked by the package's exports map, so the test treated the package as missing and skipped itself, in CI too. It now resolves the version properly and fails if the package is missing.
- **A degenerate quad no longer throws in extraction**: the output size is at least 1x1.

## [1.6.0] - 2026-08-12

### Added
- **`modelFetchTimeoutMs` option on the ML detector**: aborts the model download after the given number of milliseconds. Defaults to 30000; pass 0 to disable the timeout.

### Changed
- **The ML detector now uses multiple threads by default**: `numThreads` defaults to `min(cores, 4)` wherever threads can take effect, meaning a cross-origin isolated page (COOP/COEP) or Node, and to 1 where `SharedArrayBuffer` is unavailable. Inference is roughly 2x faster than the previous single-threaded default. Measured on this model: 1 thread 13.2ms, 2 threads 8.8ms, 4 threads 6.4ms, 8 threads 7.5ms, so 4 is the ceiling regardless of core count. `threaded: true` still forces 4 but is rarely needed now.
- **A locked ONNX Runtime thread pool is now reported instead of ignored**: onnxruntime-web builds its wasm thread pool with the first session in a page or worker and keeps it. A later session asking for a different `numThreads` silently ran on the existing pool. Scanic now warns and reuses the locked count rather than returning a session that only looks like it honoured the request.
- **Contour tracing runs in WASM**: the Suzuki-Abe border follower is ported to Rust for the mode the scanner uses. Only the simplified polygons cross back to JavaScript. The JavaScript tracer remains as a fallback and no longer allocates an object per boundary pixel, which on a busy edge map meant over 100,000 short-lived objects per frame. Output is identical either way, pinned by tests.
- **The all-in-WASM Canny path is now the default**: it keeps every stage in linear memory instead of marshalling four intermediate buffers back to JavaScript, and is about 6% faster end to end with bit-identical output. Runs with `debug` set keep the step by step path, which is the only one that exposes the per-stage buffers. Set `useWasmFullCanny: false` to opt out.
- **The detection cascade stops early**: once a pass produces a candidate good enough that it would not have triggered the cascade on its own, the remaining profiles are skipped. They could only contribute candidates that lose to it, at the cost of a full Canny plus contour trace each. In rare cases this can change which candidate wins.
- **Node 22 or newer is required** (`engines.node` was `>=20`). This comes from the test toolchain rather than the library: jsdom 30 dropped Node 20, so it can no longer be tested there. CI covers Node 22 and 24.

### Deprecated
- **`dilationIterations` is ignored**: dilation has always run exactly one pass and the option was never read. It is still accepted so existing calls keep working.

### Fixed
- **A failed ML model download no longer surfaces as an opaque parse error**: the fetch went straight to `arrayBuffer()` with no status check, so a 404 page or a CDN outage was handed to ONNX Runtime as model bytes. The HTTP status is now checked and failures name the URL.

## [1.5.1] - 2026-07-14

### Fixed
- **Webpack/CRA/Next.js builds broken by the lazy ML-detector import**: importing scanic's ESM entry crashed webpack-based builds with `Module not found: Error: Can't resolve 'ort.wasm.min.mjs'`, even for classical-only usage, because webpack statically followed the lazy ML-detector import into the ONNX Runtime chunk at compile time. Fixed via a `webpackIgnore` magic comment on that import, preserved through the build's minifier so future releases can't silently regress it. Vite consumers are unaffected.

### Changed
- **`scanic-ml`'s custom wasm build upgraded to ONNX Runtime v1.27.0** (was v1.23.2), and `onnxruntime-web` bumped to match (`^1.27.0`). No accuracy or performance regression: verified identical IoU against the ground-truth baseline suite and benchmark numbers within normal run-to-run variance; wasm size is unchanged (~1.5 MB).

## [1.5.0] - 2026-07-07

### Added
- **`ml.threaded` option**: shorthand for `numThreads: 4`. On a cross-origin isolated
  host page (`COOP: same-origin` + `COEP: require-corp`), this gives roughly
  2x faster ML inference. Without isolation it falls back to running on 1
  thread automatically, so it is safe to request speculatively.

### Changed
- **`scanic-ml` now ships a single wasm build** (0.2.0), down from 6.9 MB to
  3.5 MB unpacked, roughly half. There used to be two nearly identical wasm
  builds (a dedicated single-thread one and a pthread-capable one); running
  the pthread build on 1 thread costs about 4% versus the dedicated build,
  noise-level, so shipping both cost close to a full extra copy of the wasm
  for no real benefit. If you self-host the `scanic-ml` assets, update to
  `scanic-ml@0.2.0`; the file layout changed (`dist/ort-wasm-simd.wasm` and
  `dist/threaded/` are gone).

## [1.4.1] - 2026-06-30

### Changed
- Rewrote the ML detection guide and the README ML section to be clearer and aimed at developers using the library.

## [1.4.0] - 2026-06-30

### Changed
- **ML detector no longer needs a separate install**: the ONNX Runtime JS API is now bundled into scanic's ESM build as a **lazy, code-split chunk** (~50 KB, gzip ~15 KB) loaded only on first `detector: 'ml'` use. `onnxruntime-web` is no longer an (optional) peer dependency, so `npm install scanic` is all ML users need. The custom wasm + model still stream from the `scanic-ml` CDN at runtime, and classical users still download none of it. The matching ORT version is bundled, so there is no longer a peer-version mismatch to get wrong.
  - UMD/CommonJS consumers are unchanged: `onnxruntime-web` stays external there (UMD can't code-split), so script-tag/`require` ML users still self-provide `onnxruntime-web@1.23.x`.

## [1.3.0] - 2026-06-30

### Added
- **Optional ML document-corner detector**: pass `detector: 'ml'` to `scanDocument` or `Scanner` to use a neural corner detector, a channel-slimmed SimCC model (DocCornerNet, 456 K params, ~1.9 MB) paired with a custom minimal ONNX Runtime Web WASM build (~1.5 MB, 88 % smaller than stock ort-web). Classical users pay nothing: the detector is fully opt-in, lazy-loaded, and gated behind the optional peer dependency `onnxruntime-web`.
- **`scanic-ml` companion package** (`npm install scanic-ml`): the model (`.ort` format) and the custom ORT WASM loader. Published to npm and served from jsDelivr by default, so no self-hosting is required. Self-hosting supported via the `ml.assetBaseUrl` option.
- **`result.score`**: when using the ML detector, `scanDocument` returns a `score` field, the model's P(document present) confidence, 0-1.
- **`ml` options namespace**: `assetBaseUrl`, `modelUrl`, `wasmPaths`, `modelBytes`, `numThreads`, and `minScore`.

## [1.2.0] - 2026-06-19

### Added
- **Corner editor theming & API**: `createCornerEditor` is now fully styleable. Everything visual is driven by CSS custom properties (`--scanic-*`) with a shipped default stylesheet you can override or opt out of. New options: `theme`, `classNames`, `toolbar`, and `injectStyles`, plus a `refreshTheme()` method on the editor instance.
- **Corner editor toolbar**: A compact floating Reset · Cancel · Apply toolbar (icon buttons with hover tooltips), shown by default, plus an optional "expert" precision nudge-pad toggle for moving the selected corner pixel by pixel.
- **Documentation site**: A new VitePress docs site published at the GitHub Pages root, with getting started, a "How it works" explainer, guides (Web, Node.js, Electron, React/Vue), corner-editor, performance, and a full API reference, plus an interactive in-browser playground. The standalone interactive demo now lives at `/demo`.

### Changed
- **Corner editor rendering**: Reworked into a hybrid renderer. The image, mask, and outline draw on canvas while the corner handles are now DOM elements. Handles have CSS hover/focus/grabbed states (the active handle lifts with an accent ring, halo, and elevated shadow), and the currently selected corner is highlighted so it is clear which one the nudges and keyboard affect.
- Corner editor defaults: nudge steps are now `[1, 10]`, the handle hit target is `44px`, and the magnifier sits closer to the active corner.

## [1.1.1] - 2026-06-19

### Fixed
- **WASM loading under bundlers** ([#7](https://github.com/marquaye/scanic/issues/7)): the module is now instantiated from inlined bytes instead of `fetch(new URL('…wasm', import.meta.url))`. The old path broke under Vite: the inlined `data:` URL was rewritten into a bad relative request (`/node_modules/.vite/deps/data:application/wasm;base64…`), the fetch failed, and the library silently fell back to JS. It also emitted a `new URL(…, import.meta.url) doesn't exist at build time` warning in downstream builds. Both are resolved, and the change also simplifies Node usage (no `fs`/path resolution).
- **Electron 13 / old-Chromium renderer crash** ([#8](https://github.com/marquaye/scanic/issues/8)): instantiating the SIMD WebAssembly module hard-crashed the renderer on engines based on Chromium < 96 (e.g. Electron 13 / V8 9.1), a native abort that a surrounding `try/catch` could not recover from. The WASM module is now feature-gated behind a non-crashing `WebAssembly.validate()` probe, and incompatible engines transparently use the existing pure-JS implementation instead. `initialize()` and `Scanner.initialize()` no longer reject when WASM is unavailable, since it is an optional accelerator.

## [1.0.7] - 2026-05-14

### Added
- **Adaptive Multi-Pass Detection**: Added detection-pass cascade profiles (`default`, `connect-edges`, `no-dilation`, `fixed-mid-thresholds`) with pass-aware candidate selection.
- **Richer Candidate Geometry Scoring**: Added right-angle, opposite-side consistency, and contour-fit metrics to improve document candidate ranking.
- **Corner Approximation Stabilization**: Added multi-epsilon quadrilateral search and near-duplicate approximation-point cleanup for more stable corners on hard contours.
- **Debug Comparison Enhancements**: Added full test image set in debug UI and corner-by-corner Scanic vs jscanify delta reporting.
- **Live Demo Sample Expansion**: Expanded demo sample image gallery to cover more real test cases from `testImages/`.

### Changed
- Updated detection candidate sorting to prefer valid geometry and better near-tie tie-breaking.
- Improved non-debug performance by storing timings without retaining heavy debug arrays.
- Updated public detection options typings with cascade and geometry-threshold controls.
- **Rewrote the perspective warp**: replaced the GPU-accelerated 8,192-triangle Canvas subdivision (introduced in 1.0.0) with a per-pixel bilinear inverse-map (`getImageData`/`putImageData`). Removes all Canvas 2D state-machine overhead and the triangle-seam artifacts the old approach needed a centroid-expansion hack to hide, while keeping the ~10ms transform time.

### Fixed
- Fixed corner regression caused by near-duplicate approximation vertices on `test.png`.
- Restored stable hard-case behavior by limiting approximation reduction to duplicate cleanup instead of aggressive polygon collapse.

## [1.0.0] - 2026-01-08

### Added
- **Scanner Class**: Added a stateful `Scanner` class for persistent WebAssembly instances and improved performance in batch processing.
- **TypeScript Support**: Full `.d.ts` type definitions for all public APIs and options.
- **Regression Testing**: Implemented a comprehensive test suite using `vitest`, `jsdom`, and real test images to ensure detection stability.
- **Turbocharged Warp**: Implemented **Triangle Subdivision** for perspective transforms, reducing processing time from ~700ms to <10ms by utilizing GPU-accelerated Canvas APIs.
- **Centroid Expansion**: Added vector-based centroid expansion to eliminate "patch line" artifacts in warped images.

### Changed
- Reorganized exports in `package.json` to properly support modern build tools and TypeScript resolution.
- Refactored WASM instantiation to be lazy-loaded and thread-safe.
- Improved `scanDocument` API with cleaner options handling.

### Fixed
- Fixed visual artifacts at the seams of triangle patches in perspective transformations.
- Resolved environmental issues when running in Node.js/JSDOM environments.

## [0.1.1] - 2025-01-09

### Added
- Live scanner functionality with webcam integration
- Real-time document detection with frame rate optimization
- WebAssembly-optimized image processing operations
- Adaptive downscaling for better performance
- Debug mode for development and troubleshooting

### Changed
- Improved API structure with `detectDocument` and `scanDocument` functions
- Enhanced edge detection with configurable thresholds
- Better corner detection accuracy
- Optimized contour detection algorithms

### Fixed
- Performance improvements in image processing pipeline
- Memory management optimizations
- Cross-browser compatibility issues

## [0.1.0] - Initial Release

### Added
- Basic document detection functionality
- Canny edge detection implementation
- Contour detection and corner finding
- Perspective transformation for document extraction
- Pure JavaScript implementation with Rust WASM optimization
- MIT License
- Basic documentation and examples
