/**
 * Perspective warp in WASM (the wasm_warp crate).
 *
 * The module is compiled once. A warp on the calling thread gets a fresh
 * instance, so the memory it needs for a large photo is released when the warp
 * is done instead of staying with the page. Where Web Workers are available,
 * large warps are split into bands of output rows that a small pool of workers
 * warps in parallel (see warpWasmParallel).
 */
import warpBase64 from '../wasm_blur/pkg/wasm_warp_base64.js';
import { wasmBytesFromBase64 } from './edgeDetection.js';

let modulePromise = null;

/**
 * Compiles the warp module on first use.
 * @returns {Promise<WebAssembly.Module|null>} null when WASM is not available
 */
export function loadWarpModule() {
  if (!modulePromise) {
    // WebAssembly can be missing entirely (iOS Lockdown Mode, node --jitless).
    // Starting inside a promise turns any synchronous throw into a rejection.
    modulePromise = typeof WebAssembly === 'object'
      ? Promise.resolve().then(() => WebAssembly.compile(wasmBytesFromBase64(warpBase64))).catch(() => null)
      : Promise.resolve(null);
  }
  return modulePromise;
}

/**
 * Runs one kernel call on an instance and returns its output as a view into
 * the instance memory, or null if the memory could not grow.
 *
 * It refers to nothing outside its own body: the worker pool runs its source
 * text as well.
 *
 * job: src (RGBA, srcWidth px per row, first pixel at orgX, orgY), bounds
 * (inclusive, samples are clamped to them), inv (inverse matrix as 9 numbers,
 * row major), outWidth, row0 and rows (the band of output rows to produce),
 * folds (selects the exact f64 kernel).
 */
function runWarp(exports, job) {
  // Params struct of wasm_warp: 9 f64 (inverse matrix) then 12 i32, of which
  // the last 2 are padding, 120 bytes in all. The source starts at byte 128
  // and the output follows the source.
  const SRC_OFFSET = 128;
  const srcBytes = job.src.length;
  const dstBytes = job.outWidth * job.rows * 4;
  // 16 bytes of slack after the source: the kernel reads the right neighbour of
  // the last column with weight 0.
  const dstOffset = (SRC_OFFSET + srcBytes + 16 + 15) & ~15;
  const base = exports.reserve(dstOffset + dstBytes) >>> 0;
  if (!base) return null;

  const buffer = exports.memory.buffer;
  const b = job.bounds;
  new Float64Array(buffer, base, 9).set(job.inv);
  new Int32Array(buffer, base + 72, 12).set([
    job.srcWidth, b.minX, b.minY, b.maxX, b.maxY, job.outWidth, job.rows, job.row0, job.orgX, job.orgY, 0, 0
  ]);
  new Uint8Array(buffer, base + SRC_OFFSET, srcBytes).set(job.src);
  const kernel = job.folds ? exports.warp_f64 : exports.warp_f32;
  kernel(base, base + SRC_OFFSET, base + dstOffset);
  return new Uint8ClampedArray(buffer, base + dstOffset, dstBytes);
}

const flat = (inv) => [inv[0][0], inv[0][1], inv[0][2], inv[1][0], inv[1][1], inv[1][2], inv[2][0], inv[2][1], inv[2][2]];

/**
 * Warps an RGBA source region on the calling thread.
 *
 * @param {WebAssembly.Module} module from loadWarpModule()
 * @param {Uint8ClampedArray} src RGBA pixels of the region, srcWidth px per row,
 *   starting at (bounds.minX, bounds.minY)
 * @param {number} srcWidth
 * @param {{minX:number,minY:number,maxX:number,maxY:number}} bounds inclusive
 *   source bounds; sample positions are clamped to them
 * @param {number[][]} inv inverse perspective matrix (output to source)
 * @param {number} outWidth
 * @param {number} outHeight
 * @param {boolean} folds whether the mapping folds; selects the f64 kernel
 * @returns {Uint8ClampedArray|null} the RGBA output, outWidth * outHeight * 4
 *   bytes, as a view into the memory of a fresh instance (no copy). The view
 *   keeps that memory, including the copy of the source, alive: copy it if it
 *   is kept. null if the warp could not run.
 */
export function warpWasm(module, src, srcWidth, bounds, inv, outWidth, outHeight, folds) {
  try {
    return runWarp(new WebAssembly.Instance(module, {}).exports, {
      src, srcWidth, orgX: bounds.minX, orgY: bounds.minY, bounds, inv: flat(inv),
      outWidth, row0: 0, rows: outHeight, folds
    });
  } catch {
    // No instance (out of memory) or a trap in the kernel: the caller warps
    // in JS instead.
    return null;
  }
}

// Worker pool. Each worker keeps one instance whose memory grows to the
// largest band it has warped; the whole pool is terminated after POOL_IDLE_MS
// without work, which releases that memory.
const POOL_IDLE_MS = 10000;
const POOL_READY_TIMEOUT_MS = 3000;

const workerSource = `
const runWarp = ${runWarp.toString()};
let exports = null;
// Reads the pixels of an ImageBitmap band; the drawing and read back run on
// this worker, in parallel with the other bands.
function bitmapPixels(bitmap) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = false;
  try {
    ctx.drawImage(bitmap, 0, 0);
  } finally {
    bitmap.close();
  }
  return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
}
onmessage = (e) => {
  const d = e.data;
  if (d.module) {
    let ready = false;
    let draws = false;
    try {
      exports = new WebAssembly.Instance(d.module, {}).exports;
      ready = true;
      draws = typeof OffscreenCanvas === 'function' && !!new OffscreenCanvas(1, 1).getContext('2d');
    } catch (err) {
      // Reported below.
    }
    postMessage({ ready, draws });
    return;
  }
  let out = null;
  try {
    if (d.bitmap) d.src = bitmapPixels(d.bitmap);
    const view = runWarp(exports, d);
    if (view) out = new Uint8ClampedArray(view.buffer.slice(view.byteOffset, view.byteOffset + view.length));
  } catch (err) {
    out = null;
  }
  postMessage({ id: d.id, out }, out ? [out.buffer] : []);
};
`;

const nodeWorkerSource = `
const runWarp = ${runWarp.toString()};
import('node:worker_threads').then(({ parentPort }) => {
  let exports = null;
  parentPort.on('message', (d) => {
    if (d.module) {
      let ready = false;
      try {
        exports = new WebAssembly.Instance(d.module, {}).exports;
        ready = true;
      } catch {
        // Reported below.
      }
      parentPort.postMessage({ ready, draws: false });
      return;
    }
    let out = null;
    try {
      const view = runWarp(exports, d);
      if (view) out = new Uint8ClampedArray(view.buffer.slice(view.byteOffset, view.byteOffset + view.length));
    } catch {
      out = null;
    }
    parentPort.postMessage({ id: d.id, out }, out ? [out.buffer] : []);
  });
});
`;

let pool = null;
let poolDisabled = false;
// Startups in a row that timed out. A busy main thread can delay the first
// reply of the workers, so one timeout does not turn the pool off for the
// session; a few in a row do, so that large warps stop waiting for it.
let startupTimeouts = 0;
const MAX_STARTUP_TIMEOUTS = 3;
let nextJobId = 1;

function isBrowserLike() {
  return typeof window !== 'undefined' || typeof WorkerGlobalScope !== 'undefined';
}

function isNode() {
  return !isBrowserLike() && typeof globalThis.process?.versions?.node === 'string';
}

function poolSize() {
  const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 1;
  return Math.min(4, cores);
}

function terminatePool(p) {
  if (pool === p) pool = null;
  clearTimeout(p.idleTimer);
  p.workers.forEach((w) => w.terminate());
  // Anything still waiting gets null and falls back to the calling thread.
  p.pending.forEach((resolve) => resolve(null));
  p.pending.clear();
}

/**
 * Starts the idle countdown. Called whenever the pool has no job left; posting
 * a job stops it. Where the runtime has unref (Node style timers, Bun
 * workers), an idle pool does not keep the process alive.
 */
function armIdleTimer(p) {
  clearTimeout(p.idleTimer);
  if (pool !== p) return;
  p.idleTimer = setTimeout(() => terminatePool(p), POOL_IDLE_MS);
  p.idleTimer.unref?.();
  p.workers.forEach((w) => w.unref?.());
}

/** Hands a job its output, null if it failed. */
function settleJob(p, id, out) {
  const resolve = p.pending.get(id);
  if (!resolve) return;
  p.pending.delete(id);
  if (p.pending.size === 0) armIdleTimer(p);
  resolve(out);
}

/** Posts a job to a worker. Resolves to its RGBA output, or null if it failed. */
function postJob(p, worker, job, transfer) {
  return new Promise((resolve) => {
    if (pool !== p) {
      resolve(null);
      return;
    }
    clearTimeout(p.idleTimer);
    worker.ref?.();
    p.pending.set(job.id, resolve);
    try {
      worker.postMessage(job, transfer);
    } catch {
      // For example a DataCloneError. The bitmap was not transferred.
      job.bitmap?.close();
      settleJob(p, job.id, null);
    }
  });
}

function wrapNodeWorker(worker) {
  const adapter = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    postMessage: (data, transfer) => worker.postMessage(data, transfer),
    terminate: () => worker.terminate(),
    ref: () => worker.ref(),
    unref: () => worker.unref()
  };
  worker.on('message', (data) => adapter.onmessage?.({ data }));
  worker.on('error', (err) => adapter.onerror?.(err));
  worker.on('messageerror', (err) => adapter.onmessageerror?.(err));
  return adapter;
}

function wirePoolStartup(p, module, cleanup) {
  const onMessage = (e) => settleJob(p, e.data.id, e.data.out);
  const started = p.workers.map((w) => new Promise((resolve) => {
    w.onmessage = (e) => {
      w.onmessage = onMessage;
      if (e.data.draws !== true) p.draws = false;
      resolve(e.data.ready === true);
    };
    w.onerror = () => resolve(false);
    w.onmessageerror = () => resolve(false);
    w.postMessage({ module });
  }));
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), POOL_READY_TIMEOUT_MS);
    timer.unref?.();
  });
  // ok: true when every worker started, false when one failed, null when the
  // startup timed out.
  return Promise.race([Promise.all(started).then((all) => all.every(Boolean)), timeout])
    .catch(() => false)
    .then((ok) => {
      clearTimeout(timer);
      cleanup();
      if (ok !== true) {
        if (ok === false || ++startupTimeouts >= MAX_STARTUP_TIMEOUTS) poolDisabled = true;
        terminatePool(p);
        return false;
      }
      startupTimeouts = 0;
      // A worker that fails later takes the pool down; the warps waiting for
      // it then run on the calling thread.
      p.workers.forEach((w) => {
        w.onerror = () => terminatePool(p);
        w.onmessageerror = () => terminatePool(p);
      });
      armIdleTimer(p);
      return true;
    });
}

function createNodePool(module, size) {
  const p = { workers: [], pending: new Map(), idleTimer: null, ready: null, draws: false };
  const specifier = ['node', 'worker_threads'].join(':');
  p.ready = import(/* webpackIgnore: true */ /* @vite-ignore */ specifier)
    .then(({ Worker: NodeWorker }) => {
      for (let i = 0; i < size; i++) {
        p.workers.push(wrapNodeWorker(new NodeWorker(nodeWorkerSource, { eval: true })));
      }
      return wirePoolStartup(p, module, () => {});
    })
    .catch(() => {
      poolDisabled = true;
      terminatePool(p);
      return false;
    });
  return p;
}

function createPool(module) {
  const size = poolSize();
  if (size < 2) return null;
  if (isNode()) return createNodePool(module, size);
  if (
    typeof Worker !== 'function' ||
    typeof Blob !== 'function' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return null;
  }
  // draws: every worker can draw an ImageBitmap and read it back.
  const p = { workers: [], pending: new Map(), idleTimer: null, ready: null, draws: true };
  let url = null;
  try {
    url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
    for (let i = 0; i < size; i++) p.workers.push(new Worker(url));
  } catch {
    // For example a Content-Security-Policy without blob: workers.
    p.workers.forEach((w) => w.terminate());
    if (url) URL.revokeObjectURL(url);
    return null;
  }

  p.ready = wirePoolStartup(p, module, () => URL.revokeObjectURL(url));
  return p;
}

function getPool(module) {
  if (poolDisabled) return null;
  if (!pool) {
    pool = createPool(module);
    if (!pool) poolDisabled = true;
  }
  return pool;
}

/** Bounds of the source pixels that output rows [rowA, rowB) sample, or null. */
function bandSource(inv, outWidth, rowA, rowB, bounds) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const y of [rowA, rowB - 1]) {
    for (const x of [0, outWidth - 1]) {
      const w = inv[2][0] * x + inv[2][1] * y + inv[2][2];
      const sx = (inv[0][0] * x + inv[0][1] * y + inv[0][2]) / w;
      const sy = (inv[1][0] * x + inv[1][1] * y + inv[1][2]) / w;
      if (!Number.isFinite(sx) || !Number.isFinite(sy)) return null;
      minX = Math.min(minX, sx); maxX = Math.max(maxX, sx);
      minY = Math.min(minY, sy); maxY = Math.max(maxY, sy);
    }
  }
  // Without folding, a band of output rows maps onto the quad spanned by its
  // corners. The margin covers floating point error and the right and bottom
  // neighbours of the blend.
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  return {
    minX: clamp(Math.floor(minX) - 2, bounds.minX, bounds.maxX),
    minY: clamp(Math.floor(minY) - 2, bounds.minY, bounds.maxY),
    maxX: clamp(Math.ceil(maxX) + 2, bounds.minX, bounds.maxX),
    maxY: clamp(Math.ceil(maxY) + 2, bounds.minY, bounds.maxY)
  };
}

/** Copies the pixels inside `crop` out of the region buffer `src`. */
function copyCrop(src, srcWidth, bounds, crop) {
  const width = crop.maxX - crop.minX + 1;
  const height = crop.maxY - crop.minY + 1;
  const start = ((crop.minY - bounds.minY) * srcWidth + crop.minX - bounds.minX) * 4;
  if (width === srcWidth) return src.slice(start, start + width * height * 4);
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const from = start + y * srcWidth * 4;
    out.set(src.subarray(from, from + width * 4), y * width * 4);
  }
  return out;
}

/** Draws the `crop` part of a drawable image into an ImageBitmap, or returns null. */
function cropBitmap(image, crop) {
  const width = crop.maxX - crop.minX + 1;
  const height = crop.maxY - crop.minY + 1;
  try {
    const canvas = new OffscreenCanvas(width, height);
    // A CPU backed canvas: the worker reads the bitmap back right away.
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    // The copy is 1:1 on whole pixels, so smoothing changes nothing; turned
    // off, Chromium takes a faster path (about 10% on large photos).
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(image, crop.minX, crop.minY, width, height, 0, 0, width, height);
    return canvas.transferToImageBitmap();
  } catch {
    return null;
  }
}

/**
 * Warps on the worker pool, in one band of output rows per worker. Only for
 * mappings that do not fold. No SharedArrayBuffer (and so no cross origin
 * isolation) is needed: each worker gets the source pixels its band samples.
 *
 * `source` is either { pixels, width }, the RGBA pixels of the region
 * `bounds` (width px per row), or { image, read }, a drawable image and a
 * function that returns those pixels. A drawable image is drawn here one band
 * at a time and each worker reads its band back itself, which moves most of
 * the cost of reading a large photo off the calling thread.
 *
 * Other arguments as for warpWasm. `onBand(row0, rows, data)` is called once
 * per band as it arrives, with the band's RGBA pixels (outWidth * rows * 4
 * bytes, owned by the caller).
 * @returns {Promise<boolean>} false if the pool is not available or a band
 *   failed; the caller then warps on its own thread (bands already delivered
 *   are overwritten by that, later ones are dropped).
 */
export async function warpWasmParallel(module, source, bounds, inv, outWidth, outHeight, onBand) {
  // Set when a band fails. Bands that arrive after that are not delivered.
  let failed = false;
  const deliver = (row0, rows) => (out) => {
    if (!out) failed = true;
    if (failed) return;
    try {
      onBand(row0, rows, out);
    } catch {
      failed = true;
    }
  };
  try {
    const p = getPool(module);
    if (!p || !(await p.ready) || pool !== p) return false;

    // Two bands per worker: the last band, which no other work overlaps, is
    // then shorter.
    const bandCount = Math.min(p.workers.length * 2, outHeight);
    const bands = [];
    for (let i = 0, rowA = 0; i < bandCount; i++) {
      const rowB = Math.round((outHeight * (i + 1)) / bandCount);
      const crop = bandSource(inv, outWidth, rowA, rowB, bounds);
      if (!crop) return false;
      bands.push({ row0: rowA, rows: rowB - rowA, crop });
      rowA = rowB;
    }

    const drawBands = !!source.image && p.draws && typeof OffscreenCanvas === 'function';
    let pixels = source.pixels;
    let pixelsWidth = source.width;
    const invFlat = flat(inv);
    // Each band is posted as soon as it is ready, so the first workers start
    // while the later bands are still being prepared.
    const jobs = bands.map(({ row0, rows, crop }, i) => {
      const job = {
        id: nextJobId++, src: null, bitmap: null, srcWidth: crop.maxX - crop.minX + 1, orgX: crop.minX, orgY: crop.minY,
        bounds, inv: invFlat, outWidth, row0, rows, folds: false
      };
      if (drawBands) job.bitmap = cropBitmap(source.image, crop);
      if (!job.bitmap) {
        if (!pixels) {
          pixels = source.read();
          pixelsWidth = bounds.maxX - bounds.minX + 1;
        }
        job.src = copyCrop(pixels, pixelsWidth, bounds, crop);
      }
      return postJob(p, p.workers[i % p.workers.length], job, [job.bitmap || job.src.buffer]).then(deliver(row0, rows));
    });
    await Promise.all(jobs);
    return !failed;
  } catch {
    // For example source.read() threw. Bands still running are dropped.
    failed = true;
    return false;
  }
}
