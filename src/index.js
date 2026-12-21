/**
 * scanic
 * JavaScript document scanner without OpenCV dependency
 * MIT License
 */


import {
  contourCoordinates,
  contoursFromWasmEncoding,
  coordinatesPerimeter,
  detachedContour,
  detectDocumentContour,
  simplificationTree,
  simplifyFromTree
} from './contourDetection.js';
import { findCornerPoints } from './cornerDetection.js';
import {
  cannyEdgeDetector,
  computeAdaptiveThresholds,
  createCannyFrame,
  createCannyFrameFromRgba,
  initializeWasm,
  rgbaToGrayscale
} from './edgeDetection.js';
import {
  cornersAreFiniteAndDistinct,
  cornersToPoints,
  isConvexQuadrilateral,
  polygonAreaFromCorners,
  sideLengthsFromCorners
} from './geometry.js';
import {
  createOutputCanvas,
  createScratchCanvas,
  getImageSize,
  isImageData,
  toOutput
} from './imageSource.js';
import { loadWarpModule, warpWasm, warpWasmParallel } from './warpWasm.js';
export { createCornerEditor } from './cornerEditor.js';

// webpackIgnore keeps webpack apps from compiling the optional ML chunk into
// classical-only bundles. Vite consumers are unaffected; guarded by
// src/distBundle.test.js.
function importMlDetector() {
  return import(/* webpackIgnore: true */ './mlDetector.js');
}

/**
 * Global initialization helper for convenience.
 */
export async function initialize() {
  // WASM is an optional accelerator: warming it up is best-effort. On engines
  // that can't run the module (e.g. Electron 13 / Chromium 91) initialization
  // rejects, but the scanner still works via its pure-JS fallbacks, so we
  // resolve instead of surfacing a fatal error to the caller.
  try {
    return await initializeWasm();
  } catch {
    return null;
  }
}

/**
 * Unified Scanner class for better state and configuration management.
 */
export class Scanner {
  constructor(options = {}) {
    this.defaultOptions = {
      maxProcessingDimension: 800,
      mode: 'detect',
      output: 'canvas',
      ...options
    };
    this.initialized = false;
  }

  /**
   * Warm up the scanner (load WASM, etc.)
   */
  async initialize() {
    if (this.initialized) return;
    if (this.defaultOptions.detector === 'ml') {
      // Best-effort ML warm-up (lazy-loaded; never bundled into the classical path).
      try {
        const { initializeMl } = await importMlDetector();
        await initializeMl(this.defaultOptions.ml || {});
      } catch {
        // Engine or weights unavailable. scan() will surface the error per-call.
      }
    } else {
      // Best-effort WASM warm-up; pure-JS fallbacks cover engines without it.
      try {
        await initializeWasm();
      } catch {
        // WASM unavailable. Continue with the JavaScript implementation.
      }
    }
    this.initialized = true;
  }

  /**
   * Scan an image for a document.
   * @param {CanvasImageSource|ImageData} image Image, canvas, video, ImageBitmap, VideoFrame or ImageData
   * @param {Object} options Override default options
   */
  async scan(image, options = {}) {
    if (!this.initialized) await this.initialize();
    const combinedOptions = { ...this.defaultOptions, ...options };
    return await scanDocument(image, combinedOptions);
  }

  /**
   * Extract a document from an image using manual corners.
   * @param {CanvasImageSource|ImageData} image Image, canvas, video, ImageBitmap, VideoFrame or ImageData
   * @param {Object} corners 
   * @param {Object} options 
   */
  async extract(image, corners, options = {}) {
    if (!this.initialized) await this.initialize();
    const combinedOptions = { ...this.defaultOptions, ...options };
    return await extractDocument(image, corners, combinedOptions);
  }
}



// Reused across calls: a live preview scans the same frame size over and over,
// so one canvas avoids allocating (and later collecting) a new one per frame.
// Safe to share because nothing awaits between drawing and reading it back.
let scaleCanvas = null;
let scaleContext = null;

function getScaleContext(width, height) {
  if (!scaleCanvas) {
    scaleCanvas = createScratchCanvas(width, height);
    scaleContext = scaleCanvas.getContext('2d', { willReadFrequently: true });
  } else if (scaleCanvas.width !== width || scaleCanvas.height !== height) {
    // Resizing clears the canvas and resets the context state; the caller sets
    // smoothing afterwards.
    scaleCanvas.width = width;
    scaleCanvas.height = height;
  } else {
    // Same size: clear, so a transparent image isn't drawn over the last frame.
    scaleContext.clearRect(0, 0, width, height);
  }
  return scaleContext;
}

/**
 * Downscales the image into the reused scratch canvas and returns its RGBA
 * pixels. When the WASM Canny frame runs, RGBA goes straight into WASM so
 * grayscale never round-trips through JS; otherwise the caller converts it.
 * @param {CanvasImageSource|ImageData} image - Input image
 * @param {number} maxDimension - Maximum dimension for processing (default 800)
 * @returns {{ rgbaData: Uint8ClampedArray, scaleFactor: number, originalDimensions: Object, scaledDimensions: Object }}
 */
function prepareScaleRgba(image, maxDimension = 800) {
  const { width: originalWidth, height: originalHeight } = getImageSize(image);
  const maxCurrentDimension = Math.max(originalWidth, originalHeight);

  // Calculate target dimensions
  let targetWidth, targetHeight, scaleFactor;

  if (maxCurrentDimension <= maxDimension) {
    targetWidth = originalWidth;
    targetHeight = originalHeight;
    scaleFactor = 1;
  } else {
    const scale = maxDimension / maxCurrentDimension;
    // Very wide or tall images could otherwise round a side down to 0.
    targetWidth = Math.max(1, Math.round(originalWidth * scale));
    targetHeight = Math.max(1, Math.round(originalHeight * scale));
    scaleFactor = 1 / scale;
  }

  const ctx = getScaleContext(targetWidth, targetHeight);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'medium';

  if (isImageData(image)) {
    // ImageData can't be drawn scaled directly, so it goes through a temp canvas.
    const tempCanvas = createScratchCanvas(originalWidth, originalHeight);
    tempCanvas.getContext('2d').putImageData(image, 0, 0);
    ctx.drawImage(tempCanvas, 0, 0, originalWidth, originalHeight, 0, 0, targetWidth, targetHeight);
  } else {
    ctx.drawImage(image, 0, 0, originalWidth, originalHeight, 0, 0, targetWidth, targetHeight);
  }

  const rgbaData = ctx.getImageData(0, 0, targetWidth, targetHeight).data;

  return {
    rgbaData,
    scaleFactor,
    originalDimensions: { width: originalWidth, height: originalHeight },
    scaledDimensions: { width: targetWidth, height: targetHeight }
  };
}

function clamp01(value) {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function cornerAnglesDegrees(corners) {
  const points = cornersToPoints(corners);
  const angles = [];

  for (let i = 0; i < points.length; i++) {
    const prev = points[(i + points.length - 1) % points.length];
    const curr = points[i];
    const next = points[(i + 1) % points.length];

    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;

    const dot = v1x * v2x + v1y * v2y;
    const mag1 = Math.hypot(v1x, v1y);
    const mag2 = Math.hypot(v2x, v2y);
    const denom = Math.max(1e-6, mag1 * mag2);
    const cosTheta = Math.max(-1, Math.min(1, dot / denom));
    angles.push((Math.acos(cosTheta) * 180) / Math.PI);
  }

  return angles;
}

function computeRightAngleScore(corners) {
  const angles = cornerAnglesDegrees(corners);
  let total = 0;

  for (const angle of angles) {
    const deviation = Math.abs(angle - 90);
    total += clamp01(1 - deviation / 55);
  }

  return total / Math.max(1, angles.length);
}

function computeOppositeSideConsistency(corners) {
  const sides = sideLengthsFromCorners(corners);
  const widthConsistency = Math.min(sides[0], sides[2]) / Math.max(1e-6, Math.max(sides[0], sides[2]));
  const heightConsistency = Math.min(sides[1], sides[3]) / Math.max(1e-6, Math.max(sides[1], sides[3]));
  return (widthConsistency + heightConsistency) / 2;
}

function compareCandidates(a, b) {
  const validDelta = Number(b.isValid) - Number(a.isValid);
  if (validDelta !== 0) return validDelta;

  const confidenceDelta = b.confidence - a.confidence;
  const nearTie = Math.abs(confidenceDelta) < 0.015;
  if (!nearTie && confidenceDelta !== 0) return confidenceDelta;

  // For near ties, prefer simpler quadrilateral geometry.
  const complexityA = Math.abs((a.approxCount ?? 99) - 4);
  const complexityB = Math.abs((b.approxCount ?? 99) - 4);
  const complexityDelta = complexityA - complexityB;
  if (complexityDelta !== 0) return complexityDelta;

  const angleDelta = (b.rightAngleScore ?? 0) - (a.rightAngleScore ?? 0);
  if (Math.abs(angleDelta) > 1e-6) return angleDelta;

  const fitErrorA = Math.abs(1 - (a.contourFitRatio ?? 1));
  const fitErrorB = Math.abs(1 - (b.contourFitRatio ?? 1));
  const fitDelta = fitErrorA - fitErrorB;
  if (Math.abs(fitDelta) > 1e-6) return fitDelta;

  return (
    confidenceDelta ||
    b.score - a.score ||
    b.coverageRatio - a.coverageRatio ||
    b.area - a.area
  );
}

// Detection works on the downscaled image, where corners closer than 6px apart
// are a collapsed quad rather than a real document.
const MIN_CORNER_SEPARATION_PX = 6;

// Below this the image can't hold a quad whose corners are MIN_CORNER_SEPARATION_PX
// apart, so detection is skipped instead of running Canny on a handful of pixels.
const MIN_DETECTION_SIZE_PX = 8;

// Works on the flat coordinates (contourCoordinates), so contours from the
// WASM tracer never build their {x, y} points just to be scored.
function computeEdgeSupportScore(xy, edges, width, height) {
  const pointCount = xy.length >> 1;
  if (pointCount === 0) {
    return 0;
  }

  const sampleStep = Math.max(1, Math.floor(pointCount / 240));
  let samples = 0;
  let supported = 0;

  for (let i = 0; i < pointCount; i += sampleStep) {
    const x = Math.max(0, Math.min(width - 1, xy[2 * i] | 0));
    const y = Math.max(0, Math.min(height - 1, xy[2 * i + 1] | 0));
    samples++;

    let localHit = false;
    for (let oy = -1; oy <= 1 && !localHit; oy++) {
      const ny = y + oy;
      if (ny < 0 || ny >= height) continue;
      for (let ox = -1; ox <= 1; ox++) {
        const nx = x + ox;
        if (nx < 0 || nx >= width) continue;
        if (edges[ny * width + nx] > 0) {
          localHit = true;
          break;
        }
      }
    }

    if (localHit) supported++;
  }

  if (samples === 0) return 0;
  return supported / samples;
}

function evaluateContourCandidate(contour, edges, width, height, options = {}) {
  const epsilon = options.epsilon || 0.02;
  const xy = contourCoordinates(contour);
  // RDP with epsilon relative to the perimeter, on the flat coordinates, so
  // the {x, y} points are never built. The corner search starts from this
  // same approximation and tries larger epsilons, which the tree replays
  // without measuring again.
  const perimeter = coordinatesPerimeter(xy);
  const tree = simplificationTree(xy, epsilon * perimeter);
  const approxCount = simplifyFromTree(tree, epsilon * perimeter).length;
  const corners = findCornerPoints(contour, { epsilon, simplification: { tree, perimeter } });

  if (!corners) {
    return {
      contour,
      corners: null,
      score: 0,
      confidence: 0,
      isValid: false,
      area: contour.area || 0,
      fillRatio: 0,
      coverageRatio: 0,
      cornersArea: 0,
      approxCount,
      convex: false,
      edgeSupport: 0,
      aspectRatio: Infinity,
      minSide: 0,
      rightAngleScore: 0,
      oppositeSideConsistency: 0,
      contourFitRatio: 0,
      contourFitScore: 0
    };
  }

  const imageArea = width * height;
  const area = contour.area || 0;
  const box = contour.boundingBox || { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  const boxArea = Math.max(1, (box.maxX - box.minX + 1) * (box.maxY - box.minY + 1));
  const fillRatio = area / boxArea;
  const cornersArea = polygonAreaFromCorners(corners);
  const coverageRatio = cornersArea / Math.max(1, imageArea);

  const sides = sideLengthsFromCorners(corners);
  const minSide = Math.min(...sides);
  const avgWidth = (sides[0] + sides[2]) / 2;
  const avgHeight = (sides[1] + sides[3]) / 2;
  const aspectRatio = avgWidth > avgHeight ? avgWidth / Math.max(1e-6, avgHeight) : avgHeight / Math.max(1e-6, avgWidth);

  const convex = isConvexQuadrilateral(corners);
  // Contours traced directly from the pass's edge map (edges === null on the
  // WASM CannyFrame path) consist exclusively of foreground edge pixels, so
  // every sample point hits at (ox=0, oy=0) and edgeSupport is always 1.
  const edgeSupport = edges ? computeEdgeSupportScore(xy, edges, width, height) : (xy.length >= 2 ? 1 : 0);
  const rightAngleScore = computeRightAngleScore(corners);
  const oppositeSideConsistency = computeOppositeSideConsistency(corners);
  const contourFitRatio = area / Math.max(1, cornersArea);
  const contourFitScore = clamp01(1 - Math.abs(contourFitRatio - 1) / 0.55);
  const quadLikeness = approxCount === 4
    ? 1
    : approxCount === 5
      ? 0.9
      : approxCount === 6
        ? 0.7
        : approxCount <= 8
          ? 0.5
          : 0.28;

  const areaScore = clamp01(area / Math.max(1, imageArea * 0.4));
  const fillScore = clamp01((fillRatio - 0.08) / 0.72);
  const coverageScore = clamp01((coverageRatio - 0.03) / 0.82);

  const minSideRatio = options.minDocumentSideRatio !== undefined ? options.minDocumentSideRatio : 0.06;
  const minCoverage = options.minDocumentCoverageRatio !== undefined ? options.minDocumentCoverageRatio : 0.04;
  const maxAspect = options.maxDocumentAspectRatio !== undefined ? options.maxDocumentAspectRatio : 8;
  const minFillRatio = options.minDocumentFillRatio !== undefined ? options.minDocumentFillRatio : 0.07;
  const minContourFitRatio = options.minContourFitRatio !== undefined ? options.minContourFitRatio : 0.11;
  const maxContourFitRatio = options.maxContourFitRatio !== undefined ? options.maxContourFitRatio : 1.2;
  const minRightAngleScore = options.minRightAngleScore !== undefined ? options.minRightAngleScore : 0.42;
  const minOppositeSideConsistency = options.minOppositeSideConsistency !== undefined ? options.minOppositeSideConsistency : 0.3;
  const minSidePx = Math.min(width, height) * minSideRatio;

  const geometryValid =
    cornersAreFiniteAndDistinct(corners, MIN_CORNER_SEPARATION_PX) &&
    convex &&
    minSide >= minSidePx &&
    coverageRatio >= minCoverage &&
    aspectRatio <= maxAspect &&
    fillRatio >= minFillRatio &&
    contourFitRatio >= minContourFitRatio &&
    contourFitRatio <= maxContourFitRatio &&
    rightAngleScore >= minRightAngleScore &&
    oppositeSideConsistency >= minOppositeSideConsistency;

  const score =
    areaScore * 0.22 +
    fillScore * 0.14 +
    quadLikeness * 0.15 +
    (convex ? 1 : 0) * 0.08 +
    edgeSupport * 0.08 +
    coverageScore * 0.13 +
    rightAngleScore * 0.1 +
    oppositeSideConsistency * 0.05 +
    contourFitScore * 0.05;

  const confidence = geometryValid ? score : score * 0.33;

  return {
    contour,
    corners,
    score,
    confidence,
    isValid: geometryValid,
    area,
    fillRatio,
    coverageRatio,
    cornersArea,
    approxCount,
    convex,
    edgeSupport,
    aspectRatio,
    minSide,
    rightAngleScore,
    oppositeSideConsistency,
    contourFitRatio,
    contourFitScore
  };
}

function selectBestContourCandidate(contours, edges, width, height, options = {}) {
  const maxCandidateContours = options.maxCandidateContours || 12;
  const candidates = contours
    .slice(0, maxCandidateContours)
    .map((contour, index) => ({
      rankByArea: index,
      ...evaluateContourCandidate(contour, edges, width, height, options)
    }))
    .sort(compareCandidates);

  return {
    best: candidates[0] || null,
    candidates
  };
}

function shouldRunDetectionCascade(bestCandidate, options = {}) {
  if (options.enableDetectionCascade === false) return false;
  if (!bestCandidate || !bestCandidate.corners) return true;

  const minConfidenceForSinglePass = options.minCascadeTriggerConfidence !== undefined
    ? options.minCascadeTriggerConfidence
    : 0.68;

  if (!bestCandidate.isValid) return true;
  if (bestCandidate.confidence < minConfidenceForSinglePass) return true;
  if (bestCandidate.approxCount > 5) return true;
  if (bestCandidate.rightAngleScore < 0.55) return true;
  if (bestCandidate.contourFitRatio < 0.14) return true;

  return false;
}

// `dilationIterations` is deliberately absent: cannyEdgeDetector dilates exactly
// once and has never read it, so including it here only produced profiles that
// looked distinct to the dedup check while doing identical work.
function buildDetectionPassProfiles(options = {}) {
  const baseKernel = options.dilationKernelSize || 3;
  const baseApplyDilation = options.applyDilation !== undefined ? options.applyDilation : true;

  const profiles = [
    {
      name: 'default',
      lowThreshold: options.lowThreshold,
      highThreshold: options.highThreshold,
      dilationKernelSize: baseKernel,
      applyDilation: baseApplyDilation
    }
  ];

  if (options.enableDetectionCascade === false) {
    return profiles;
  }

  profiles.push({
    name: 'connect-edges',
    lowThreshold: options.lowThreshold,
    highThreshold: options.highThreshold,
    dilationKernelSize: Math.max(baseKernel, 5),
    applyDilation: true
  });

  profiles.push({
    name: 'no-dilation',
    lowThreshold: options.lowThreshold,
    highThreshold: options.highThreshold,
    dilationKernelSize: baseKernel,
    applyDilation: false
  });

  // null and undefined both mean "pick the threshold adaptively".
  if (options.lowThreshold == null && options.highThreshold == null) {
    profiles.push({
      name: 'fixed-mid-thresholds',
      lowThreshold: 60,
      highThreshold: 180,
      dilationKernelSize: baseKernel,
      applyDilation: baseApplyDilation
    });
  }

  const deduped = [];
  const seen = new Set();
  for (const profile of profiles) {
    const key = [
      profile.lowThreshold,
      profile.highThreshold,
      profile.dilationKernelSize,
      profile.applyDilation
    ].join(':');
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(profile);
  }

  return deduped;
}

// Internal function to detect document in image.
// Accepts either RGBA data (fast path: converted inside WASM CannyFrame) or
// pre-computed grayscale data.
async function detectDocumentInternal(frameInput, width, height, scaleFactor, options = {}) {
  const isRgba = frameInput && frameInput.rgba;
  let grayscaleData = isRgba ? null : frameInput;
  const getGrayscale = () => (grayscaleData ??= rgbaToGrayscale(frameInput.rgba));

  // Always create a debug object to collect timings (even if not in debug mode)
  const debugInfo = options.debug ? {} : { _timingsOnly: true };
  const timings = [];
  
  if (debugInfo && !debugInfo._timingsOnly) {
    debugInfo.preprocessing = {
      scaledDimensions: { width, height },
      scaleFactor,
      maxProcessingDimension: options.maxProcessingDimension || 800
    };
  }
  
  if (width < MIN_DETECTION_SIZE_PX || height < MIN_DETECTION_SIZE_PX) {
    return {
      success: false,
      message: 'Image too small to detect a document',
      debug: debugInfo._timingsOnly ? null : debugInfo,
      timings
    };
  }

  const passProfiles = buildDetectionPassProfiles(options);
  const passResults = [];

  // The all-in-WASM Canny keeps every stage in linear memory instead of
  // marshalling four intermediate buffers back to JS. It is bit-identical to the
  // step-by-step path (guarded by edgeDetectionWasm.test.js) and ~6% faster end
  // to end, so it is the default. Debug runs keep the step-by-step path: it is
  // the only one that exposes the per-stage buffers, and it falls back to pure
  // JS automatically when WASM is unavailable.
  const useWasmFullCanny = options.useWasmFullCanny !== undefined
    ? options.useWasmFullCanny
    : !options.debug;

  // The cascade passes differ only in thresholds and dilation. Blur, gradients
  // and non-maximum suppression give the same result for every pass, so with
  // the WASM fast path they run once per frame (cannyFrame) instead of once
  // per pass. Its cost is reported under the first pass's edge timing. These
  // three are set just before the first pass runs; the try that frees the
  // frame opens right after the frame is created.
  let cannyFrame = null;
  let cannyFramePrepMs = 0;
  let adaptiveThresholds = null;

  const runDetectionPass = async (profile, passIndex) => {
    const passLabel = profile.name || `pass-${passIndex + 1}`;
    const passSuffix = passIndex === 0 ? '' : ` (${passLabel})`;
    const passDebug = options.debug ? {} : { _timingsOnly: true };
    const lowThreshold = profile.lowThreshold ?? adaptiveThresholds?.lowThreshold;
    const highThreshold = profile.highThreshold ?? adaptiveThresholds?.highThreshold;

    const minArea = (options.minArea || 1000) / (scaleFactor * scaleFactor);
    let edges = null;
    let contours = null;
    let fromCannyFrame = false;
    if (cannyFrame) {
      // The frame keeps the edge map and traces it where it is; every contour
      // point lies on an edge pixel, so the 480 KB edge map never needs to
      // cross into JS at all.
      try {
        let t0 = performance.now();
        cannyFrame.computeEdges({
          lowThreshold,
          highThreshold,
          dilationKernelSize: profile.dilationKernelSize,
          applyDilation: profile.applyDilation
        });
        const edgeMs = performance.now() - t0 + (passIndex === 0 ? cannyFramePrepMs : 0);

        t0 = performance.now();
        const encoded = cannyFrame.contours(4, minArea);
        contours = contoursFromWasmEncoding(encoded, minArea);
        const contourMs = performance.now() - t0;

        fromCannyFrame = true;
        timings.push({ step: `Edge Processing (WASM)${passSuffix}`, ms: edgeMs.toFixed(2) });
        timings.push({ step: `Find Contours${passSuffix}`, ms: contourMs.toFixed(2) });
      } catch {
        edges = null;
        contours = null;
        fromCannyFrame = false;
      }
    }

    if (!fromCannyFrame) {
      edges = await cannyEdgeDetector(getGrayscale(), {
        width,
        height,
        lowThreshold,
        highThreshold,
        dilationKernelSize: profile.dilationKernelSize,
        applyDilation: profile.applyDilation,
        debug: passDebug,
        skipGrayscale: true,
        useWasmHysteresis: options.useWasmHysteresis,
        useWasmFullCanny,
      });

      if (passDebug.timings) {
        passDebug.timings.forEach((timing) => {
          if (timing.step === 'Edge Detection Total') return;
          timings.push({ step: `${timing.step}${passSuffix}`, ms: timing.ms });
        });
      }
    }

    let t0;
    if (!contours) {
      t0 = performance.now();
      contours = detectDocumentContour(edges, { minArea, width, height });
      timings.push({ step: `Find Contours${passSuffix}`, ms: (performance.now() - t0).toFixed(2) });
    }

    t0 = performance.now();
    const { best, candidates } = selectBestContourCandidate(contours, edges, width, height, options);
    timings.push({ step: `Corner Detection${passSuffix}`, ms: (performance.now() - t0).toFixed(2) });

    return {
      name: passLabel,
      params: {
        lowThreshold: profile.lowThreshold,
        highThreshold: profile.highThreshold,
        dilationKernelSize: profile.dilationKernelSize,
        applyDilation: profile.applyDilation
      },
      contours,
      best,
      candidates
    };
  };

  if (useWasmFullCanny) {
    const t0 = performance.now();
    cannyFrame = isRgba
      ? await createCannyFrameFromRgba(frameInput.rgba, width, height)
      : await createCannyFrame(grayscaleData, width, height);
    cannyFramePrepMs = performance.now() - t0;
  }

  try {
    // Adaptive thresholds depend only on the frame, so every pass that leaves
    // them unset (undefined or null) shares one histogram instead of
    // rebuilding it. Computed after the frame so the WASM module is loaded and
    // builds the histogram, from the frame's own copy of the grayscale when
    // there is a frame.
    if (passProfiles.some((p) => p.lowThreshold == null || p.highThreshold == null)) {
      const t0 = performance.now();
      let histogram = null;
      try {
        histogram = cannyFrame?.gradientHistogram() ?? null;
      } catch {
        histogram = null;
      }
      adaptiveThresholds = computeAdaptiveThresholds(histogram ? null : getGrayscale(), width, height, histogram);
      timings.push({ step: 'Adaptive Thresholds', ms: (performance.now() - t0).toFixed(2) });
    }

    const primaryPass = await runDetectionPass(passProfiles[0], 0);
    passResults.push(primaryPass);

    if (shouldRunDetectionCascade(primaryPass.best, options)) {
      for (let i = 1; i < passProfiles.length; i++) {
        const pass = await runDetectionPass(passProfiles[i], i);
        passResults.push(pass);
        // Stop as soon as a profile yields a candidate good enough that it would
        // not have triggered the cascade on its own. Running the remaining
        // profiles can only add candidates that lose to it, at a hysteresis +
        // contour trace each.
        if (!shouldRunDetectionCascade(pass.best, options)) break;
      }
    }
  } finally {
    // Releases the frame's buffers in WASM memory right away instead of
    // waiting for the garbage collector to finalize the wrapper. A free that
    // throws (after a trap poisoned the module) must not replace the result.
    try {
      cannyFrame?.free();
    } catch {
      // Ignored: nothing more can be done with a trapped module.
    }
  }

  const allCandidates = [];
  for (const pass of passResults) {
    for (const candidate of pass.candidates) {
      allCandidates.push({
        ...candidate,
        passName: pass.name,
        passParams: pass.params
      });
    }
  }

  allCandidates.sort(compareCandidates);
  const best = allCandidates[0] || null;
  const candidates = allCandidates;

  if (!best || !best.corners) {
    console.log('No document detected');
    return {
      success: false,
      message: 'No document detected',
      debug: debugInfo._timingsOnly ? null : debugInfo,
      timings: timings
    };
  }

  if (debugInfo && !debugInfo._timingsOnly) {
    debugInfo.passes = passResults.map((pass) => ({
      name: pass.name,
      params: pass.params,
      contourCount: pass.contours.length,
      bestCandidate: pass.best
        ? {
            score: pass.best.score,
            confidence: pass.best.confidence,
            isValid: pass.best.isValid,
            approxCount: pass.best.approxCount,
            coverageRatio: pass.best.coverageRatio,
            fillRatio: pass.best.fillRatio,
            rightAngleScore: pass.best.rightAngleScore,
            contourFitRatio: pass.best.contourFitRatio
          }
        : null
    }));

    debugInfo.candidates = candidates.map((candidate) => ({
      passName: candidate.passName,
      rankByArea: candidate.rankByArea,
      area: candidate.area,
      fillRatio: candidate.fillRatio,
      coverageRatio: candidate.coverageRatio,
      cornersArea: candidate.cornersArea,
      approxCount: candidate.approxCount,
      convex: candidate.convex,
      edgeSupport: candidate.edgeSupport,
      aspectRatio: candidate.aspectRatio,
      minSide: candidate.minSide,
      rightAngleScore: candidate.rightAngleScore,
      oppositeSideConsistency: candidate.oppositeSideConsistency,
      contourFitRatio: candidate.contourFitRatio,
      contourFitScore: candidate.contourFitScore,
      score: candidate.score,
      confidence: candidate.confidence,
      isValid: candidate.isValid
    }));
    debugInfo.selectedCandidate = candidates[0]
      ? {
          passName: candidates[0].passName,
          rankByArea: candidates[0].rankByArea,
          area: candidates[0].area,
          fillRatio: candidates[0].fillRatio,
          coverageRatio: candidates[0].coverageRatio,
          approxCount: candidates[0].approxCount,
          edgeSupport: candidates[0].edgeSupport,
          aspectRatio: candidates[0].aspectRatio,
          minSide: candidates[0].minSide,
          rightAngleScore: candidates[0].rightAngleScore,
          oppositeSideConsistency: candidates[0].oppositeSideConsistency,
          contourFitRatio: candidates[0].contourFitRatio,
          score: candidates[0].score,
          confidence: candidates[0].confidence,
          isValid: candidates[0].isValid
        }
      : null;
  }

  const cornerPoints = best.corners;
  // A plain copy: a WASM traced contour holds a view into its whole pass.
  const documentContour = detachedContour(best.contour);

  // Scale corner points back to original image size
  let finalCorners = cornerPoints;
  if (scaleFactor !== 1) {
    finalCorners = {
      topLeft: { x: cornerPoints.topLeft.x * scaleFactor, y: cornerPoints.topLeft.y * scaleFactor },
      topRight: { x: cornerPoints.topRight.x * scaleFactor, y: cornerPoints.topRight.y * scaleFactor },
      bottomRight: { x: cornerPoints.bottomRight.x * scaleFactor, y: cornerPoints.bottomRight.y * scaleFactor },
      bottomLeft: { x: cornerPoints.bottomLeft.x * scaleFactor, y: cornerPoints.bottomLeft.y * scaleFactor },
    };
  }
  
  // The contour stays in the coordinates of the downscaled processing image.
  return {
    success: true,
    contour: documentContour,
    corners: finalCorners,
    confidence: best.confidence,
    isValid: best.isValid,
    debug: debugInfo._timingsOnly ? null : debugInfo,
    timings: timings
  };
}

// --- Perspective transform helpers (internal use only) ---
function getPerspectiveTransform(srcPoints, dstPoints) {
  // Helper to build the system of equations
  function buildMatrix(points) {
    const matrix = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = points[i];
      matrix.push([x, y, 1, 0, 0, 0, -x * dstPoints[i][0], -y * dstPoints[i][0]]);
      matrix.push([0, 0, 0, x, y, 1, -x * dstPoints[i][1], -y * dstPoints[i][1]]);
    }
    return matrix;
  }

  const A = buildMatrix(srcPoints);
  const b = [
    dstPoints[0][0], dstPoints[0][1],
    dstPoints[1][0], dstPoints[1][1],
    dstPoints[2][0], dstPoints[2][1],
    dstPoints[3][0], dstPoints[3][1]
  ];

  // Solve Ah = b for h (h is 8x1, last element is 1)
  // Use Gaussian elimination or Cramer's rule for 8x8
  // For simplicity, use numeric.js if available, else implement basic solver
  function solve(A, b) {
    // Gaussian elimination for 8x8
    const m = A.length;
    const n = A[0].length;
    const M = A.map(row => row.slice());
    const B = b.slice();

    for (let i = 0; i < n; i++) {
      // Find max row
      let maxRow = i;
      for (let k = i + 1; k < m; k++) {
        if (Math.abs(M[k][i]) > Math.abs(M[maxRow][i])) maxRow = k;
      }
      // Swap rows
      [M[i], M[maxRow]] = [M[maxRow], M[i]];
      [B[i], B[maxRow]] = [B[maxRow], B[i]];

      // Eliminate
      for (let k = i + 1; k < m; k++) {
        const c = M[k][i] / M[i][i];
        for (let j = i; j < n; j++) {
          M[k][j] -= c * M[i][j];
        }
        B[k] -= c * B[i];
      }
    }

    // Back substitution
    const x = new Array(n);
    for (let i = n - 1; i >= 0; i--) {
      let sum = B[i];
      for (let j = i + 1; j < n; j++) {
        sum -= M[i][j] * x[j];
      }
      x[i] = sum / M[i][i];
    }
    return x;
  }

  const h = solve(A, b);
  // h is [h0,h1,h2,h3,h4,h5,h6,h7], h8 = 1
  const matrix = [
    [h[0], h[1], h[2]],
    [h[3], h[4], h[5]],
    [h[6], h[7], 1]
  ];
  return matrix;
}




/**
 * Warps the quad under `corners` into an upright rectangle.
 * @param {WebAssembly.Module|null} warpModule from loadWarpModule(); null uses the JS warp
 * @param {'canvas'|'imagedata'|'dataurl'} outputType 'imagedata' returns only
 *   the ImageData, the other types only the canvas
 * @returns {Promise<{canvas: HTMLCanvasElement|OffscreenCanvas|null, imageData: ImageData|null}>}
 */
async function unwarpImage(image, corners, warpModule, outputType) {
  const { topLeft, topRight, bottomRight, bottomLeft } = corners;
  // Compute output rectangle size (at least 1px, so a degenerate quad still
  // yields a valid canvas instead of an IndexSizeError)
  const widthA = Math.hypot(bottomRight.x - bottomLeft.x, bottomRight.y - bottomLeft.y);
  const widthB = Math.hypot(topRight.x - topLeft.x, topRight.y - topLeft.y);
  const maxWidth = Math.max(1, Math.round(Math.max(widthA, widthB)));
  const heightA = Math.hypot(topRight.x - bottomRight.x, topRight.y - bottomRight.y);
  const heightB = Math.hypot(topLeft.x - bottomLeft.x, topLeft.y - bottomLeft.y);
  const maxHeight = Math.max(1, Math.round(Math.max(heightA, heightB)));

  const canvas = outputType === 'imagedata' ? null : createOutputCanvas(maxWidth, maxHeight);
  const ctx = canvas ? canvas.getContext('2d') : null;

  const srcPoints = [
    [topLeft.x, topLeft.y],
    [topRight.x, topRight.y],
    [bottomRight.x, bottomRight.y],
    [bottomLeft.x, bottomLeft.y]
  ];
  const dstPoints = [
    [0, 0],
    [maxWidth - 1, 0],
    [maxWidth - 1, maxHeight - 1],
    [0, maxHeight - 1]
  ];
  const perspectiveMatrix = getPerspectiveTransform(srcPoints, dstPoints);
  const imageData = await warpTransform(ctx, image, perspectiveMatrix, maxWidth, maxHeight, srcPoints, warpModule);
  return { canvas, imageData };
}

function invert3x3(m) {
  // Invert a 3x3 matrix
  const a = m[0][0], b = m[0][1], c = m[0][2];
  const d = m[1][0], e = m[1][1], f = m[1][2];
  const g = m[2][0], h = m[2][1], i = m[2][2];
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const D = -(b * i - c * h);
  const E = a * i - c * g;
  const F = -(a * h - b * g);
  const G = b * f - c * e;
  const H = -(a * f - c * d);
  const I = a * e - b * d;
  const det = a * A + b * B + c * C;
  if (det === 0) throw new Error('Singular matrix');
  return [
    [A / det, D / det, G / det],
    [B / det, E / det, H / det],
    [C / det, F / det, I / det]
  ];
}

/**
 * Samples one output row of the warp in JS, used when the WASM warp is not
 * available. It is its own function because V8 then
 * optimizes it as an ordinary hot function. As one nested loop inside
 * warpTransform it ran through on-stack replacement, was thrown out at the end
 * of every row, and on some runs stayed slow for the whole image (3 to 4x).
 */
function warpRow(
  dst, rowStart, outWidth, srcData, srcWidth,
  minSrcX, minSrcY, maxSrcX, maxSrcY,
  i00, i10, i20, iy1, iy2, iy3
) {
  for (let ox = 0; ox < outWidth; ox++) {
    const w = i20 * ox + iy3;
    const invW = 1 / w;
    const sx = (i00 * ox + iy1) * invW;
    const sy = (i10 * ox + iy2) * invW;

    // Clamp to source bounds
    const csx = sx < minSrcX ? minSrcX : sx > maxSrcX ? maxSrcX : sx;
    const csy = sy < minSrcY ? minSrcY : sy > maxSrcY ? maxSrcY : sy;

    // Bilinear interpolation
    const x0 = csx | 0;        // floor
    const y0 = csy | 0;
    const x1 = x0 < maxSrcX ? x0 + 1 : x0;
    const y1 = y0 < maxSrcY ? y0 + 1 : y0;
    const fx = csx - x0;
    const fy = csy - y0;
    const fx1 = 1 - fx;
    const fy1 = 1 - fy;

    const w00 = fx1 * fy1;
    const w10 = fx  * fy1;
    const w01 = fx1 * fy;
    const w11 = fx  * fy;

    const row0 = (y0 - minSrcY) * srcWidth - minSrcX;
    const row1 = (y1 - minSrcY) * srcWidth - minSrcX;
    const idx00 = (row0 + x0) << 2;
    const idx10 = (row0 + x1) << 2;
    const idx01 = (row1 + x0) << 2;
    const idx11 = (row1 + x1) << 2;

    const di = (rowStart + ox) << 2;
    dst[di]     = srcData[idx00]     * w00 + srcData[idx10]     * w10 + srcData[idx01]     * w01 + srcData[idx11]     * w11 + 0.5 | 0;
    dst[di + 1] = srcData[idx00 + 1] * w00 + srcData[idx10 + 1] * w10 + srcData[idx01 + 1] * w01 + srcData[idx11 + 1] * w11 + 0.5 | 0;
    dst[di + 2] = srcData[idx00 + 2] * w00 + srcData[idx10 + 2] * w10 + srcData[idx01 + 2] * w01 + srcData[idx11 + 2] * w11 + 0.5 | 0;
    dst[di + 3] = 255;
  }
}

/**
 * Whether the projective denominator changes sign over the output rectangle,
 * i.e. the mapping folds. That only happens for degenerate quads, e.g. two
 * corners almost on top of each other.
 */
function mappingFolds(inv, outWidth, outHeight) {
  const [, , [i20, i21, i22]] = inv;
  const lastX = outWidth - 1, lastY = outHeight - 1;
  const w = [i22, i20 * lastX + i22, i21 * lastY + i22, i20 * lastX + i21 * lastY + i22];
  return !w.every((v) => v > 0) && !w.every((v) => v < 0);
}

/**
 * Source pixel region a warp samples, as inclusive bounds clamped to the image.
 *
 * When the projective denominator has the same sign at all four output
 * corners, the output rectangle maps onto the quad itself, so only the quad's
 * bounding box is needed. For a 12 MP photo that is often a fraction of the
 * 48 MB a full read takes. The 1px margin absorbs floating point samples that
 * land a hair outside the quad, so clamping to it gives exactly the pixels a
 * full read would. A degenerate quad (e.g. two corners almost on top of each
 * other) folds the mapping and samples far outside the quad, so it gets the
 * whole image.
 */
function sampledRegion(inv, outWidth, outHeight, quad, imageWidth, imageHeight) {
  const whole = { minX: 0, minY: 0, maxX: imageWidth - 1, maxY: imageHeight - 1 };
  if (mappingFolds(inv, outWidth, outHeight)) return whole;

  const xs = quad.map((p) => p[0]);
  const ys = quad.map((p) => p[1]);
  const clamp = (v, max) => (v < 0 ? 0 : v > max ? max : v);
  return {
    minX: clamp(Math.floor(Math.min(...xs)) - 1, whole.maxX),
    minY: clamp(Math.floor(Math.min(...ys)) - 1, whole.maxY),
    maxX: clamp(Math.ceil(Math.max(...xs)) + 1, whole.maxX),
    maxY: clamp(Math.ceil(Math.max(...ys)) + 1, whole.maxY)
  };
}

/** Draws one region of an image source and returns its RGBA pixels. */
function readRegion(image, x, y, width, height) {
  const canvas = createScratchCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  // A 1:1 copy of whole pixels: smoothing changes nothing and costs time.
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(image, x, y, width, height, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height).data;
}

// Output size from which the warp is split over the worker pool. Below about
// 0.26 MP the round trip to the workers costs more than it saves (Chromium).
const PARALLEL_WARP_MIN_PIXELS = 1 << 18;

/** A blank ImageData from the canvas implementation in use. */
function blankImageData(width, height) {
  return createScratchCanvas(1, 1).getContext('2d').createImageData(width, height);
}

/**
 * Puts RGBA pixels at row y of a canvas without copying them into a new
 * ImageData first. Falls back to a copy where the ImageData constructor is
 * missing or is not the one the canvas accepts (e.g. a shim in Node).
 */
function putPixels(ctx, data, width, height, y) {
  try {
    ctx.putImageData(new ImageData(data, width, height), 0, y);
    return;
  } catch {
    // Copy below.
  }
  const imageData = ctx.createImageData(width, height);
  imageData.data.set(data);
  ctx.putImageData(imageData, 0, y);
}

/**
 * Warps the image into the output. With a context the result is drawn on it
 * and null is returned; without one (ctx null) the ImageData is returned.
 */
async function warpTransform(ctx, image, matrix, outWidth, outHeight, quad, warpModule) {
  // Pixel-level bilinear interpolation approach.
  // For each output pixel, compute the corresponding source coordinate via the
  // inverse perspective matrix, then sample the source image with bilinear
  // blending.  This replaces the 8 192-triangle Canvas 2D approach and is
  // both faster (no ctx.save/clip/setTransform/drawImage/restore per triangle)
  // and produces seamless output (no triangle-seam artifacts).

  const { width: imageWidth, height: imageHeight } = getImageSize(image);

  // Inverse matrix for mapping output coords → source coords
  const inv = invert3x3(matrix);
  // Destructure for tight inner loop
  const i00 = inv[0][0], i01 = inv[0][1], i02 = inv[0][2];
  const i10 = inv[1][0], i11 = inv[1][1], i12 = inv[1][2];
  const i20 = inv[2][0], i21 = inv[2][1], i22 = inv[2][2];

  // ImageData is already in memory and sampled in place over the whole image.
  // Other sources are drawn and read back, limited to the region samples hit.
  const inPlace = isImageData(image);
  const bounds = inPlace
    ? { minX: 0, minY: 0, maxX: imageWidth - 1, maxY: imageHeight - 1 }
    : sampledRegion(inv, outWidth, outHeight, quad, imageWidth, imageHeight);
  // Samples are clamped to these bounds.
  const minSrcX = bounds.minX, minSrcY = bounds.minY;
  const maxSrcX = bounds.maxX, maxSrcY = bounds.maxY;
  // srcData holds the region starting at (minSrcX, minSrcY), srcWidth px per row.
  const srcWidth = maxSrcX - minSrcX + 1;
  // Read on first use: the parallel warp reads its bands itself.
  let srcData = inPlace ? image.data : null;
  const readSource = () => (
    srcData ??= readRegion(image, minSrcX, minSrcY, srcWidth, maxSrcY - minSrcY + 1)
  );

  // The WASM warp blends in 16-bit fixed point (Q15 weights), so a channel can
  // differ from the JS warp by at most 1. It is the faster path when WASM is available.
  if (warpModule) {
    const folds = mappingFolds(inv, outWidth, outHeight);
    // The ImageData output, allocated by the first band that arrives.
    let full = null;
    if (!folds && outWidth * outHeight >= PARALLEL_WARP_MIN_PIXELS) {
      // A playing video can show a new frame between two draws, so its
      // region is read once here instead of being drawn band by band.
      const live = typeof HTMLVideoElement !== 'undefined' && image instanceof HTMLVideoElement;
      const source = inPlace || live ? { pixels: readSource(), width: srcWidth } : { image, read: readSource };
      const done = await warpWasmParallel(
        warpModule, source, bounds, inv, outWidth, outHeight,
        (row0, rows, band) => {
          if (ctx) putPixels(ctx, band, outWidth, rows, row0);
          else (full ??= blankImageData(outWidth, outHeight)).data.set(band, row0 * outWidth * 4);
        }
      );
      if (done) return full;
    }
    const pixels = warpWasm(warpModule, readSource(), srcWidth, bounds, inv, outWidth, outHeight, folds);
    if (pixels) {
      // pixels is a view into the warp's memory. Putting it on the canvas
      // needs no copy; ImageData handed to the caller gets its own buffer.
      if (!ctx) {
        const imageData = full ?? blankImageData(outWidth, outHeight);
        imageData.data.set(pixels);
        return imageData;
      }
      putPixels(ctx, pixels, outWidth, outHeight, 0);
      return null;
    }
  }

  readSource();
  const outData = ctx ? ctx.createImageData(outWidth, outHeight) : blankImageData(outWidth, outHeight);
  const dst = outData.data;
  for (let oy = 0; oy < outHeight; oy++) {
    // Precompute the y-dependent part of the inverse transform
    const iy1 = i01 * oy + i02;
    const iy2 = i11 * oy + i12;
    const iy3 = i21 * oy + i22;
    warpRow(
      dst, oy * outWidth, outWidth, srcData, srcWidth,
      minSrcX, minSrcY, maxSrcX, maxSrcY,
      i00, i10, i20, iy1, iy2, iy3
    );
  }

  if (!ctx) return outData;
  ctx.putImageData(outData, 0, 0);
  return null;
}


/**
 * Extract document with manual corner points (no detection).
 * @param {CanvasImageSource|ImageData} image Image, canvas, video, ImageBitmap, VideoFrame or ImageData
 * @param {Object} corners - Corner points object with topLeft, topRight, bottomRight, bottomLeft
 * @param {Object} options
 *   - output: 'canvas' | 'imagedata' | 'dataurl' (default: 'canvas')
 * @returns {Promise<{output, corners, success, message}>}
 */
export async function extractDocument(image, corners, options = {}) {
  const outputType = options.output || 'canvas';

  if (!corners || !corners.topLeft || !corners.topRight || !corners.bottomRight || !corners.bottomLeft) {
    return {
      output: null,
      corners: null,
      success: false,
      message: 'Invalid corner points provided'
    };
  }

  try {
    const { canvas, imageData } = await unwarpImage(image, corners, await loadWarpModule(), outputType);
    const output = await toOutput(canvas, imageData, outputType);

    return {
      output,
      corners,
      success: true,
      message: 'Document extracted successfully'
    };
  } catch (error) {
    return {
      output: null,
      corners,
      success: false,
      message: `Extraction failed: ${error.message}`
    };
  }
}

/**
 * Main entry point for document scanning.
 * @param {CanvasImageSource|ImageData} image Image, canvas, video, ImageBitmap, VideoFrame or ImageData
 * @param {Object} options
 *   - mode: 'detect' | 'extract' (default: 'detect')
 *   - output: 'canvas' | 'imagedata' | 'dataurl' (default: 'canvas')
 *   - debug: boolean
 *   - ...other detection options
 * @returns {Promise<{output, corners, contour, debug, success, message, timings}>}
 */
export async function scanDocument(image, options = {}) {
  const timings = [];
  const totalStart = performance.now();
  
  const mode = options.mode || 'detect';
  const outputType = options.output || 'canvas';
  const maxProcessingDimension = options.maxProcessingDimension || 800;
  const detector = options.detector || 'classical';
  // Start compiling the warp module while detection runs so extract mode does
  // not pay for compilation sequentially afterwards.
  const warpModulePromise = mode === 'extract' ? loadWarpModule() : null;

  let detection;
  let t0;

  if (detector === 'ml') {
    // Optional ML detector. Lazily imported so the classical build never bundles
    // the inference engine or the model loader. Classical-only users pay zero bytes.
    t0 = performance.now();
    const { detectDocumentMl } = await importMlDetector();
    detection = await detectDocumentMl(image, options.ml || {});
    timings.push({ step: 'ML Detection Total', ms: (performance.now() - t0).toFixed(2) });
    if (detection.timings) detection.timings.forEach(t => timings.push(t));
  } else {
    // Classical pipeline: downscale to RGBA, then feed straight into the WASM
    // Canny frame (converting to grayscale inside WASM without a JS round-trip).
    t0 = performance.now();
    const { rgbaData, scaleFactor, scaledDimensions } =
      prepareScaleRgba(image, maxProcessingDimension);
    timings.push({ step: 'Image Prep + Scale + Gray', ms: (performance.now() - t0).toFixed(2) });

    detection = await detectDocumentInternal(
      { rgba: rgbaData },
      scaledDimensions.width,
      scaledDimensions.height,
      scaleFactor,
      options
    );

    if (detection.timings) {
      detection.timings.forEach(t => timings.push(t));
    }
  }

  // The classical detector returns its best candidate even when that candidate
  // failed the geometry checks (useful as a starting point for the corner
  // editor). minDetectionConfidence lets callers such as live camera loops
  // treat weak candidates as "no document" instead.
  const minConfidence = options.minDetectionConfidence;
  if (
    detection.success &&
    typeof minConfidence === 'number' &&
    typeof detection.confidence === 'number' &&
    detection.confidence < minConfidence
  ) {
    // Round down so the message never shows a value that looks equal to the
    // threshold (0.499 would otherwise print as "0.50 is below 0.5").
    const shown = Math.floor(detection.confidence * 100) / 100;
    detection = {
      ...detection,
      success: false,
      message: `Best candidate confidence ${shown} is below minDetectionConfidence ${minConfidence}`
    };
  }

  if (!detection.success) {
    const totalEnd = performance.now();
    timings.unshift({ step: 'Total', ms: (totalEnd - totalStart).toFixed(2) });
    console.table(timings);
    return {
      output: null,
      corners: null,
      contour: null,
      confidence: detection.confidence ?? null,
      isValid: detection.isValid ?? null,
      score: detection.score ?? null,
      debug: detection.debug,
      success: false,
      message: detection.message || 'No document detected',
      timings
    };
  }

  // 'detect' only returns the detection info, no image processing
  let output = null;

  if (mode === 'extract') {
    // Return only the cropped/warped document
    t0 = performance.now();
    const { canvas, imageData } = await unwarpImage(image, detection.corners, await warpModulePromise, outputType);
    timings.push({ step: 'Perspective Transform', ms: (performance.now() - t0).toFixed(2) });

    t0 = performance.now();
    output = await toOutput(canvas, imageData, outputType);
    timings.push({ step: 'Output Conversion', ms: (performance.now() - t0).toFixed(2) });
  }

  const totalEnd = performance.now();
  timings.unshift({ step: 'Total', ms: (totalEnd - totalStart).toFixed(2) });
  console.table(timings);

  return {
    output,
    corners: detection.corners,
    contour: detection.contour ?? null,
    confidence: detection.confidence ?? null,
    isValid: detection.isValid ?? null,
    score: detection.score ?? null,
    debug: detection.debug,
    success: true,
    message: 'Document detected',
    timings
  };
}