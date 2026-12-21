/**
 * Pure JavaScript implementation of edge detection algorithms
 * Inspired by OpenCV's Canny edge detector
 */

import init, {
  blur as wasmBlur,
  find_contours as wasmFindContours,
  dilate as wasmDilate,
  non_maximum_suppression as wasmMaximumSuppression,
  canny_edge_detector_full as wasmFullCanny,
  hysteresis_thresholding as wasmHysteresis,
  gradient_magnitude_histogram as wasmGradientHistogram,
  rgba_to_grayscale as wasmRgbaToGrayscale,
  CannyFrame as WasmCannyFrame
} from '../wasm_blur/pkg/wasm_blur.js';
import wasmBase64 from '../wasm_blur/pkg/wasm_blur_bg_base64.js';

// Initialize the wasm module
let wasmReadyPromise = null;
let hasLoggedFullCannyFallback = false;
let wasmSupportCache = null;
// Set once instantiation resolves, so synchronous callers can tell whether the
// WASM exports are usable without awaiting.
let wasmInstance = null;

/**
 * Decodes the inlined base64 WASM into bytes, in both browser and Node runtimes.
 * @param {string} base64
 * @returns {Uint8Array}
 */
export function wasmBytesFromBase64(base64) {
  if (typeof atob === 'function') {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  // Node runtimes without a global atob.
  return Uint8Array.from(Buffer.from(base64, 'base64'));
}

/**
 * Statically checks whether the current engine is new enough to run scanic's
 * compiled WASM without crashing.
 *
 * Older engines (notably Electron 13 / Chromium 91, V8 9.1) *hard-crash the
 * process* while compiling this wasm-bindgen + SIMD128 module, instead of
 * throwing a catchable error. The abort happens during instantiation, so a
 * surrounding try/catch cannot recover from it; the only safe option is to never
 * start it on such engines and use the pure-JS path instead.
 *
 * We use `WebAssembly.validate()`, a static check that never instantiates and
 * never crashes, to probe two proposals:
 *   - SIMD128: the module genuinely requires it.
 *   - reference-types: the module does not strictly need this, but support for
 *     it is a reliable proxy for "Chromium >= 96 / a modern V8". Every engine
 *     old enough to crash on this module also lacks reference-types, so gating
 *     on it cleanly excludes the crash-prone runtimes while keeping WASM enabled
 *     everywhere it is safe.
 * @returns {boolean}
 */
function wasmModuleSupported() {
  if (wasmSupportCache !== null) return wasmSupportCache;

  let supported = false;
  if (typeof WebAssembly === 'object' && typeof WebAssembly.validate === 'function') {
    // Canonical wasm-feature-detect probe modules.
    const simd = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
    const referenceTypes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 111, 3, 2, 1, 0, 10, 6, 1, 4, 0, 208, 111, 11]);
    try {
      supported = WebAssembly.validate(simd) && WebAssembly.validate(referenceTypes);
    } catch {
      supported = false;
    }
  }

  wasmSupportCache = supported;
  return supported;
}

async function initializeWasmInternal() {
  // Bail out before instantiation on engines that can't run this module. On
  // some of them (e.g. Electron 13 / Chromium 91) a failed instantiation is a
  // native renderer crash rather than a catchable exception, so the only safe
  // option is to never start it. Callers then use the pure-JS path.
  if (!wasmModuleSupported()) {
    throw new Error('scanic: WebAssembly features required by the WASM module (reference-types, SIMD) are unavailable in this engine; using the JavaScript fallback.');
  }

  // Instantiate from the inlined bytes rather than wasm-bindgen's default
  // fetch(new URL('…wasm', import.meta.url)) path. That default breaks under
  // downstream bundlers (e.g. Vite rewrites the inlined data: URL into a bad
  // relative request, so the fetch fails) and also works seamlessly in Node.
  // See https://github.com/marquaye/scanic/issues/7.
  return await init({ module_or_path: wasmBytesFromBase64(wasmBase64) });
}

/**
 * Initializes the WASM module if not already initialized
 * @returns {Promise}
 */
export function initializeWasm() {
  if (!wasmReadyPromise) {
    wasmReadyPromise = initializeWasmInternal()
      .then((instance) => {
        wasmInstance = instance ?? true;
        return instance;
      })
      .catch((error) => {
        wasmReadyPromise = null;
        throw error;
      });
  }
  return wasmReadyPromise;
}

/**
 * Runs Suzuki border following inside WASM, if the module is already loaded.
 *
 * Deliberately synchronous and non-initializing: contour detection sits in the
 * middle of a hot pass that has already awaited WASM for the Canny stage, so a
 * miss here just means the caller uses its JS implementation for this call
 * instead of introducing another await.
 *
 * @param {Uint8ClampedArray} edges - Binary edge image
 * @param {number} width
 * @param {number} height
 * @param {number} minPoints - Minimum points a simplified contour must keep
 * @param {number} [minArea=-Infinity] - Only contours with area >= minArea are
 *   returned (same area and comparison as the JS filter)
 * @returns {Int32Array|null} Flat contour encoding, or null when unavailable
 */
export function findContoursWasm(edges, width, height, minPoints, minArea = -Infinity) {
  if (!wasmInstance) return null;
  try {
    return wasmFindContours(edges, width, height, minPoints, minArea);
  } catch {
    return null;
  }
}

/**
 * Converts ImageData to grayscale (separate from blur for consistency with jscanify)
 * @param {ImageData} imageData - Original image data
 * @returns {Uint8ClampedArray} Grayscale image data (1 channel)
 */
export function convertToGrayscale(imageData) {
  return rgbaToGrayscale(imageData.data);
}

/**
 * Applies Gaussian blur to a grayscale image (matching jscanify's approach)
 * @param {Uint8ClampedArray} grayscale - Grayscale image data
 * @param {number} width - Image width
 * @param {number} height - Image height
 * @param {number} kernelSize - Kernel size (should be 5 to match jscanify)
 * @param {number} sigma - Gaussian sigma parameter
 * @returns {Uint8ClampedArray} Blurred grayscale image data
 */
export function gaussianBlurGrayscale(grayscale, width, height, kernelSize = 5, sigma = 0) {
  // If sigma is 0, calculate it from kernel size (OpenCV default)
  if (sigma === 0) {
    sigma = 0.3 * ((kernelSize - 1) * 0.5 - 1) + 0.8;
  }
  
  const halfKernel = Math.floor(kernelSize / 2);
  
  // Create and normalize Gaussian kernel once
  const kernel = createGaussianKernel(kernelSize, sigma);
  
  // Preallocate arrays
  const tempArray = new Uint8ClampedArray(width * height);
  const blurred = new Uint8ClampedArray(width * height);
  
  // Horizontal pass - process rows in a single loop to improve cache locality
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    
    for (let x = 0; x < width; x++) {
      let sum = 0;
      
      // Apply kernel horizontally with bounds checking
      for (let k = -halfKernel; k <= halfKernel; k++) {
        const xOffset = Math.min(width - 1, Math.max(0, x + k));
        sum += grayscale[rowOffset + xOffset] * kernel[halfKernel + k];
      }
      
      tempArray[rowOffset + x] = sum;
    }
  }
  
  // Vertical pass - process columns with better memory access pattern
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      let sum = 0;
      
      // Apply kernel vertically with bounds checking
      for (let k = -halfKernel; k <= halfKernel; k++) {
        const yOffset = Math.min(height - 1, Math.max(0, y + k));
        sum += tempArray[yOffset * width + x] * kernel[halfKernel + k];
      }
      
      blurred[y * width + x] = Math.round(sum);
    }
  }
  
  return blurred;
}

/**
 * Creates a 1D Gaussian kernel
 * @param {number} size - Kernel size (odd number)
 * @param {number} sigma - Gaussian sigma parameter
 * @returns {Float32Array} Gaussian kernel
 */
function createGaussianKernel(size, sigma) {
  const kernel = new Float32Array(size);
  const halfSize = Math.floor(size / 2);
  
  let sum = 0;
  for (let i = 0; i < size; i++) {
    const x = i - halfSize;
    // Gaussian function: (1/(sigma*sqrt(2*PI))) * e^(-(x^2)/(2*sigma^2))
    kernel[i] = Math.exp(-(x * x) / (2 * sigma * sigma));
    sum += kernel[i];
  }
  
  // Normalize kernel
  for (let i = 0; i < size; i++) {
    kernel[i] /= sum;
  }
  
  return kernel;
}

/**
 * Calculates the gradients (dx, dy) using Sobel operators
 * @param {Uint8ClampedArray} blurred - Blurred grayscale image
 * @param {number} width - Image width
 * @param {number} height - Image height
 * @returns {{dx: Int16Array, dy: Int16Array}} Object containing gradient arrays
 */
function calculateGradients(blurred, width, height) {
  // Use Int16Array to store gradients, allowing negative values
  const dx = new Int16Array(width * height);
  const dy = new Int16Array(width * height);
  
  // Find gradients by unrolling the Sobel operator loops
  for (let y = 1; y < height - 1; y++) {
    const rowOffset = y * width;
    const prevRowOffset = (y - 1) * width;
    const nextRowOffset = (y + 1) * width;

    for (let x = 1; x < width - 1; x++) {
      const currentIdx = rowOffset + x;

      // Get neighborhood pixels
      const p0 = blurred[prevRowOffset + x - 1];
      const p1 = blurred[prevRowOffset + x];
      const p2 = blurred[prevRowOffset + x + 1];
      const p3 = blurred[rowOffset + x - 1];
      const p5 = blurred[rowOffset + x + 1];
      const p6 = blurred[nextRowOffset + x - 1];
      const p7 = blurred[nextRowOffset + x];
      const p8 = blurred[nextRowOffset + x + 1];
      
      // Calculate Sobel gradients
      const gx = (p2 - p0) + 2 * (p5 - p3) + (p8 - p6);
      const gy = (p6 + 2 * p7 + p8) - (p0 + 2 * p1 + p2);
      
      dx[currentIdx] = gx;
      dy[currentIdx] = gy;
    }
  }
  
  return { dx, dy };
}


/**
 * Applies non-maximum suppression to the gradient magnitude
 * @param {Int16Array} dx - Gradient in x-direction
 * @param {Int16Array} dy - Gradient in y-direction
 * @param {number} width - Image width
 * @param {number} height - Image height
 * @param {boolean} L2gradient - Whether to use L2 norm for magnitude
 * @returns {Float32Array} Suppressed magnitude (using Float32 for precision)
 */
function nonMaximumSuppression(dx, dy, width, height, L2gradient) {
  // Use Float32Array for magnitude to preserve precision before thresholding
  const magnitude = new Float32Array(width * height);
  const suppressed = new Float32Array(width * height);
  
  // Calculate magnitude for all pixels first
  for (let i = 0; i < dx.length; i++) {
    const gx = dx[i];
    const gy = dy[i];
    if (L2gradient) {
      magnitude[i] = Math.sqrt(gx * gx + gy * gy);
    } else {
      magnitude[i] = Math.abs(gx) + Math.abs(gy); // L1 norm
    }
  }
  
  // Perform non-maximum suppression
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      const mag = magnitude[idx];
      
      // Skip pixels with zero magnitude
      if (mag === 0) {
        suppressed[idx] = 0;
        continue;
      }
      
      const gx = dx[idx];
      const gy = dy[idx];
      
      let neighbor1 = 0, neighbor2 = 0;
      
      // Determine neighbors based on gradient direction
      // Use absolute values to determine dominant direction
      const absGx = Math.abs(gx);
      const absGy = Math.abs(gy);
      
      if (absGy > absGx * 2.4142) { // Vertical edge (angle near 90 or 270)
        neighbor1 = magnitude[idx - width]; // top
        neighbor2 = magnitude[idx + width]; // bottom
      } else if (absGx > absGy * 2.4142) { // Horizontal edge (angle near 0 or 180)
        neighbor1 = magnitude[idx - 1]; // left
        neighbor2 = magnitude[idx + 1]; // right
      } else { // Diagonal edge
        // Diagonal direction from the gradient signs (approximating OpenCV's logic)
        // Check 45 degrees (top-right / bottom-left)
        if ((gx > 0 && gy > 0) || (gx < 0 && gy < 0)) { // Quadrants 1 & 3
             neighbor1 = magnitude[(y - 1) * width + (x + 1)]; // top-right
             neighbor2 = magnitude[(y + 1) * width + (x - 1)]; // bottom-left
        } else { // Quadrants 2 & 4 (135 degrees)
             neighbor1 = magnitude[(y - 1) * width + (x - 1)]; // top-left
             neighbor2 = magnitude[(y + 1) * width + (x + 1)]; // bottom-right
        }
      }
      
      // If the pixel's magnitude is greater than or equal to its neighbors
      // along the gradient direction, keep it. Otherwise, suppress it.
      if (mag >= neighbor1 && mag >= neighbor2) {
        suppressed[idx] = mag;
      } else {
        suppressed[idx] = 0;
      }
    }
  }
  return suppressed;
}


/**
 * Applies double thresholding and hysteresis using a stack-based approach.
 * Follows OpenCV's logic more closely.
 * @param {Float32Array} suppressed - Suppressed magnitude (Float32Array)
 * @param {number} width - Image width
 * @param {number} height - Image height
 * @param {number} lowThreshold - Low threshold value
 * @param {number} highThreshold - High threshold value
 * @returns {Uint8Array} Edge map (0: non-edge, 2: edge pixel)
 */
function hysteresisThresholding(suppressed, width, height, lowThreshold, highThreshold) {
  // Map values: 0 = weak edge (potential), 1 = non-edge, 2 = strong edge
  const edgeMap = new Uint8Array(width * height);
  const stack = [];
  
  // First pass: Identify strong edges and potential weak edges
  for (let y = 1; y < height - 1; y++) { // Iterate excluding borders
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      const mag = suppressed[idx];
      
      if (mag >= highThreshold) {
        // Strong edge pixel
        edgeMap[idx] = 2;
        stack.push({ x, y });
      } else if (mag >= lowThreshold) {
        // Weak edge pixel (potential edge)
        edgeMap[idx] = 0; // Mark as potential
      } else {
        // Non-edge pixel
        edgeMap[idx] = 1; // Mark as non-edge
      }
    }
  }
  // Initialize borders as non-edge (value 1)
   for (let x = 0; x < width; x++) {
       edgeMap[x] = 1; // Top row
       edgeMap[(height - 1) * width + x] = 1; // Bottom row
   }
   for (let y = 1; y < height - 1; y++) {
       edgeMap[y * width] = 1; // Left column
       edgeMap[y * width + width - 1] = 1; // Right column
   }


  // Second pass: Hysteresis - connect weak edges to strong edges
  const dxNeighbors = [-1, 0, 1, -1, 1, -1, 0, 1];
  const dyNeighbors = [-1, -1, -1, 0, 0, 1, 1, 1];
  
  while (stack.length > 0) {
    const { x, y } = stack.pop();
    
    // Check all 8 neighbors
    for (let i = 0; i < 8; i++) {
      const nx = x + dxNeighbors[i];
      const ny = y + dyNeighbors[i];
      const nidx = ny * width + nx;
      
      // Check bounds (already handled by border initialization)
      // If neighbor is a weak edge (value 0), promote it to strong (value 2) and add to stack
      if (edgeMap[nidx] === 0) {
        edgeMap[nidx] = 2; // Promote to strong edge
        stack.push({ x: nx, y: ny });
      }
    }
  }
  
  // Note: Pixels that were initially weak (0) but not connected remain 0.
  // Pixels below lowThreshold remain 1. Only pixels marked 2 are considered final edges.
  
  return edgeMap; // Return the map with 0, 1, 2 values
}

/**
 * Applies morphological dilation to binary image using a separable (two-pass) approach.
 * This is much faster than a 2D kernel for square structuring elements.
 * @param {Uint8ClampedArray} edges - Binary edge image (0 or 255)
 * @param {number} width - Image width
 * @param {number} height - Image height
 * @param {number} kernelSize - Kernel size (default 5 to match jscanify)
 * @returns {Uint8ClampedArray} Dilated edge image
 */
export function dilateEdges(edges, width, height, kernelSize = 5) {
  const halfKernel = Math.floor(kernelSize / 2);
  const temp = new Uint8ClampedArray(width * height);
  const dilated = new Uint8ClampedArray(width * height);

  // Horizontal pass
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      let maxVal = 0;
      // Find max in horizontal neighborhood
      for (let k = -halfKernel; k <= halfKernel; k++) {
        const nx = x + k;
        if (nx >= 0 && nx < width) {
          const val = edges[rowOffset + nx];
          if (val > maxVal) {
            maxVal = val;
          }
        }
      }
      temp[rowOffset + x] = maxVal;
    }
  }

  // Vertical pass
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      let maxVal = 0;
      // Find max in vertical neighborhood from temp array
      for (let k = -halfKernel; k <= halfKernel; k++) {
        const ny = y + k;
        if (ny >= 0 && ny < height) {
          const val = temp[ny * width + x];
          if (val > maxVal) {
            maxVal = val;
          }
        }
      }
      dilated[y * width + x] = maxVal;
    }
  }
  
  return dilated;
}

/**
 * Converts RGBA pixels to BT.709 grayscale: (r * 54 + g * 183 + b * 19) >> 8.
 * Uses WASM when the module is already loaded, otherwise plain JS. Both give
 * identical output.
 * @param {Uint8ClampedArray|Uint8Array} rgba - RGBA bytes, 4 per pixel
 * @returns {Uint8ClampedArray} One gray byte per pixel
 */
export function rgbaToGrayscale(rgba) {
  if (wasmInstance) {
    try {
      const gray = wasmRgbaToGrayscale(rgba);
      return new Uint8ClampedArray(gray.buffer, gray.byteOffset, gray.length);
    } catch {
      // Fall through to the JS version.
    }
  }
  return rgbaToGrayscaleJs(rgba);
}

/**
 * The JS version of rgbaToGrayscale, exported so tests can compare it with
 * the WASM one.
 * @param {Uint8ClampedArray|Uint8Array} rgba - RGBA bytes, 4 per pixel
 * @returns {Uint8ClampedArray} One gray byte per pixel
 */
export function rgbaToGrayscaleJs(rgba) {
  const gray = new Uint8ClampedArray(rgba.length >> 2);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j++) {
    gray[j] = (rgba[i] * 54 + rgba[i + 1] * 183 + rgba[i + 2] * 19) >> 8;
  }
  return gray;
}

/**
 * Histogram of the L1 Sobel magnitude |gx| + |gy| over the interior pixels,
 * clamped to bin 1023 (bin 0 counts flat pixels). Uses the WASM version when
 * the module is loaded; both build exactly the same histogram.
 * @param {Uint8ClampedArray|Uint8Array} grayscale
 * @param {number} width
 * @param {number} height
 * @returns {Uint32Array} 1024 bins
 */
function gradientMagnitudeHistogram(grayscale, width, height) {
  if (wasmInstance) {
    try {
      return wasmGradientHistogram(grayscale, width, height);
    } catch {
      // Fall through to the JS version.
    }
  }
  return gradientMagnitudeHistogramJs(grayscale, width, height);
}

/**
 * The JS version of gradientMagnitudeHistogram, exported so tests can compare
 * it with the WASM one.
 * @param {Uint8ClampedArray|Uint8Array} grayscale
 * @param {number} width
 * @param {number} height
 * @returns {Uint32Array} 1024 bins
 */
export function gradientMagnitudeHistogramJs(grayscale, width, height) {
  const HIST_SIZE = 1024;
  const hist = new Uint32Array(HIST_SIZE);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      const gx =
        -grayscale[idx - width - 1] + grayscale[idx - width + 1]
        - 2 * grayscale[idx - 1] + 2 * grayscale[idx + 1]
        - grayscale[idx + width - 1] + grayscale[idx + width + 1];
      const gy =
        -grayscale[idx - width - 1] - 2 * grayscale[idx - width] - grayscale[idx - width + 1]
        + grayscale[idx + width - 1] + 2 * grayscale[idx + width] + grayscale[idx + width + 1];
      let mag = Math.abs(gx) + Math.abs(gy);
      if (mag >= HIST_SIZE) mag = HIST_SIZE - 1;
      hist[mag]++;
    }
  }
  return hist;
}

/**
 * Picks Canny thresholds from the image itself: the 70th percentile of the
 * non-zero Sobel magnitudes (L1 norm, the default Canny magnitude scale) is the
 * pivot, low = pivot / 2, high = pivot * 1.5.
 *
 * Depends only on the grayscale frame, so a multi-pass detection computes it
 * once and hands the result to every pass.
 * @param {Uint8ClampedArray|Uint8Array} grayscale
 * @param {number} width
 * @param {number} height
 * @param {Uint32Array|null} [histogram] - The frame's gradient histogram when
 *   it is already built (createCannyFrame's gradientHistogram)
 * @returns {{lowThreshold: number, highThreshold: number}}
 */
export function computeAdaptiveThresholds(grayscale, width, height, histogram = null) {
  const HIST_SIZE = 1024;
  const hist = histogram ?? gradientMagnitudeHistogram(grayscale, width, height);
  let nonZeroCount = 0;
  for (let i = 1; i < HIST_SIZE; i++) nonZeroCount += hist[i];

  // A frame with no gradient at all (covered lens, blank wall) keeps the
  // fallback pivot instead of collapsing to 1.
  const targetCount = Math.round(nonZeroCount * 0.7);
  let pivot = 75; // fallback
  if (nonZeroCount > 0) {
    let cumulative = 0;
    for (let i = 1; i < HIST_SIZE; i++) {
      cumulative += hist[i];
      if (cumulative >= targetCount) {
        pivot = i;
        break;
      }
    }
  }

  // Both thresholds have a floor. Without one on the high threshold a near-flat
  // frame ended up with high <= low (e.g. 5 / 2) and sensor noise passed as
  // edges. The floor of 10 only changes frames with pivot < 7.
  const lowThreshold = Math.max(5, Math.round(pivot * 0.5));
  const highThreshold = Math.min(500, Math.max(10, Math.round(pivot * 1.5)));
  return { lowThreshold, highThreshold };
}

/**
 * Prepares a grayscale frame for several Canny passes with different
 * thresholds or dilation.
 *
 * Blur, gradients and non-maximum suppression depend only on the frame, so they
 * run once here and stay in WASM memory. Each `edges()` call then only runs
 * hysteresis and dilation, and returns exactly what `cannyEdgeDetector` with
 * `useWasmFullCanny: true` returns for the same options.
 *
 * Call `free()` when done with the frame. Resolves to null when WASM is
 * unavailable; callers then use `cannyEdgeDetector` per pass.
 * @param {Uint8ClampedArray|Uint8Array} grayscale
 * @param {number} width
 * @param {number} height
 * @param {Object} [options]
 * @param {number} [options.kernelSize=5]
 * @param {number} [options.sigma=0]
 * @param {boolean} [options.L2gradient=false]
 * @returns {Promise<{
 *   edges: function(Object): Uint8ClampedArray,
 *   computeEdges: function(Object): void,
 *   contours: function(number, number): Int32Array,
 *   takeEdges: function(): Uint8ClampedArray,
 *   gradientHistogram: function(): Uint32Array,
 *   free: function(): void
 * }|null>}
 */
function wrapCannyFrame(frame) {
  // Shared by edges() and the computeEdges / takeEdges pair below.
  const computeEdges = (passOptions) => {
    let { lowThreshold, highThreshold } = passOptions;
    const applyDilation = passOptions.applyDilation !== undefined ? passOptions.applyDilation : true;
    const dilationKernelSize = passOptions.dilationKernelSize || 5;
    if (lowThreshold >= highThreshold) {
      console.warn(`Canny Edge Detector: lowThreshold (${lowThreshold}) should be lower than highThreshold (${highThreshold}). Swapping them.`);
      [lowThreshold, highThreshold] = [highThreshold, lowThreshold];
    }
    frame.compute_edges(lowThreshold, highThreshold, applyDilation, dilationKernelSize);
  };
  const takeEdges = () => {
    const edges = frame.take_edges();
    // wasm-bindgen already copied the result out of linear memory.
    return new Uint8ClampedArray(edges.buffer, edges.byteOffset, edges.length);
  };

  return {
    /**
     * @param {Object} passOptions
     * @param {number} passOptions.lowThreshold
     * @param {number} passOptions.highThreshold
     * @param {boolean} [passOptions.applyDilation=true]
     * @param {number} [passOptions.dilationKernelSize=5]
     * @returns {Uint8ClampedArray} Binary edge image (0 or 255)
     */
    edges(passOptions) {
      computeEdges(passOptions);
      return takeEdges();
    },
    /**
     * Same edges as edges(), kept in the frame instead of returned, so
     * contours() can trace them without copying them back into WASM memory.
     * Collect them afterwards with takeEdges().
     * @param {Object} passOptions - As for edges()
     */
    computeEdges,
    /**
     * The WASM contour encoding (see contoursFromWasmEncoding) of the edges
     * from the last computeEdges() call, traced in place.
     * @param {number} minPoints
     * @param {number} minArea
     * @returns {Int32Array}
     */
    contours(minPoints, minArea) {
      return frame.contours(minPoints, minArea);
    },
    /**
     * The edges of the last computeEdges() call; the frame lets go of them.
     * @returns {Uint8ClampedArray} Binary edge image (0 or 255)
     */
    takeEdges,
    /**
     * The gradient histogram computeAdaptiveThresholds builds, from the
     * frame's grayscale.
     * @returns {Uint32Array}
     */
    gradientHistogram() {
      return frame.gradient_histogram();
    },
    free() {
      frame.free();
    }
  };
}

export async function createCannyFrame(grayscale, width, height, options = {}) {
  const kernelSize = options.kernelSize || 5;
  const sigma = options.sigma || 0;
  const L2gradient = options.L2gradient === undefined ? false : options.L2gradient;

  let frame;
  try {
    await initializeWasm();
    // The frame keeps its own copy of the grayscale (for gradientHistogram).
    frame = new WasmCannyFrame(grayscale, width, height, kernelSize, sigma, L2gradient);
  } catch (error) {
    if (!hasLoggedFullCannyFallback) {
      hasLoggedFullCannyFallback = true;
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`Full WASM Canny unavailable, using step-by-step path: ${reason}`);
    }
    return null;
  }

  return wrapCannyFrame(frame);
}

/**
 * Same as createCannyFrame(), taking RGBA pixels directly so the grayscale
 * conversion stays inside WASM without copying the grayscale plane to JS and
 * back.
 * @param {Uint8ClampedArray|Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @param {Object} [options]
 */
export async function createCannyFrameFromRgba(rgba, width, height, options = {}) {
  const kernelSize = options.kernelSize || 5;
  const sigma = options.sigma || 0;
  const L2gradient = options.L2gradient === undefined ? false : options.L2gradient;

  let frame;
  try {
    await initializeWasm();
    frame = WasmCannyFrame.from_rgba(rgba, width, height, kernelSize, sigma, L2gradient);
  } catch (error) {
    if (!hasLoggedFullCannyFallback) {
      hasLoggedFullCannyFallback = true;
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`Full WASM Canny unavailable, using step-by-step path: ${reason}`);
    }
    return null;
  }

  return wrapCannyFrame(frame);
}

/**
 * Full Canny edge detector implementation matching jscanify's approach
 * @param {ImageData} imageData - Original image data
 * @param {Object} options - Configuration options
 * @param {number} [options.lowThreshold=75] - Low threshold for hysteresis (matching jscanify)
 * @param {number} [options.highThreshold=200] - High threshold for hysteresis (matching jscanify)
 * @param {number} [options.sigma=0] - Gaussian blur sigma (0 means auto-calculate from kernel size)
 * @param {number} [options.kernelSize=5] - Gaussian kernel size (matching jscanify)
 * @param {boolean} [options.L2gradient=false] - Use L2 norm for gradient magnitude (like OpenCV default)
 * @param {boolean} [options.applyDilation=true] - Apply dilation after Canny (matching jscanify)
 * @param {number} [options.dilationKernelSize=5] - Dilation kernel size
 * @param {boolean} [options.useWasmHysteresis=false] - Use WASM for hysteresis thresholding
 * @param {boolean} [options.useWasmFullCanny=false] - Use the full WASM Canny implementation
 * @param {object} [options.debug={}] - Object to store intermediate results if provided
 * @param {boolean} [options.skipGrayscale=false] - Skip grayscale conversion (input is already grayscale Uint8ClampedArray)
 * @param {number} [options.width] - Image width (required if skipGrayscale is true)
 * @param {number} [options.height] - Image height (required if skipGrayscale is true)
 * @returns {Promise<Uint8ClampedArray>} Binary edge image (0 or 255)
 */
export async function cannyEdgeDetector(input, options = {}) {
    const storeFullDebug = !!(options.debug && !options.debug._timingsOnly);

  // Timing table setup
  const timings = [];
  const tStart = performance.now();

  // Handle both ImageData and pre-computed grayscale Uint8ClampedArray
  const skipGrayscale = options.skipGrayscale || false;
  let width, height, grayscale;
  
  if (skipGrayscale) {
    // Input is already grayscale Uint8ClampedArray
    width = options.width;
    height = options.height;
    grayscale = input;
    if (storeFullDebug) options.debug.grayscale = grayscale;
  } else {
    // Input is ImageData - extract dimensions and convert to grayscale
    width = input.width;
    height = input.height;
    
    let t0 = performance.now();
    grayscale = convertToGrayscale(input);
    let t1 = performance.now();
    timings.push({ step: 'Grayscale', ms: (t1 - t0).toFixed(2) });
    if (storeFullDebug) options.debug.grayscale = grayscale;
  }

  let lowThreshold = options.lowThreshold !== undefined ? options.lowThreshold : null;
  let highThreshold = options.highThreshold !== undefined ? options.highThreshold : null;

  // Adaptive thresholds: compute from gradient magnitudes if not provided
  if (lowThreshold === null || highThreshold === null) {
    const adaptive = computeAdaptiveThresholds(grayscale, width, height);
    if (lowThreshold === null) lowThreshold = adaptive.lowThreshold;
    if (highThreshold === null) highThreshold = adaptive.highThreshold;
  }
  const kernelSize = options.kernelSize || 5; // Match jscanify's 5x5 kernel
  const sigma = options.sigma || 0; // Let the blur function calculate sigma
  const L2gradient = options.L2gradient === undefined ? false : options.L2gradient;
  const applyDilation = options.applyDilation !== undefined ? options.applyDilation : true;
  const dilationKernelSize = options.dilationKernelSize || 5;
  // Blur, NMS and dilation always run in WASM, falling back to the JS versions
  // below only when the module is unavailable. Gradients stay in JS: the WASM
  // version marshals two Int16 arrays back per call and isn't a win.
  const useWasmHysteresis = options.useWasmHysteresis !== undefined ? options.useWasmHysteresis : false;
  const useWasmFullCanny = options.useWasmFullCanny !== undefined ? options.useWasmFullCanny : false;

  // Ensure high threshold is greater than low threshold
  if (lowThreshold >= highThreshold) {
      console.warn(`Canny Edge Detector: lowThreshold (${lowThreshold}) should be lower than highThreshold (${highThreshold}). Swapping them.`);
      [lowThreshold, highThreshold] = [highThreshold, lowThreshold];
  }

  // Fast path: single WASM call for entire Canny pipeline.
  // Eliminates 4 intermediate JS↔WASM data marshalling round-trips by
  // keeping blur → gradients → NMS → hysteresis → dilation in WASM memory.
  if (useWasmFullCanny) {
    try {
      await initializeWasm();
      const t0w = performance.now();
      const wasmEdges = wasmFullCanny(
        grayscale, width, height,
        lowThreshold, highThreshold,
        kernelSize, sigma,
        L2gradient,
        applyDilation, dilationKernelSize
      );
      // wasm-bindgen already copied the result out of linear memory, so a view
      // over that copy is enough.
      const finalEdges = new Uint8ClampedArray(wasmEdges.buffer, wasmEdges.byteOffset, wasmEdges.length);
      const t1w = performance.now();

      // Record a single combined timing entry. Individual phases ran entirely
      // inside WASM linear memory without returning to JS in between.
      const wasmMs = (t1w - t0w).toFixed(2);
      timings.push({ step: 'Edge Processing (WASM)', ms: wasmMs });

      if (storeFullDebug) {
        options.debug.finalEdges = finalEdges;
      }
      if (options.debug) options.debug.timings = timings;
      else options.debug = { timings };

      const tEnd = performance.now();
      timings.unshift({ step: 'Edge Detection Total', ms: (tEnd - tStart).toFixed(2) });
      return finalEdges;
    } catch (error) {
      // WASM full Canny unavailable, fall through to step-by-step path
      if (!hasLoggedFullCannyFallback) {
        hasLoggedFullCannyFallback = true;
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`Full WASM Canny unavailable, using step-by-step path: ${reason}`);
      }
    }
  }

  // Fallback: step-by-step path (individual WASM/JS calls).
  // Timing variables
  let t0, t1;

  // Step 2: Apply Gaussian blur (JS or WASM)
  let blurred;
  t0 = performance.now();
  try {
    await initializeWasm(); // Ensure wasm is initialized
    blurred = wasmBlur(grayscale, width, height, kernelSize, sigma);
  } catch {
    blurred = gaussianBlurGrayscale(grayscale, width, height, kernelSize, sigma);
  }
  t1 = performance.now();
  timings.push({ step: 'Gaussian Blur', ms: (t1 - t0).toFixed(2) });
  if (storeFullDebug) {
    options.debug.blurred = blurred;
  }

  // Step 3: Compute gradients (dx, dy)
  t0 = performance.now();
  const { dx, dy } = calculateGradients(blurred, width, height);
  t1 = performance.now();
  timings.push({ step: 'Gradients', ms: (t1 - t0).toFixed(2) });

  // Step 4: Apply non-maximum suppression
  t0 = performance.now();
  let suppressed;
  try {
    await initializeWasm();
    suppressed = wasmMaximumSuppression(dx, dy, width, height, L2gradient);
  } catch {
    suppressed = nonMaximumSuppression(dx, dy, width, height, L2gradient);
  }
  t1 = performance.now();
  timings.push({ step: 'Non-Max Suppression', ms: (t1 - t0).toFixed(2) });

  // Step 5: Apply double thresholding and hysteresis
  t0 = performance.now();
  const finalLowThreshold = L2gradient ? lowThreshold * lowThreshold : lowThreshold;
  const finalHighThreshold = L2gradient ? highThreshold * highThreshold : highThreshold;
  
  let edgeMap;
  if (useWasmHysteresis) {
    try {
      await initializeWasm();
      edgeMap = wasmHysteresis(suppressed, width, height, finalLowThreshold, finalHighThreshold);
    } catch (e) {
      console.warn("WASM hysteresis failed, falling back to JS:", e);
      edgeMap = hysteresisThresholding(suppressed, width, height, finalLowThreshold, finalHighThreshold);
    }
  } else {
    edgeMap = hysteresisThresholding(suppressed, width, height, finalLowThreshold, finalHighThreshold);
  }
  
  t1 = performance.now();
  timings.push({ step: 'Hysteresis', ms: (t1 - t0).toFixed(2) });

  // Step 6: Create binary image (0 or 255)
  t0 = performance.now();
  const cannyEdges = new Uint8ClampedArray(width * height);
  for (let i = 0; i < edgeMap.length; i++) {
    cannyEdges[i] = edgeMap[i] === 2 ? 255 : 0;
  }
  t1 = performance.now();
  timings.push({ step: 'Binary Image', ms: (t1 - t0).toFixed(2) });

  // Step 7: Apply dilation if requested (matching jscanify)
  t0 = performance.now();
  let finalEdges = cannyEdges;
  if (applyDilation) {
    try {
      await initializeWasm(); // Ensure wasm is initialized
      finalEdges = wasmDilate(cannyEdges, width, height, dilationKernelSize);
    } catch {
      finalEdges = dilateEdges(cannyEdges, width, height, dilationKernelSize);
    }
  }
  t1 = performance.now();
  timings.push({ step: 'Dilation', ms: (t1 - t0).toFixed(2) });

  // Store debug info if requested
  if (storeFullDebug) {
    options.debug.dx = dx; // Int16Array
    options.debug.dy = dy; // Int16Array
    // Calculate magnitude separately for debugging if needed
     const magnitude = new Float32Array(width * height);
     for (let i = 0; i < dx.length; i++) {
         const gx = dx[i]; const gy = dy[i];
         magnitude[i] = L2gradient ? Math.sqrt(gx * gx + gy * gy) : Math.abs(gx) + Math.abs(gy);
     }
     options.debug.magnitude = magnitude; // Float32Array (raw magnitude)
    options.debug.suppressed = suppressed; // Float32Array (after NMS)
    options.debug.edgeMap = edgeMap; // Uint8Array (0, 1, 2 values from hysteresis)
    options.debug.cannyEdges = cannyEdges; // Uint8ClampedArray (0 or 255, before dilation)
    options.debug.finalEdges = finalEdges; // Uint8ClampedArray (0 or 255, after dilation if applied)
  }
  
  // Always store timings in debug object (create minimal one if needed)
  if (options.debug) {
    options.debug.timings = timings;
  } else if (!options.debug) {
    // Create a minimal debug object just for timings if none provided
    options.debug = { timings: timings };
  }

  const tEnd = performance.now();
  timings.unshift({ step: 'Edge Detection Total', ms: (tEnd - tStart).toFixed(2) });
  // Timings available via options.debug.timings

  return finalEdges; // Return the final binary edge image
}
