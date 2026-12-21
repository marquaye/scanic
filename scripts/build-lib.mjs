// Two-pass library build.
//
// scanic's classical core must stay small, while the optional ML detector
// (lazy `import('./mlDetector.js')`, which inlines the WebAssembly inference
// engine) should work after a plain `npm install scanic` without costing
// classical users anything.
//
//   ES  - code splitting puts mlDetector.js and the engine in their own lazy
//         chunk (scanic-mlDetector.js), downloaded only on `detector: 'ml'`.
//         Each of the three engine builds gets a lazy chunk of its own
//         (scanic-wasm_nn_*_base64.js); the ML chunk imports only the one it runs.
//   UMD - cannot code split. The ML module is kept external instead, so the
//         UMD build loads the same ES chunk with import('./scanic-mlDetector.js'),
//         which resolves next to scanic.umd.cjs (Node require, or a script tag).
//         The ML chunk imports only its build chunks, which sit next to it, so
//         one copy serves both builds.
import { build } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const entry = path.resolve(root, 'src/index.js');
const isMlDetector = (id) => /(^|[\\/])mlDetector\.js$/.test(id);
const terserOptions = {
  compress: { drop_console: true, drop_debugger: true },
  // Keep the webpackIgnore magic comments on the lazy ML import (see
  // src/index.js) and on the Node worker_threads import (see src/nnEngine.js).
  format: { comments: /webpackIgnore:/ },
};

// Pass 1 - ES build, ML code in a lazy chunk.
await build({
  configFile: false,
  root,
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: 'hidden',
    minify: 'terser',
    terserOptions,
    lib: { entry, name: 'scanic', formats: ['es'] },
    rollupOptions: {
      output: {
        entryFileNames: 'scanic.js',
        chunkFileNames: 'scanic-[name].js',
      },
    },
  },
});

// Pass 2 - UMD build, ML code loaded from the ES chunk of pass 1.
await build({
  configFile: false,
  root,
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    sourcemap: 'hidden',
    minify: 'terser',
    terserOptions,
    lib: { entry, name: 'scanic', formats: ['umd'], fileName: () => 'scanic.umd.cjs' },
    rollupOptions: {
      external: isMlDetector,
      output: { paths: (id) => (isMlDetector(id) ? './scanic-mlDetector.js' : id) },
    },
  },
});
