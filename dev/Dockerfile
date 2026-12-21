FROM rust:1.92

# Install dependencies for wasm-pack
RUN apt-get update && apt-get install -y curl pkg-config libssl-dev

# Install wasm-pack using the binary installer (much faster and avoids compilation issues)
RUN curl https://rustwasm.github.io/wasm-pack/installer/init.sh -sSf | sh

# wasm_nn: the single thread builds use stable, the threaded build needs a
# pinned nightly with rust-src to rebuild std with atomics (see wasm_nn/build.sh).
RUN rustup target add wasm32-unknown-unknown \
 && rustup toolchain install nightly-2026-12-21 --profile minimal \
      --component rust-src --target wasm32-unknown-unknown

WORKDIR /code

CMD ["bash"]
