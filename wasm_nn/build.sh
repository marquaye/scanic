#!/bin/sh
# Builds the three wasm_nn variants scanic ships. Run from anywhere:
#
#   sh wasm_nn/build.sh
#
# Outputs (inlined into wasm_blur/pkg/wasm_nn_<build>_base64.js by
# scripts/postprocess-wasm.mjs):
#   wasm_nn/target/wasm_nn_st_simd.wasm     single thread, simd128
#   wasm_nn/target/wasm_nn_st_relaxed.wasm  single thread, simd128 + relaxed SIMD
#   wasm_nn/target/wasm_nn_mt_relaxed.wasm  threads on shared memory, relaxed SIMD
#
# The threaded build needs a nightly toolchain (std must be rebuilt with
# atomics). It is pinned so CI and local builds produce the same module:
#   rustup toolchain install nightly-2026-12-21 --profile minimal \
#     --component rust-src --target wasm32-unknown-unknown
set -e

NIGHTLY="${WASM_NN_NIGHTLY:-nightly-2026-12-21}"
cd "$(dirname "$0")"

build_st() {
  # $1: variant name, $2: target features
  RUSTFLAGS="-C target-feature=$2" \
    cargo build --release --target wasm32-unknown-unknown --target-dir "target/$1"
  cp "target/$1/wasm32-unknown-unknown/release/wasm_nn.wasm" "target/wasm_nn_$1.wasm"
}

build_st st_simd +simd128
build_st st_relaxed +simd128,+relaxed-simd

# Shared imported memory: initial size comes from the importer (512 pages),
# capped at 4096 pages (256 MiB). The TLS and stack pointer globals are
# exported so each worker can set up its own stack and TLS block.
RUSTFLAGS="-C target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128,+relaxed-simd \
-C link-arg=--shared-memory -C link-arg=--import-memory -C link-arg=--max-memory=268435456 \
-C link-arg=--export=__stack_pointer -C link-arg=--export=__wasm_init_tls \
-C link-arg=--export=__tls_size -C link-arg=--export=__tls_align" \
  cargo "+$NIGHTLY" build -Z build-std=std,panic_abort --release \
  --target wasm32-unknown-unknown --target-dir target/mt_relaxed
cp target/mt_relaxed/wasm32-unknown-unknown/release/wasm_nn.wasm target/wasm_nn_mt_relaxed.wasm

ls -l target/wasm_nn_*.wasm
