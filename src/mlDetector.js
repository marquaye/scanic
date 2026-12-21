/**
 * scanic: optional ML document-corner detector.
 *
 * This module is **never** imported by the classical pipeline. It is only
 * pulled in via a dynamic `import()` when `scanDocument(image, { detector:'ml' })`
 * is used, so classical-only users pay zero bytes for it.
 *
 * It runs a channel-slimmed SimCC model (DocCornerNet) on scanic's own
 * WebAssembly inference engine (nnEngine.js), which is part of this chunk and
 * loads the one engine build it needs from a sibling chunk. The engine runs on
 * min(cores, 4) threads wherever shared memory works (a cross-origin isolated
 * page, or Node) and on 1 thread everywhere else. Only the weights
 * (doccornernet_lean.bin, about 1.7 MB) are fetched from elsewhere, from the
 * companion `scanic-ml` package on a CDN by default.
 *
 * I/O contract (see scanic-ml/MODEL_CARD.md):
 *   input   [224,224,3] NHWC, RGB, x/255 then ImageNet norm (done inside the engine)
 *   output  coords normalized 0..1, order TL,TR,BR,BL (x0,y0,...,x3,y3),
 *           then the score logit; sigmoid = P(document present)
 */
import { MAX_USEFUL_THREADS, assertSupported, createEngine, resolveThreadCount } from './nnEngine.js';

const MODEL_SIZE = 224;
const ORDER = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'];
const WEIGHTS_FILE = 'doccornernet_lean.bin';

// scanic-ml version whose CDN-mirrored weights this build is validated against.
const ML_ASSETS_VERSION = '0.3.0';
const DEFAULT_ASSET_BASE_URL = `https://cdn.jsdelivr.net/npm/scanic-ml@${ML_ASSETS_VERSION}/dist/`;

// Engines are cached per weights URL and thread count so repeated scans reuse
// them. Each entry is { promise, engine }; engine is set once the promise resolves.
const engineCache = new Map();

const DEFAULT_MODEL_FETCH_TIMEOUT_MS = 30000;

function now() {
  return (typeof performance !== 'undefined' ? performance : Date).now();
}

async function fetchModelBytes(modelUrl, timeoutMs) {
  const canAbort = typeof AbortController !== 'undefined' && timeoutMs > 0;
  const controller = canAbort ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const response = await fetch(modelUrl, controller ? { signal: controller.signal } : undefined);
    if (!response.ok) {
      // Without this check an error page (404 HTML, CDN outage) would be handed
      // to the engine as weights.
      throw new Error(
        `scanic: failed to fetch the ML model from ${modelUrl} (HTTP ${response.status} ${response.statusText})`
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if (controller?.signal.aborted) {
      throw new Error(`scanic: timed out after ${timeoutMs}ms fetching the ML model from ${modelUrl}`, { cause: error });
    }
    if (error instanceof Error && error.message.startsWith('scanic:')) throw error;
    throw new Error(`scanic: failed to fetch the ML model from ${modelUrl} (${error?.message || error})`, { cause: error });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalizeBaseUrl(url) {
  return url.endsWith('/') ? url : `${url}/`;
}

function getEngineEntry(options) {
  const baseUrl = options.assetBaseUrl ? normalizeBaseUrl(options.assetBaseUrl) : DEFAULT_ASSET_BASE_URL;
  const modelUrl = options.modelUrl || `${baseUrl}${WEIGHTS_FILE}`;
  const requestedThreads = options.numThreads !== undefined
    ? options.numThreads
    : (options.threaded ? MAX_USEFUL_THREADS : undefined);
  // The key uses the count that will actually run, so a request that falls
  // back to 1 thread shares the single thread engine.
  const numThreads = resolveThreadCount(requestedThreads);
  const fetchTimeoutMs = options.modelFetchTimeoutMs !== undefined
    ? options.modelFetchTimeoutMs
    : DEFAULT_MODEL_FETCH_TIMEOUT_MS;

  const cacheKey = `${modelUrl}|${numThreads}`;
  const cached = engineCache.get(cacheKey);
  if (cached) return cached;

  // Checked before the download: without SIMD the weights would be fetched
  // for nothing on every call.
  assertSupported();

  // The engine is downloaded, compiled and started while the weights arrive.
  const weights = options.modelBytes || fetchModelBytes(modelUrl, fetchTimeoutMs);
  const entry = { promise: createEngine(weights, { numThreads }), engine: null };
  entry.promise.then(
    (engine) => {
      entry.engine = engine;
    },
    (error) => {
      // Allow a retry after a transient load failure. A permanent one (weights
      // of the wrong size) stays cached, so a scan loop does not download the
      // same wrong file again on every call.
      if (!error?.permanent && engineCache.get(cacheKey) === entry) engineCache.delete(cacheKey);
    }
  );
  engineCache.set(cacheKey, entry);
  return entry;
}

// Same as getImageSize in imageSource.js, kept local so this lazy chunk shares
// no module with index.js (a shared module would become an unshipped chunk).
// Intrinsic sizes come first: `<img>.width` is the rendered width and
// `<video>.width` the usually unset attribute.
function getImageDimensions(image) {
  if (!image) throw new Error('No image provided');
  const width = image.naturalWidth || image.videoWidth || image.displayWidth || image.width;
  const height = image.naturalHeight || image.videoHeight || image.displayHeight || image.height;
  if (!(width > 0 && height > 0)) {
    throw new Error(
      'scanic: the image has no pixels yet. Wait for an <img> to load, or for a <video> to fire loadedmetadata.'
    );
  }
  return { width, height };
}

// The 224x224 canvas is reused across calls. preprocess() draws and reads it
// back synchronously, so concurrent scans cannot interleave on it.
let modelCanvasContext = null;

function getModelCanvasContext() {
  if (modelCanvasContext) return modelCanvasContext;
  const useOffscreen = typeof OffscreenCanvas !== 'undefined';
  const canvas = useOffscreen
    ? new OffscreenCanvas(MODEL_SIZE, MODEL_SIZE)
    : document.createElement('canvas');
  if (!useOffscreen) {
    canvas.width = MODEL_SIZE;
    canvas.height = MODEL_SIZE;
  }
  modelCanvasContext = canvas.getContext('2d', { willReadFrequently: true });
  return modelCanvasContext;
}

/**
 * Draw the image into a 224x224 canvas and return its RGBA pixels. The engine
 * normalizes them itself. Uses OffscreenCanvas when available, falling back to
 * a DOM canvas. Same strategy the classical pipeline uses.
 */
function preprocess(image, width, height) {
  const useOffscreen = typeof OffscreenCanvas !== 'undefined';
  const ctx = getModelCanvasContext();
  // Every pixel is overwritten below, but a source with transparency would
  // otherwise blend over the previous call's frame.
  ctx.clearRect(0, 0, MODEL_SIZE, MODEL_SIZE);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'medium';

  // `data` must be the pixel array: a @napi-rs/canvas Canvas has a data() method.
  const isImageData =
    image && typeof image.width === 'number' && typeof image.height === 'number' && ArrayBuffer.isView(image.data);
  if (isImageData) {
    const tmp = useOffscreen
      ? new OffscreenCanvas(image.width, image.height)
      : document.createElement('canvas');
    if (!useOffscreen) {
      tmp.width = image.width;
      tmp.height = image.height;
    }
    tmp.getContext('2d').putImageData(image, 0, 0);
    ctx.drawImage(tmp, 0, 0, image.width, image.height, 0, 0, MODEL_SIZE, MODEL_SIZE);
  } else {
    ctx.drawImage(image, 0, 0, width, height, 0, 0, MODEL_SIZE, MODEL_SIZE);
  }

  return ctx.getImageData(0, 0, MODEL_SIZE, MODEL_SIZE).data;
}

function sigmoid(x) {
  return 1 / (1 + Math.exp(-x));
}

function decodeOutput(output, width, height) {
  for (let i = 0; i < 8; i++) {
    if (!Number.isFinite(output[i])) return null;
  }
  const corners = {};
  for (let i = 0; i < 4; i++) {
    corners[ORDER[i]] = { x: output[i * 2] * width, y: output[i * 2 + 1] * height };
  }
  return { corners, score: sigmoid(output[8]) };
}

/**
 * Run the ML corner detector on an image.
 *
 * @param {HTMLImageElement|HTMLCanvasElement|ImageData} image
 * @param {Object} [mlOptions] - `options.ml` forwarded from scanDocument.
 *   - assetBaseUrl  Base URL for the weights file doccornernet_lean.bin
 *                    (default: scanic-ml@0.3.0 on jsDelivr).
 *   - modelUrl      Explicit weights URL (overrides assetBaseUrl).
 *   - modelBytes    Weights bytes, Uint8Array or ArrayBuffer (skips the fetch).
 *   - modelFetchTimeoutMs  Abort the weights fetch after this many ms (default 30000; 0 disables).
 *   - threaded      Forces numThreads to 4. Rarely needed now that the default
 *                    already uses threads wherever they work.
 *   - numThreads    Inference thread count. Defaults to min(cores, 4), at least 2,
 *                    on a cross-origin isolated page or in Node, and to 1 where
 *                    threads cannot work. Values above 1 there run on 1 thread.
 *   - minScore      Minimum P(document) to report success (default 0.5).
 *   - wasmPaths     Deprecated and ignored: the engine is inlined in scanic.
 * @returns {Promise<{success, corners, confidence, score, timings, message}>}
 */
export async function detectDocumentMl(image, mlOptions = {}) {
  const timings = [];
  const { width, height } = getImageDimensions(image);

  const entry = getEngineEntry(mlOptions);
  // On the first scan the image is preprocessed while the engine loads, and
  // 'ML Session Load' is the time left to wait for the engine afterwards.
  // Later scans wake the worker threads first, so they are running by the
  // time inference starts.
  if (entry.engine) entry.engine.warm();

  let t0 = now();
  // `inputData` lets callers supply their own normalized [224,224,3] NHWC tensor
  // (also used by tests to exercise inference without a canvas backend).
  const pixels = mlOptions.inputData ? null : preprocess(image, width, height);
  const preprocessMs = now() - t0;

  t0 = now();
  const engine = entry.engine || (await entry.promise);
  timings.push({ step: 'ML Session Load', ms: (now() - t0).toFixed(2) });
  timings.push({ step: 'ML Preprocess', ms: preprocessMs.toFixed(2) });

  t0 = now();
  const output = pixels ? engine.runRgba(pixels) : engine.runInput(mlOptions.inputData);
  timings.push({ step: 'ML Inference', ms: (now() - t0).toFixed(2) });

  const decoded = decodeOutput(output, width, height);
  if (!decoded) {
    return { success: false, corners: null, confidence: null, score: null, message: 'ML model produced no coordinates', timings };
  }

  const minScore = mlOptions.minScore !== undefined ? mlOptions.minScore : 0.5;
  const success = decoded.score >= minScore;

  return {
    success,
    corners: decoded.corners,
    confidence: decoded.score,
    score: decoded.score,
    message: success ? 'Document detected (ml)' : 'No confident document (ml)',
    timings
  };
}

/**
 * Warm up the ML detector (compile the engine, fetch the weights, start the
 * worker threads) ahead of first use.
 * @param {Object} [mlOptions]
 */
export async function initializeMl(mlOptions = {}) {
  await getEngineEntry(mlOptions).promise;
}
