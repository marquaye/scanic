# wasm_nn

The inference engine behind scanic's ML corner detector. It runs one fixed
network, DocCornerNet LEAN (a MobileNetV2 style backbone with a small FPN and a
SimCC head), on a 224x224 image and returns the four document corners plus a
score. The model architecture is compiled into the module; only the weights are
loaded at runtime, from `scanic-ml/dist/doccornernet_lean.bin`.

The crate is a plain `cdylib` without wasm-bindgen. scanic inlines the built
modules as base64 (see `scripts/postprocess-wasm.mjs`) and drives them from
`src/nnEngine.js`.

## Builds

`build.sh` produces three variants of the same code:

| File in `target/`          | Features                        | Used when |
| -------------------------- | ------------------------------- | --------- |
| `wasm_nn_st_simd.wasm`     | simd128                         | the browser has no relaxed SIMD (Safari) |
| `wasm_nn_st_relaxed.wasm`  | simd128, relaxed SIMD           | relaxed SIMD is available but threads are not |
| `wasm_nn_mt_relaxed.wasm`  | atomics, simd128, relaxed SIMD  | the page is cross origin isolated, so threads are available |

The single thread builds use stable Rust and export their own memory. The
threaded build needs nightly, because std has to be rebuilt with atomics. It
imports a shared `env.memory` (512 pages initial, 4096 maximum) and exports
`__stack_pointer`, `__wasm_init_tls`, `__tls_size` and `__tls_align` so every
worker can set up its own stack and TLS block. The nightly is pinned in
`build.sh` and `dev/Dockerfile`; change both together.

```sh
sh wasm_nn/build.sh          # all three variants into wasm_nn/target/
node scripts/postprocess-wasm.mjs   # writes wasm_blur/pkg/wasm_nn_<build>_base64.js, one module per build
```

`npm run build:wasm` does both through Docker, together with the other wasm
modules.

Relaxed SIMD lets the engine use fused multiply add, so the relaxed builds and
the simd128 build differ slightly in the last bits. The relaxed builds agree
with each other exactly, at any thread count.

## Exports

| Export | Purpose |
| ------ | ------- |
| `weights_len() -> u32` | number of f32 values in the weight blob |
| `init() -> *mut f32` | allocates all buffers; copy the weight blob to the returned pointer |
| `input_ptr()` | 224x224x3 f32 NHWC input, already normalized with the ImageNet mean and std |
| `rgba_ptr()` | 224x224 RGBA bytes; `run_rgba()` normalizes them inside wasm |
| `run()`, `run_rgba()` | one forward pass |
| `output_ptr()` | 9 f32: corners x0, y0 .. x3, y3 in 0..1 (top left, top right, bottom right, bottom left), then the score logit |
| `set_threads(n)` | threads per job, the caller included; at most 8 |
| `worker_loop(tid)` | worker entry point, never returns; `tid` from 1 to n - 1 |
| `warm()` | wakes sleeping workers ahead of a run |
| `alloc_stack(bytes) -> top` | memory for a worker's stack or TLS block |

In the single thread builds `set_threads`, `worker_loop` and `warm` exist but
do nothing useful; leave the thread count at 1.

## Source layout

* `src/lib.rs`: buffers, the exports and the forward pass.
* `src/kernels.rs`: the SIMD kernels (1x1 conv as a 4x8 tiled GEMM, depthwise
  3x3, the stem conv, resizes, pooling).
* `src/par.rs`: the work sharing thread pool on shared memory.
* `src/layers.rs`: generated, the weight offsets and shapes of every layer.
* `tools/convert.py`: the converter that generates `layers.rs` and the weights.

## Weights

`doccornernet_lean.bin` is a flat little endian f32 array (434,057 values,
1,736,228 bytes). Batch norm is already folded into the convolutions. Layers
appear in graph order, each as weights then bias, at the offsets listed in
`src/layers.rs`. Weight layouts follow what the kernels read:

* 1x1 conv: panels of 8 output channels, each `[K][8]`; a channel count that
  ends in 4 gets a final `[K][4]` panel.
* depthwise 3x3: `[9][C]`.
* stem 3x3 conv: `[27][16]`, rows ordered by ky, kx, ci.
* 1d convs of the SimCC head: `[k][Cin][Cout]` in panels of 8 output channels.
* dense layers: `[in][out]`.
* the 224 SimCC bin centers.

## Regenerating the weights

The source model is `scripts/ml-spike/model/doccornernet_lean.onnx`. With
Python, numpy and onnx installed:

```sh
python wasm_nn/tools/convert.py
```

This rewrites `scanic-ml/dist/doccornernet_lean.bin` and `wasm_nn/src/layers.rs`.
For an unchanged model both come out byte identical. A retrained model with
the same architecture only changes the weights; an architecture change also
needs matching changes in `src/lib.rs`, which hard codes the block sequence.
