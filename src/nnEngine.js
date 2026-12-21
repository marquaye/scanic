/**
 * scanic: WebAssembly inference engine for the ML corner detector.
 *
 * Imported only by mlDetector.js, so it lives in the lazy ML chunk and shares
 * no module with index.js.
 *
 * Three builds of the same engine exist, each inlined in its own module that
 * is imported only when that build runs, so a page downloads one of them:
 *   simd     single thread, simd128 only (engines without relaxed SIMD, such as Safari)
 *   relaxed  single thread, simd128 + relaxed SIMD
 *   mt       threaded on a shared memory, simd128 + relaxed SIMD
 *
 * createEngine() also takes the weights as a promise. The build is then
 * downloaded, compiled and instantiated, and worker threads are started,
 * while the weights are still on their way.
 *
 * The threaded build runs one instance per thread on one shared memory. Extra
 * threads are Web Workers (browser, needs a cross-origin isolated page) or
 * worker_threads (Node). Work is split into chunks that whichever threads are
 * running claim, so the engine is usable at once and never waits for a worker
 * to start.
 */

const MODEL_SIZE = 224;
const RGBA_LENGTH = MODEL_SIZE * MODEL_SIZE * 4;
const INPUT_LENGTH = MODEL_SIZE * MODEL_SIZE * 3;
const OUTPUT_LENGTH = 9;

/** Thread count used by default and by `threaded: true`. More is slower on this model. */
export const MAX_USEFUL_THREADS = 4;
/** The threaded build has scratch space for at most 8 threads. */
const MAX_THREADS = 8;

const WORKER_STACK_BYTES = 128 * 1024;
const WARM_UP_DELAY_MS = 15;

// Static specifiers, so bundlers turn each build into its own lazy chunk.
const BUILD_SOURCES = {
  simd: () => import('../wasm_blur/pkg/wasm_nn_st_simd_base64.js'),
  relaxed: () => import('../wasm_blur/pkg/wasm_nn_st_relaxed_base64.js'),
  mt: () => import('../wasm_blur/pkg/wasm_nn_mt_relaxed_base64.js')
};

// Smallest modules that use a simd128 op (i8x16.splat) and a relaxed SIMD op
// (f32x4.relaxed_madd). Both declare one function of type () -> v128.
const SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0,
  10, 8, 1, 6, 0, 65, 0, 253, 15, 11
]);
const RELAXED_SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0,
  10, 19, 1, 17, 0, 65, 0, 253, 15, 65, 0, 253, 15, 65, 0, 253, 15, 253, 133, 2, 11
]);

// Worker bodies. Each instantiates the threaded module on the shared memory,
// points its stack pointer and TLS block at the region the main thread
// reserved for it and enters the work loop, which never returns.
const WEB_WORKER_SOURCE = `
onmessage = (event) => {
  const { module, memory, tid, stackTop, tls } = event.data;
  const exports = new WebAssembly.Instance(module, { env: { memory } }).exports;
  exports.__stack_pointer.value = stackTop;
  exports.__wasm_init_tls(tls);
  exports.worker_loop(tid);
};
`;

// Dynamic import works in both CommonJS and --input-type=module eval scopes.
const NODE_WORKER_SOURCE = `
import('node:worker_threads').then(({ workerData }) => {
  const { module, memory, tid, stackTop, tls } = workerData;
  const exports = new WebAssembly.Instance(module, { env: { memory } }).exports;
  exports.__stack_pointer.value = stackTop;
  exports.__wasm_init_tls(tls);
  exports.worker_loop(tid);
});
`;


let simdSupport = null;
let relaxedSimdSupport = null;
let sharedMemorySupport = null;
let threadsUnavailableWarned = false;
let workerFailureWarned = false;
let webWorkerUrl = null;
let buildOverride = null;
const modulePromises = new Map();

function bytesFromBase64(base64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(base64);
  if (typeof atob === 'function') {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  return Uint8Array.from(globalThis.Buffer.from(base64, 'base64'));
}

function validates(bytes) {
  try {
    return typeof WebAssembly === 'object' && WebAssembly.validate(bytes);
  } catch {
    return false;
  }
}

function hasSimd() {
  if (simdSupport === null) simdSupport = validates(SIMD_PROBE);
  return simdSupport;
}

function hasRelaxedSimd() {
  if (relaxedSimdSupport === null) relaxedSimdSupport = validates(RELAXED_SIMD_PROBE);
  return relaxedSimdSupport;
}

// A window (also jsdom) or a worker scope counts as a browser: threads then
// need Web Workers and a cross-origin isolated page, as in a real browser.
function isBrowserLike() {
  return typeof window !== 'undefined' || typeof WorkerGlobalScope !== 'undefined';
}

function isNode() {
  return !isBrowserLike() && typeof globalThis.process?.versions?.node === 'string';
}

function canCreateSharedMemory() {
  try {
    new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    return true;
  } catch {
    return false;
  }
}

function sharedMemoryUsable() {
  if (typeof SharedArrayBuffer === 'undefined') return false;
  if (isBrowserLike()) {
    if (globalThis.crossOriginIsolated !== true || typeof Worker !== 'function') return false;
  } else if (!isNode()) {
    return false;
  }
  // Checked on every scan; the probe allocates, so its answer is kept.
  if (sharedMemorySupport === null) sharedMemorySupport = canCreateSharedMemory();
  return sharedMemorySupport;
}

/**
 * Whether the threaded build can run here: shared memory, a way to start
 * threads, and relaxed SIMD (the threaded build uses it).
 * @returns {boolean}
 */
export function threadsSupported() {
  return buildOverride === null && hasRelaxedSimd() && sharedMemoryUsable();
}

/**
 * Default thread count: min(cores, 4) with a floor of 2 where threads work, 1 elsewhere.
 * @returns {number}
 */
export function defaultThreadCount() {
  if (!threadsSupported()) return 1;
  const cores = globalThis.navigator?.hardwareConcurrency || MAX_USEFUL_THREADS;
  return Math.max(2, Math.min(cores, MAX_USEFUL_THREADS));
}

/**
 * Turns a requested thread count into the one that will run. A count above 1
 * where threads cannot work becomes 1. Development builds also log one
 * console.warn per page; the published bundles strip console output.
 * @param {number} [requested] undefined picks the default
 * @returns {number}
 */
export function resolveThreadCount(requested) {
  if (requested === undefined || requested === null) return defaultThreadCount();
  const count = Math.min(MAX_THREADS, Math.max(1, Math.floor(Number(requested)) || 1));
  if (count > 1 && !threadsSupported()) {
    if (!threadsUnavailableWarned && buildOverride === null) {
      threadsUnavailableWarned = true;
      console.warn(
        `scanic: ML inference runs on 1 thread instead of ${count}. Threads need SharedArrayBuffer ` +
          '(in a browser, a cross-origin isolated page served with COOP/COEP headers), Web Workers ' +
          'and WebAssembly relaxed SIMD.'
      );
    }
    return 1;
  }
  return count;
}

/**
 * Throws when the ML engine cannot run here at all (no WebAssembly SIMD).
 * Cheap and synchronous, so callers can check before downloading weights.
 * The error has `permanent: true`, since retrying cannot help.
 */
export function assertSupported() {
  if (hasSimd()) return;
  const error = new Error(
    'scanic: the ML detector needs WebAssembly SIMD, which this browser or runtime does not support. ' +
      "Use detector: 'classical' here."
  );
  error.permanent = true;
  throw error;
}

function pickBuild(threads) {
  assertSupported();
  if (buildOverride) return buildOverride;
  if (threads > 1) return 'mt';
  return hasRelaxedSimd() ? 'relaxed' : 'simd';
}

function compileBuild(build) {
  if (!modulePromises.has(build)) {
    const promise = BUILD_SOURCES[build]().then(({ default: base64 }) => WebAssembly.compile(bytesFromBase64(base64)));
    promise.catch(() => modulePromises.delete(build));
    modulePromises.set(build, promise);
  }
  return modulePromises.get(build);
}

function toBytes(weights) {
  if (weights instanceof ArrayBuffer) return new Uint8Array(weights);
  if (ArrayBuffer.isView(weights)) return new Uint8Array(weights.buffer, weights.byteOffset, weights.byteLength);
  throw new Error('scanic: ML weights must be a Uint8Array or an ArrayBuffer.');
}

// Copies the weights to `pointer`, the buffer exports.init() allocated for them.
function copyWeights(exports, getBuffer, pointer, weights) {
  const weightBytes = toBytes(weights);
  const expected = exports.weights_len() * 4;
  if (weightBytes.byteLength !== expected) {
    const error = new Error(
      `scanic: the ML weights have ${weightBytes.byteLength} bytes, expected ${expected}. ` +
        'Use doccornernet_lean.bin from the scanic-ml version that matches this scanic release.'
    );
    // Fetching the same file again gives the same bytes.
    error.permanent = true;
    throw error;
  }
  new Uint8Array(getBuffer(), pointer, expected).set(weightBytes);
}

function wrapEngine(exports, getBuffer, threads, build, workers) {
  const read = () => Float32Array.from(new Float32Array(getBuffer(), exports.output_ptr(), OUTPUT_LENGTH));
  const warm = threads > 1 ? () => exports.warm() : () => {};
  return {
    threads,
    build,
    /** Wakes sleeping worker threads; call a little ahead of a run. */
    warm,
    /**
     * Runs the model on 224x224 RGBA pixels (normalized inside the engine).
     * @param {Uint8ClampedArray|Uint8Array} rgba
     * @returns {Float32Array} x0,y0,...,x3,y3 (TL,TR,BR,BL, 0..1) then the score logit
     */
    runRgba(rgba) {
      if (rgba.length !== RGBA_LENGTH) throw new Error(`scanic: expected ${RGBA_LENGTH} RGBA bytes, got ${rgba.length}`);
      warm();
      new Uint8Array(getBuffer(), exports.rgba_ptr(), RGBA_LENGTH).set(rgba);
      exports.run_rgba();
      return read();
    },
    /**
     * Runs the model on a normalized [224,224,3] NHWC float tensor.
     * @param {Float32Array} input
     * @returns {Float32Array} same layout as runRgba
     */
    runInput(input) {
      if (input.length !== INPUT_LENGTH) throw new Error(`scanic: expected ${INPUT_LENGTH} input floats, got ${input.length}`);
      warm();
      new Float32Array(getBuffer(), exports.input_ptr(), INPUT_LENGTH).set(input);
      exports.run();
      return read();
    },
    /** Stops the worker threads. The engine must not be used afterwards. */
    close() {
      for (const worker of workers) worker.terminate();
      workers.length = 0;
    }
  };
}

// While the weights are still on their way, runs the model once on the zeroed
// buffers. The first run of fresh code is slow (about 12 ms against 2 to 4 ms
// later), because V8 starts on a baseline tier and optimizes the hot functions
// in the background. Doing that run here takes it off the first scan. It only
// starts when the weights are still missing a moment later: weights that come
// from a cache arrive about then, and the run would only delay them.
async function warmUpWhileWaiting(exports, weightsReady, weightsState) {
  if (weightsState.settled) return;
  let timer;
  await Promise.race([
    weightsReady.catch(() => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, WARM_UP_DELAY_MS);
    })
  ]);
  clearTimeout(timer);
  if (!weightsState.settled) exports.run_rgba();
}

async function createSingleThreadEngine(build, weightsReady, weightsState) {
  const module = await compileBuild(build);
  const instance = await WebAssembly.instantiate(module, {});
  const { exports } = instance;
  const getBuffer = () => exports.memory.buffer;
  const pointer = exports.init();
  await warmUpWhileWaiting(exports, weightsReady, weightsState);
  copyWeights(exports, getBuffer, pointer, await weightsReady);
  return wrapEngine(exports, getBuffer, 1, build, []);
}

function warnWorkerFailure(error) {
  if (workerFailureWarned) return;
  workerFailureWarned = true;
  console.warn(`scanic: an ML worker thread failed to start; inference continues on fewer threads. (${error?.message || error})`);
}

function startWebWorker(data) {
  if (!webWorkerUrl) {
    webWorkerUrl = URL.createObjectURL(new Blob([WEB_WORKER_SOURCE], { type: 'text/javascript' }));
  }
  const worker = new Worker(webWorkerUrl);
  worker.onerror = (event) => warnWorkerFailure(event?.message || 'worker error');
  worker.onmessageerror = () => warnWorkerFailure('the worker could not receive the module');
  worker.postMessage(data);
  return worker;
}

async function nodeWorkerFactory() {
  // Built at run time so bundlers cannot resolve it: this chunk must stay
  // bundleable for browsers. The magic comments cover bundlers that look anyway.
  const specifier = ['node', 'worker_threads'].join(':');
  const { Worker: NodeWorker } = await import(/* webpackIgnore: true */ /* @vite-ignore */ specifier);
  return (data) => {
    const worker = new NodeWorker(NODE_WORKER_SOURCE, { eval: true, workerData: data });
    worker.on('error', warnWorkerFailure);
    // Workers sit in the work loop forever; they must not keep the process alive.
    worker.unref();
    return worker;
  };
}

async function createThreadedEngine(weightsReady, weightsState, threads) {
  const module = await compileBuild('mt');
  let memory;
  let exports;
  try {
    // A shared memory reserves its maximum up front, which can fail on
    // devices with little address space. One thread then still works.
    // dlmalloc grows the heap starting at initial, so keeping initial close to
    // the module's minimum (17 pages) avoids ~30 MiB of unused pages.
    memory = new WebAssembly.Memory({ initial: 20, maximum: 4096, shared: true });
    ({ exports } = await WebAssembly.instantiate(module, { env: { memory } }));
  } catch (error) {
    const wrapped = new Error(`scanic: could not create the shared ML memory (${error?.message || error})`, { cause: error });
    wrapped.workersUnavailable = true;
    throw wrapped;
  }
  const getBuffer = () => memory.buffer;
  const pointer = exports.init();

  const tlsSize = exports.__tls_size.value;
  const tlsAlign = Math.max(16, exports.__tls_align.value);
  const workers = [];
  try {
    const startWorker = isNode() ? await nodeWorkerFactory() : startWebWorker;
    for (let tid = 1; tid < threads; tid++) {
      const stackTop = exports.alloc_stack(WORKER_STACK_BYTES);
      const tlsTop = exports.alloc_stack(tlsSize + 2 * tlsAlign);
      // alloc_stack returns a 16 aligned end; rounding down from here stays inside the block.
      const tls = (tlsTop - tlsSize - 1) & ~(tlsAlign - 1);
      workers.push(startWorker({ module, memory, tid, stackTop, tls }));
    }
  } catch (error) {
    for (const worker of workers) worker.terminate();
    const wrapped = new Error(`scanic: could not start ML worker threads (${error?.message || error})`, { cause: error });
    wrapped.workersUnavailable = true;
    throw wrapped;
  }
  exports.set_threads(threads);
  // The workers boot while the weights arrive. They only read the weights
  // during a run, which starts after this copy.
  try {
    await warmUpWhileWaiting(exports, weightsReady, weightsState);
    copyWeights(exports, getBuffer, pointer, await weightsReady);
  } catch (error) {
    for (const worker of workers) worker.terminate();
    throw error;
  }
  return wrapEngine(exports, getBuffer, threads, 'mt', workers);
}

/**
 * Creates an inference engine with its own memory and the given weights.
 *
 * The weights may be a promise (a fetch in flight): the engine is then
 * prepared while they arrive.
 *
 * @param {Uint8Array|ArrayBuffer|Promise<Uint8Array|ArrayBuffer>} weights doccornernet_lean.bin (little endian f32)
 * @param {{ numThreads?: number }} [options] numThreads as from resolveThreadCount()
 * @returns {Promise<{threads:number, build:string, warm:Function, runRgba:Function, runInput:Function, close:Function}>}
 */
export async function createEngine(weights, { numThreads = 1 } = {}) {
  const weightsReady = Promise.resolve(weights);
  // Also keeps a failed fetch from being reported as unhandled when the
  // engine fails first; the weights are awaited again later.
  const weightsState = { settled: false };
  const settle = () => {
    weightsState.settled = true;
  };
  weightsReady.then(settle, settle);
  const threads = buildOverride ? 1 : Math.min(MAX_THREADS, Math.max(1, Math.floor(numThreads) || 1));
  const build = pickBuild(threads);
  if (build !== 'mt') return createSingleThreadEngine(build, weightsReady, weightsState);
  try {
    return await createThreadedEngine(weightsReady, weightsState, threads);
  } catch (error) {
    if (!error?.workersUnavailable) throw error;
    // Typically a Content Security Policy without `worker-src blob:`.
    console.warn(`${error.message}. Falling back to 1 thread.`);
    return createSingleThreadEngine('relaxed', weightsReady, weightsState);
  }
}

/**
 * Test hook: force a single thread build ('simd' or 'relaxed'), or null for
 * automatic selection. Not part of the public API.
 * @param {'simd'|'relaxed'|null} build
 */
export function __setBuildOverrideForTesting(build) {
  buildOverride = build || null;
}
