# ML detection (optional)

Scanic's default detector is the classical Canny and contour pipeline. It is
small, fast, and needs no extra dependencies, and it handles clean documents
well. On harder photos (cluttered backgrounds, low contrast, or strong
perspective) it can miss the document. For those cases you can switch to a neural
detector that is more robust, at the cost of a one time download of about 1.8 MB
the first time it runs.

::: tip It is opt in
You enable the ML detector per call with `detector: 'ml'`. If your app never
passes that option, none of the ML code or assets are loaded, so it adds nothing
to what your users download. Your default scanning path stays exactly as it is.
:::

## Installation

```bash
npm install scanic
```

There is no separate package to install. The model runs on scanic's own
WebAssembly inference engine, which is bundled inside scanic as lazy chunks.
A page loads the ML code and the one engine build it needs (about 77 to 100 KB,
29 to 37 KB gzipped) only the first time you call
`detector: 'ml'`. On that call scanic also fetches the model weights
(`doccornernet_lean.bin`, 1.74 MB) from a CDN. That is the only download, and
there is no wasm file to host.

## Basic usage

```js
import { scanDocument } from 'scanic';

const result = await scanDocument(image, { detector: 'ml' });

if (result.success) {
  console.log(result.corners); // { topLeft, topRight, bottomRight, bottomLeft }
  console.log(result.score);   // P(document present), 0 to 1
}
```

`extract` mode works the same way. The detected corners feed the same perspective
warp:

```js
const { output } = await scanDocument(image, { detector: 'ml', mode: 'extract' });
```

::: tip Using the UMD or `<script>` build
The UMD build (`require('scanic')` or a `<script>` tag) loads the ML code on
first use from `scanic-mlDetector.js` and one engine build,
`scanic-wasm_nn_<build>_base64.js`, which have to sit next to
`scanic.umd.cjs`. The npm package ships them side by side, so this works
without extra setup. If you copy `scanic.umd.cjs` somewhere else, copy
`scanic-mlDetector.js` and the three `scanic-wasm_nn_*_base64.js` files along
with it.
:::

## Warming up

The first ML scan loads the engine and the weights. To avoid that delay on the
first user action, warm it up ahead of time with the `Scanner` class:

```js
import { Scanner } from 'scanic';

const scanner = new Scanner({ detector: 'ml' });
await scanner.initialize();   // fetches the weights, compiles the engine, starts its threads
const result = await scanner.scan(image);
```

## Options

All ML options live under `options.ml`:

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `assetBaseUrl` | `string` | jsDelivr `scanic-ml` | Base URL that serves `doccornernet_lean.bin`. Set this to self host. |
| `modelUrl` | `string` | `${assetBaseUrl}doccornernet_lean.bin` | Explicit URL of the weights file. |
| `modelBytes` | `Uint8Array \| ArrayBuffer` | (none) | The contents of `doccornernet_lean.bin`, which skips the network request. |
| `modelFetchTimeoutMs` | `number` | `30000` | Abort the weights download after this many milliseconds. `0` disables the timeout. |
| `threaded` | `boolean` | `false` | Forces `numThreads: 4`. Rarely needed, see [Threads](#threads-advanced). |
| `numThreads` | `number` | `min(cores, 4)`, at least 2, where threads work, else `1` | Inference thread count, from 1 to 8. Values above 1 need a cross origin isolated page in browsers (see below). |
| `minScore` | `number` | `0.5` | Minimum P(document) for `success` to be `true`. |
| `wasmPaths` | `string` | (none) | Deprecated and ignored. The engine is bundled, so there is no wasm to locate. |

## Self hosting (offline or no CDN)

By default the weights come from
`https://cdn.jsdelivr.net/npm/scanic-ml@0.3.0/dist/`. If you cannot rely on the
CDN, install the companion [`scanic-ml`](https://www.npmjs.com/package/scanic-ml)
package (version 0.3.0), serve `dist/doccornernet_lean.bin` from your own origin,
and point scanic at the folder:

```js
await scanDocument(image, {
  detector: 'ml',
  ml: { assetBaseUrl: '/assets/scanic-ml/' }
});
```

Use `modelUrl` instead if the file lives at a different name or path, or pass
the bytes yourself with `modelBytes`.

::: warning Upgrading from an older scanic
Earlier releases ran on ONNX Runtime and loaded `doccornernet_lean.ort`,
`ort-wasm-simd-threaded.wasm` and `ort-wasm-simd-threaded.mjs`. Those files are
no longer used. If you self host, replace them with `doccornernet_lean.bin` from
scanic-ml 0.3.0. A weights file of the wrong size fails with an error that tells
you to use the file from the matching scanic-ml version. If you installed
`onnxruntime-web` only for scanic, you can remove it.
:::

## Browser support

The ML detector needs WebAssembly SIMD, which all current browsers support.
Where it is missing, the ML call throws and asks you to use
`detector: 'classical'`. Where the browser also supports relaxed SIMD (Chrome,
Edge, Firefox), scanic uses a build that takes advantage of it. Elsewhere, for
example in Safari, it uses a plain SIMD build. The two agree to within 0.0001 on
the score and on the corners measured as a fraction of the image size, in
practice far closer.

Like the classical detector, the engine compiles WebAssembly at runtime, so a
Content Security Policy has to allow it (`'wasm-unsafe-eval'` in `script-src`).

## Threads (advanced)

The engine runs on several threads wherever they are available. You do not have
to ask for this:

- **Cross origin isolated page, or Node**: `min(cores, 4)` threads, at least 2.
- **Anywhere else**: 1 thread. Threads need `SharedArrayBuffer`, which a browser
  only exposes to a
  [cross origin isolated](https://developer.mozilla.org/en-US/docs/Web/API/Window/crossOriginIsolated)
  page (`Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp` or `credentialless`). Without it
  the default stays at 1 rather than asking for threads that cannot start.
  Threads also need relaxed SIMD, so Safari runs on 1 thread.

In Node, threads always work. They run on `worker_threads` and never keep the
process alive.

In the browser the worker threads are started from a Blob URL. If your page sets
a Content Security Policy, it has to allow `worker-src blob:` for threads.
Without it scanic still works, at single thread speed and with the same results.

Results are bit identical at every thread count, so threads only change the
speed. Measured on an Intel Core Ultra 7 155H laptop, model inference in
Chromium takes about 4.1 ms on 1 thread and 1.4 to 1.7 ms on 4 threads (cross
origin isolated). In Node a full ML detection, including the image
preprocessing, takes about 6.5 ms on 1 thread and 3.3 ms on 4 threads.

Set `numThreads` yourself to override, for example to keep scanic off the other
cores in a busy app:

```js
await scanDocument(image, {
  detector: 'ml',
  ml: { numThreads: 1 }
});
```

Each thread count gets its own engine, so different calls in the same page can
use different counts. Asking for more than 1 thread where threads cannot work
runs on 1 thread.

Most apps do not need to touch this. Only reach for it if you already control the
response headers of the page hosting scanic (for example an internal tool or an
app you fully control the server for).

## Classical or ML: which to use

| | Classical (default) | ML (`detector: 'ml'`) |
| :--- | :--- | :--- |
| Extra download | none | 29 to 37 KB gzipped JS, then 1.74 MB of weights on first use |
| Dependencies | none | none. The engine is bundled, the weights come from a CDN |
| Detection time (Node, Core Ultra 7 155H) | about 9 ms | about 6.5 ms on 1 thread, 3.3 ms on 4 threads |
| Clean documents | excellent | excellent |
| Cluttered, low contrast, or skewed | can miss | more robust |

A good default is to run classical first and fall back to ML when the classical
result is missing or low confidence, or to use ML directly for camera scenes you
know are messy.

## How it stays small and fast

The ML detector is deliberately small. The model is a channel slimmed SimCC
network ([DocCornerNet](https://github.com/mapo80/DocCornerNet-CoordClass)) that
treats each corner coordinate as a 1D classification over pixel bins, then takes a
soft argmax. At 456K parameters it reaches a median error around 2 to 3 px,
sub pixel on clean documents, and is faster and smaller than the larger baseline
it replaced. All of this is plain fp32. Quantization was tried and made things
worse: INT8 roughly doubled WASM latency because the per operator overhead on such
a small model costs more than it saves.

The runtime is the part that is usually large. Stock `onnxruntime-web` ships 13 to
26 MB of WASM, which would dwarf scanic. When the ML detector was first added,
these options were measured:

| Approach | wasm size | latency (single thread) | result |
| :--- | :--- | :--- | :--- |
| stock onnxruntime-web | 13 MB | about 10 ms | too large |
| WebGPU backend | n/a | about 358 ms | 35x slower, per dispatch overhead on a small graph |
| tract (pure Rust ONNX to WASM) | 4.1 MB | about 104 ms | 10x slower, no MLAS class kernels |
| custom minimal ORT build | 1.5 MB | about 11 ms | used by earlier scanic releases |

Scanic now runs the model on its own engine instead
([`wasm_nn`](https://github.com/marquaye/scanic/tree/main/wasm_nn)). It runs only
this one network: the architecture is compiled into a small Rust WebAssembly
module, batch norm is folded into the convolutions ahead of time, and only the
weights are loaded at runtime. Each of its three builds (plain SIMD, relaxed
SIMD, and threaded) is about 70 KB, small enough to ship inside scanic's lazy
chunk. On the same laptop and in Chromium, inference with 4 threads went from
about 6 ms with the ONNX Runtime build to 1.4 to 1.7 ms, and a single thread
(about 4.1 ms) is now faster than ONNX Runtime was with 4. A cold start (fetch,
compile, first result) takes about 23 to 38 ms in Node, against 90 to 106 ms
before. The corners match the ONNX Runtime results to within 0.003 px.

The net effect for you: a single `npm install scanic`, nothing extra for users who
do not use ML, and about 1.8 MB of lazy downloads for users who do.
