# scanic-ml

Model weights for [scanic](https://github.com/marquaye/scanic)'s optional
machine learning document corner detector. You only need this if you use
`scanDocument(image, { detector: 'ml' })`, and even then usually not directly:
scanic downloads the file from a CDN on first use. The classical scanic detector
has no dependency on this package.

## What's in here

| file | size | what |
|---|---|---|
| `dist/doccornernet_lean.bin` | 1.74 MB | The weights of the corner detection model, a channel slimmed SimCC network ([DocCornerNet](https://github.com/mapo80/DocCornerNet-CoordClass)) |
| `MODEL_CARD.md` | | The model's input and output, accuracy, speed and provenance |
| `README.md` | | This file |

`doccornernet_lean.bin` is a flat array of little endian float32 values with
batch norm already folded into the convolutions, laid out for scanic's own
WebAssembly inference engine. It is not an ONNX or ORT model and cannot be
loaded by other runtimes. It is generated from the source ONNX model by
[`wasm_nn/tools/convert.py`](https://github.com/marquaye/scanic/blob/main/wasm_nn/tools/convert.py)
in the scanic repository.

The inference engine itself ships inside scanic, so this package contains no
wasm and no JavaScript.

## Usage

You generally don't import this package. Scanic fetches the weights at runtime
from jsDelivr, which mirrors npm:

```
https://cdn.jsdelivr.net/npm/scanic-ml@0.3.0/dist/doccornernet_lean.bin
```

```js
import { scanDocument } from 'scanic';

const result = await scanDocument(image, { detector: 'ml' });
// result.corners, result.score (P(document present))
```

### Self hosting

To work offline or without the CDN, install this package, serve
`dist/doccornernet_lean.bin` from your own origin and point scanic at the
folder:

```js
await scanDocument(image, {
  detector: 'ml',
  ml: { assetBaseUrl: '/assets/scanic-ml/' } // serves doccornernet_lean.bin
});
```

You can also give the full URL of the file with `ml.modelUrl`, or pass its
contents as a `Uint8Array` or `ArrayBuffer` with `ml.modelBytes`.

Use the scanic-ml version that matches your scanic release. A weights file of
the wrong size fails with an error that says so.

### Upgrading from scanic-ml 0.2 or older

Earlier versions shipped `doccornernet_lean.ort` with a custom ONNX Runtime
build (`ort-wasm-simd-threaded.wasm` and `ort-wasm-simd-threaded.mjs`). Scanic
no longer uses ONNX Runtime, so those files are gone. If you self host, replace
them with `doccornernet_lean.bin` from this version. If you installed
`onnxruntime-web` only for scanic, you can remove it.

## Threads

The engine runs on several threads (`min(cores, 4)`, at least 2) wherever they
work, and on 1 thread everywhere else. You do not have to set anything.

- **Node**: threads always work. They run on `worker_threads` and never keep the
  process alive.
- **Browsers**: threads need `SharedArrayBuffer`, so the page has to be
  [cross origin isolated](https://developer.mozilla.org/en-US/docs/Web/API/Window/crossOriginIsolated)
  (`Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp` or `credentialless`). They also
  need WebAssembly relaxed SIMD, so Safari runs on 1 thread.
- **Content Security Policy**: the workers start from a Blob URL, so a CSP has
  to allow `worker-src blob:`. Without it scanic still works, at single thread
  speed.

Results are bit identical at every thread count. To choose the count yourself,
pass `ml: { numThreads }` (1 to 8). See the
[ML detection guide](https://marquaye.github.io/scanic/guide/ml-detection#threads-advanced)
for details and timings.

## Reproducing the weights

From the scanic repository, with Python, `onnx` and `numpy` installed:

```bash
python wasm_nn/tools/convert.py
```

This reads `scripts/ml-spike/model/doccornernet_lean.onnx` and rewrites
`scanic-ml/dist/doccornernet_lean.bin`. For an unchanged model the file comes
out byte identical. See
[`wasm_nn/README.md`](https://github.com/marquaye/scanic/blob/main/wasm_nn/README.md)
for the layout.

See [`MODEL_CARD.md`](./MODEL_CARD.md) for the model's I/O contract, accuracy, and
provenance.
