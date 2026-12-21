# Model card: DocCornerNet LEAN (scanic ML detector)

A channel-slimmed **SimCC** document-corner detector (MobileNetV2 backbone +
mini-FPN + 1D coordinate-classification head), deployed for scanic on scanic's
own WebAssembly inference engine
([`wasm_nn`](https://github.com/marquaye/scanic/tree/main/wasm_nn)).

Source model + training provenance:
[`scripts/ml-spike/model/`](../scripts/ml-spike/model/) in the scanic repo
(architecture from [DocCornerNet-CoordClass](https://github.com/mapo80/DocCornerNet-CoordClass)).

## I/O contract

| | |
|---|---|
| **input** `image` | `[1, 224, 224, 3]` float32, **NHWC**, RGB, `x/255` then ImageNet mean/std (`mean=[0.485,0.456,0.406]`, `std=[0.229,0.224,0.225]`) |
| **output** `coords` | `[1, 8]` normalized `0–1`, order **TL, TR, BR, BL** (`x0,y0,x1,y1,x2,y2,x3,y3`) |
| **output** `score_logit` | `[1, 1]` → `sigmoid` = P(document present) |

scanic's `mlDetector` scales `coords` back into the original image dimensions and
exposes `sigmoid(score_logit)` as `result.score`. The engine takes the 224x224
RGBA pixels and does the normalization itself.

## Accuracy & cost

Measured on 200 ground-truth `dcd_test` images (err in px @224):

| model | median err | IoU vs GT | size | params |
|---|---|---|---|---|
| DocCornerNet V2 baseline | 2.9 px | 0.854 | 2.46 MB | 600K |
| **LEAN (this)** | **2.3 px** | **0.892** | 1.82 MB onnx / 1.74 MB weights | 456K |

## Deployment format

The package ships `dist/doccornernet_lean.bin`: 434,057 little endian float32
values (1,736,228 bytes) with batch norm folded into the convolutions and every
layer laid out the way the engine's kernels read it. It is generated from
`doccornernet_lean.onnx` by `wasm_nn/tools/convert.py`. The network itself is
the same LEAN model as before, in fp32, not smaller and not quantized; only the
file format and the runtime changed.

scanic-ml 0.2.0 and older shipped the model in ORT format
(`doccornernet_lean.ort`) together with a custom minimal ONNX Runtime Web build.
That format is no longer shipped, and scanic no longer uses ONNX Runtime.

## Runtime

The architecture is compiled into the engine; only the weights are loaded at
runtime. The engine comes in three builds of about 70 KB each, bundled inside
scanic's lazy ML chunk: plain SIMD (for engines without relaxed SIMD, such as
Safari), relaxed SIMD on one thread, and relaxed SIMD with threads on shared
memory. It needs WebAssembly SIMD.

- **Threads**: `min(cores, 4)`, at least 2, wherever shared memory works (a
  cross origin isolated page, or Node), 1 thread everywhere else. Results are
  bit identical at every thread count.
- **Relaxed and plain SIMD**: the relaxed builds use fused multiply add, so they
  differ from the plain SIMD build in the last bits. Corners (as a fraction of
  the image size) and the score agree to within 1e-4.
- **Against ONNX Runtime**: the corners match the results of the previous ONNX
  Runtime build to within 0.003 px.

Timings on an Intel Core Ultra 7 155H laptop. Inference is the model alone;
end to end is the whole `detectDocumentMl` call, including the canvas
preprocessing. Node numbers come from `npm run bench:detectors`, browser numbers
from a cross origin isolated Chromium page, after a warm-up call.

| | scanic engine | previous ONNX Runtime build |
|---|---|---|
| Inference, Chromium, 1 thread | about 4.1 ms | |
| Inference, Chromium, 4 threads | 1.4 to 1.7 ms | about 6 ms |
| End to end, Node, 1 thread | 4.8 to 6.4 ms | 12 to 16 ms |
| End to end, Node, 4 threads | 2.1 to 3.3 ms | about 9 ms |
| Cold start, Node (fetch, compile, first result) | 23 to 38 ms | 90 to 106 ms |

Absolute numbers vary by machine and load, so treat the comparison as the
signal, not the absolute ms.

**Do not INT8/fp16-quantize this model.** Post-training quantization *slowed* it
~2× in WASM (QDQ overhead on the SimCC head) for only a size drop. fp32 is the
right deployment format here. The size/latency wins came from architecture
slimming, not quantization.

## Why a dedicated engine

Stock `onnxruntime-web` is ~13 MB of wasm, at odds with scanic's small-library
goal. Alternatives were measured when the ML detector was first added:

- **tract** (pure-Rust ONNX): 4.1 MB wasm but **~10× slower** (104 ms), no
  XNNPACK/MLAS-class kernels.
- **WebGPU**: ~35× slower than WASM for this small op-heavy graph.
- **A custom minimal ONNX Runtime Web build** with only the ~18 operators this
  model needs: 1.5 MB of wasm (527 KB gzip) at stock speed. scanic used this up
  to scanic-ml 0.2.0.

The current engine runs only this one network, so it needs no graph
interpreter or operator registry, and its SIMD kernels cover just the layer
types this model uses. That makes it both much smaller than the ONNX Runtime build
(about 70 KB per build, bundled instead of downloaded) and faster on every
thread count measured.
