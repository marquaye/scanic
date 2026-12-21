// @vitest-environment node
//
// cannyEdgeDetector has two implementations of the same pipeline: the default
// step-by-step path (WASM blur/NMS/dilation, JS gradients + hysteresis) and the
// `useWasmFullCanny` fast path, which keeps every stage inside WASM linear
// memory. They must agree bit for bit - that equivalence is what makes the fast
// path safe to opt into (and, eventually, to default to).
import { describe, it, expect } from 'vitest';
import {
  cannyEdgeDetector,
  computeAdaptiveThresholds,
  convertToGrayscale,
  createCannyFrame,
  createCannyFrameFromRgba,
  gradientMagnitudeHistogramJs,
  initializeWasm,
  rgbaToGrayscale,
  rgbaToGrayscaleJs
} from './edgeDetection.js';
import { contoursFromWasmEncoding, detectDocumentContour } from './contourDetection.js';
import {
  blur as wasmBlur,
  canny_edge_detector_full as wasmFullCanny,
  gradient_magnitude_histogram as wasmGradientHistogram,
  rgba_to_grayscale as wasmRgbaToGrayscale
} from '../wasm_blur/pkg/wasm_blur.js';

const WIDTH = 64;
const HEIGHT = 48;

// A bright rectangle on a dark background: strong, unambiguous edges.
function makeGrayscale() {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const inside = x >= 12 && x < 52 && y >= 10 && y < 38;
      const v = inside ? 230 : 20;
      const i = (y * WIDTH + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = v;
      data[i + 3] = 255;
    }
  }
  return convertToGrayscale({ data, width: WIDTH, height: HEIGHT });
}

const baseOptions = {
  width: WIDTH,
  height: HEIGHT,
  skipGrayscale: true,
  lowThreshold: 75,
  highThreshold: 200,
  kernelSize: 5,
  sigma: 0
};

describe('cannyEdgeDetector WASM fast path', () => {
  for (const applyDilation of [false, true]) {
    it(`matches the step-by-step path (applyDilation: ${applyDilation})`, async () => {
      const grayscale = makeGrayscale();
      const options = { ...baseOptions, applyDilation };

      const stepByStep = await cannyEdgeDetector(grayscale, { ...options });
      const fullWasm = await cannyEdgeDetector(grayscale, { ...options, useWasmFullCanny: true });

      expect(fullWasm.length).toBe(WIDTH * HEIGHT);
      expect(Array.from(fullWasm)).toEqual(Array.from(stepByStep));
      // Sanity: the rectangle really does produce edges.
      expect(stepByStep.some((v) => v === 255)).toBe(true);
    });
  }

  it('agrees with the step-by-step path on adaptive thresholds too', async () => {
    const grayscale = makeGrayscale();
    const options = { width: WIDTH, height: HEIGHT, skipGrayscale: true };

    const stepByStep = await cannyEdgeDetector(grayscale, { ...options });
    const fullWasm = await cannyEdgeDetector(grayscale, { ...options, useWasmFullCanny: true });

    expect(Array.from(fullWasm)).toEqual(Array.from(stepByStep));
  });
});

// A tilted bright quad on a noisy background, so the gradient takes every
// direction and non-maximum suppression goes through all four of its cases.
function makeNoisyGrayscale(width, height) {
  const gray = new Uint8ClampedArray(width * height);
  let seed = 12345;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      const noise = (seed >>> 16) % 40;
      // Inside a diamond rotated about the centre.
      const u = Math.abs(x - width / 2) * 0.8 + Math.abs(y - height / 2) * 0.6;
      gray[y * width + x] = (u < Math.min(width, height) * 0.3 ? 200 : 60) + noise - 20;
    }
  }
  return gray;
}

// createCannyFrame computes blur, gradients and NMS once and reuses them for
// every cascade pass. Each pass must still get exactly the edges a full Canny
// run would give it.
describe('createCannyFrame', () => {
  const passes = [
    { lowThreshold: 40, highThreshold: 120, applyDilation: true, dilationKernelSize: 3 },
    { lowThreshold: 40, highThreshold: 120, applyDilation: true, dilationKernelSize: 5 },
    { lowThreshold: 40, highThreshold: 120, applyDilation: false, dilationKernelSize: 3 },
    { lowThreshold: 60, highThreshold: 180, applyDilation: true, dilationKernelSize: 3 },
    { lowThreshold: 10, highThreshold: 30, applyDilation: true, dilationKernelSize: 3 }
  ];

  // The reference is the step by step path (WASM blur and f32 NMS, JS
  // hysteresis), an implementation independent of the frame's u16 hysteresis.
  for (const L2gradient of [false, true]) {
    it(`matches the step by step Canny for every pass (L2gradient: ${L2gradient})`, async () => {
      const width = 97;
      const height = 71;
      const grayscale = makeNoisyGrayscale(width, height);
      const frame = await createCannyFrame(grayscale, width, height, { L2gradient });
      expect(frame).not.toBeNull();
      try {
        for (const pass of passes) {
          const expected = await cannyEdgeDetector(grayscale, {
            width, height, skipGrayscale: true, useWasmFullCanny: false, L2gradient, ...pass
          });
          const actual = frame.edges(pass);
          expect(actual).toBeInstanceOf(Uint8ClampedArray);
          expect(Array.from(actual), JSON.stringify(pass)).toEqual(Array.from(expected));
        }
      } finally {
        frame.free();
      }
    });
  }

  it('swaps reversed thresholds like cannyEdgeDetector does', async () => {
    const grayscale = makeNoisyGrayscale(40, 30);
    const frame = await createCannyFrame(grayscale, 40, 30);
    try {
      const swapped = frame.edges({ lowThreshold: 120, highThreshold: 40 });
      const ordered = frame.edges({ lowThreshold: 40, highThreshold: 120 });
      expect(Array.from(swapped)).toEqual(Array.from(ordered));
    } finally {
      frame.free();
    }
  });

  it('matches the step by step Canny for fractional and out of range thresholds', async () => {
    const width = 61;
    const height = 47;
    const grayscale = makeNoisyGrayscale(width, height);
    const frame = await createCannyFrame(grayscale, width, height);
    try {
      for (const [lowThreshold, highThreshold] of [[39.5, 120.25], [0, 0], [-5, 3000], [2041, 5000], [NaN, 120]]) {
        const pass = { lowThreshold, highThreshold, applyDilation: false };
        const expected = await cannyEdgeDetector(grayscale, {
          width, height, skipGrayscale: true, useWasmFullCanny: false, ...pass
        });
        expect(Array.from(frame.edges(pass)), JSON.stringify(pass)).toEqual(Array.from(expected));
        if (pass.lowThreshold === 39.5) expect(expected.some((v) => v === 255)).toBe(true);
      }
    } finally {
      frame.free();
    }
  });

  it('traces the same contours in place as detectDocumentContour on its edges', async () => {
    const width = 97;
    const height = 71;
    const grayscale = makeNoisyGrayscale(width, height);
    const frame = await createCannyFrame(grayscale, width, height);
    try {
      for (const minArea of [1, 50, 400]) {
        const pass = { lowThreshold: 40, highThreshold: 120, applyDilation: true, dilationKernelSize: 3 };
        frame.computeEdges(pass);
        const traced = contoursFromWasmEncoding(frame.contours(4, minArea), minArea);
        const edges = frame.takeEdges();
        expect(Array.from(edges)).toEqual(Array.from(frame.edges(pass)));
        const expected = detectDocumentContour(edges, { minArea, width, height });
        const shape = (list) => list.map((c) => ({ area: c.area, points: c.points.map((p) => [p.x, p.y]) }));
        expect(shape(traced), `minArea ${minArea}`).toEqual(shape(expected));
      }
    } finally {
      frame.free();
    }
  });

  it('builds the same gradient histogram as the JS version', async () => {
    const width = 97;
    const height = 71;
    const grayscale = makeNoisyGrayscale(width, height);
    const frame = await createCannyFrame(grayscale, width, height);
    try {
      const fromFrame = frame.gradientHistogram();
      const fromJs = gradientMagnitudeHistogramJs(grayscale, width, height);
      expect(fromFrame.length).toBe(1024);
      expect(Array.from(fromFrame)).toEqual(Array.from(fromJs));
      // The noisy frame fills many bins, so the comparison is not trivial.
      expect(fromJs.filter((v) => v > 0).length).toBeGreaterThan(50);
      expect(computeAdaptiveThresholds(grayscale, width, height, fromFrame))
        .toEqual(computeAdaptiveThresholds(grayscale, width, height, fromJs));
    } finally {
      frame.free();
    }
  });

  it('builds the same gradient histogram as the JS version on 1 to 3 pixel wide frames', async () => {
    await initializeWasm();
    for (const width of [1, 2, 3]) {
      for (const height of [1, 2, 3, 5, 40]) {
        const grayscale = makeNoisyGrayscale(width, height);
        const fromWasm = wasmGradientHistogram(grayscale, width, height);
        const fromJs = gradientMagnitudeHistogramJs(grayscale, width, height);
        expect(fromWasm.length, `${width}x${height}`).toBe(1024);
        expect(Array.from(fromWasm), `${width}x${height}`).toEqual(Array.from(fromJs));
      }
    }
  });

  it('traces no contours before computeEdges and after takeEdges', async () => {
    const grayscale = makeNoisyGrayscale(40, 30);
    const frame = await createCannyFrame(grayscale, 40, 30);
    try {
      expect(Array.from(frame.contours(4, 0))).toEqual([0]);
      frame.computeEdges({ lowThreshold: 40, highThreshold: 120 });
      expect(frame.contours(4, 0)[0]).toBeGreaterThan(0);
      frame.takeEdges();
      expect(Array.from(frame.contours(4, 0))).toEqual([0]);
      expect(contoursFromWasmEncoding(frame.contours(4, 0), 0)).toEqual([]);
    } finally {
      frame.free();
    }
  });

  it('handles tiny frames without trapping', async () => {
    for (const [w, h] of [[0, 0], [1, 1], [2, 2], [3, 3], [10, 1], [1, 10]]) {
      const frame = await createCannyFrame(new Uint8Array(w * h).fill(100), w, h);
      try {
        expect(frame.edges({ lowThreshold: 40, highThreshold: 120 }).length, `${w}x${h}`).toBe(w * h);
        frame.computeEdges({ lowThreshold: 40, highThreshold: 120 });
        expect(frame.contours(4, 0)[0], `${w}x${h}`).toBe(0);
        expect(frame.takeEdges().length, `${w}x${h}`).toBe(w * h);
        expect(frame.gradientHistogram().length, `${w}x${h}`).toBeGreaterThan(0);
      } finally {
        frame.free();
      }
    }
  });

  it('produces identical edges, histograms and contours from RGBA as from grayscale across cascade passes', async () => {
    const width = 97;
    const height = 71;
    const rgba = new Uint8ClampedArray(width * height * 4);
    let state = 0x12345678;
    for (let i = 0; i < rgba.length; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      rgba[i] = state >>> 24;
    }
    const grayscale = rgbaToGrayscale(rgba);
    const fromGray = await createCannyFrame(grayscale, width, height);
    const fromRgba = await createCannyFrameFromRgba(rgba, width, height);
    try {
      expect(Array.from(fromRgba.gradientHistogram())).toEqual(Array.from(fromGray.gradientHistogram()));
      // Exercises dilated -> different kernel -> no-dilation -> new threshold
      // reuse of scratch buffers and hysteresis cache on the same frame.
      const passes = [
        { lowThreshold: 40, highThreshold: 120, applyDilation: true, dilationKernelSize: 3 },
        { lowThreshold: 40, highThreshold: 120, applyDilation: true, dilationKernelSize: 5 },
        { lowThreshold: 40, highThreshold: 120, applyDilation: false, dilationKernelSize: 3 },
        { lowThreshold: 60, highThreshold: 180, applyDilation: true, dilationKernelSize: 3 }
      ];
      for (const pass of passes) {
        fromGray.computeEdges(pass);
        fromRgba.computeEdges(pass);
        expect(Array.from(fromRgba.contours(4, 10))).toEqual(Array.from(fromGray.contours(4, 10)));
        expect(Array.from(fromRgba.takeEdges())).toEqual(Array.from(fromGray.takeEdges()));
      }
    } finally {
      fromGray.free();
      fromRgba.free();
    }
  });
});

// Called on the WASM exports directly: cannyEdgeDetector would swallow a trap
// and quietly fall back to JS, which is exactly what must not hide here.
describe('WASM on tiny images', () => {
  const sizes = [[0, 0], [1, 1], [1, 5], [2, 2], [3, 3], [2, 10], [10, 1], [4, 4]];

  for (const kernelSize of [3, 5, 7]) {
    it(`runs the full Canny without trapping (kernel ${kernelSize})`, async () => {
      await initializeWasm();
      for (const [w, h] of sizes) {
        const input = new Uint8Array(w * h).fill(100);
        for (const dilationKernelSize of [3, 5]) {
          const edges = wasmFullCanny(input, w, h, 40, 120, kernelSize, 0, false, true, dilationKernelSize);
          expect(edges.length, `${w}x${h} dilation ${dilationKernelSize}`).toBe(w * h);
        }
      }
    });
  }

  it('blurs a uniform image to the same value, first column included (kernel 3)', async () => {
    await initializeWasm();
    const out = wasmBlur(new Uint8Array(8 * 8).fill(100), 8, 8, 3, 0);
    expect(Array.from(out).every((v) => v === 100)).toBe(true);
  });
});

describe('computeAdaptiveThresholds', () => {
  it('keeps the fallback pivot on a frame with no gradient at all', () => {
    const flat = new Uint8ClampedArray(32 * 32).fill(128);
    expect(computeAdaptiveThresholds(flat, 32, 32)).toEqual({ lowThreshold: 38, highThreshold: 113 });
  });

  it('keeps high above low on a near-flat, noisy frame', () => {
    // Faint +-1 noise, like a covered lens: tiny gradients only.
    const noisy = new Uint8ClampedArray(32 * 32);
    for (let i = 0; i < noisy.length; i++) noisy[i] = 128 + ((i * 7919) % 3) - 1;
    const { lowThreshold, highThreshold } = computeAdaptiveThresholds(noisy, 32, 32);
    expect(lowThreshold).toBe(5);
    expect(highThreshold).toBeGreaterThanOrEqual(10);
  });

  it('matches what cannyEdgeDetector computes when thresholds are left unset', async () => {
    const grayscale = makeGrayscale();
    const { lowThreshold, highThreshold } = computeAdaptiveThresholds(grayscale, WIDTH, HEIGHT);
    const options = { width: WIDTH, height: HEIGHT, skipGrayscale: true, useWasmFullCanny: true };

    const implicit = await cannyEdgeDetector(grayscale, { ...options });
    const explicit = await cannyEdgeDetector(grayscale, { ...options, lowThreshold, highThreshold });
    expect(Array.from(explicit)).toEqual(Array.from(implicit));
  });
});

// The Q16 kernel of create_gaussian_kernel_fixed in gaussian_blur.rs, with the
// same f32 operations in the same order.
function gaussianKernelFixed(size, sigma) {
  const f = Math.fround;
  let s = f(sigma);
  if (s <= 0) s = f(f(f(0.3) * f(f((size - 1) * 0.5) - 1)) + f(0.8));
  const half = Math.floor(size / 2);
  const negInv2SigmaSq = f(-1 / f(f(2 * s) * s));
  const values = [];
  let sum = 0;
  for (let i = 0; i < size; i++) {
    const x = i - half;
    const v = f(Math.exp(f(f(x * x) * negInv2SigmaSq)));
    values.push(v);
    sum = f(sum + v);
  }
  const invSum = f(1 / sum);
  return values.map((v) => BigInt(Math.trunc(f(f(f(v * invSum) * 65536) + 0.5))));
}

// horizontal_clamped and vertical_clamped from gaussian_blur.rs: the
// definition every SIMD path of the blur must reproduce exactly.
function referenceBlur(src, width, height, kernelSize, sigma) {
  const kernel = gaussianKernelFixed(kernelSize, sigma);
  const half = Math.floor(kernelSize / 2);
  const clamp = (v, max) => Math.min(Math.max(v, 0), max);
  const horizontal = new Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0n;
      for (let i = 0; i < kernelSize; i++) {
        sum += BigInt(src[y * width + clamp(x + i - half, width - 1)]) * kernel[i];
      }
      horizontal[y * width + x] = sum >> 8n;
    }
  }
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0n;
      for (let i = 0; i < kernelSize; i++) {
        sum += horizontal[clamp(y + i - half, height - 1) * width + x] * kernel[i];
      }
      const v = sum >> 24n;
      out[y * width + x] = Number(v > 255n ? 255n : v);
    }
  }
  return out;
}

describe('WASM blur', () => {
  // Widths below 16 + k take the u32 plane path, the others the u16 ring path;
  // 16 + k + 7 also leaves a scalar tail after the last SIMD step.
  it('matches the reference formula on the u16 and u32 paths', async () => {
    await initializeWasm();
    const next = (() => {
      let seed = 2024;
      return () => (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24;
    })();
    let compared = 0;
    for (const kernelSize of [1, 3, 5, 7, 9, 15]) {
      for (const sigma of [0, 0.3, 50]) {
        for (const width of [16 + kernelSize - 1, 16 + kernelSize, 16 + kernelSize + 7]) {
          for (const height of [2, 5]) {
            const src = new Uint8Array(width * height);
            for (let i = 0; i < src.length; i++) src[i] = next();
            const label = `kernel ${kernelSize} sigma ${sigma} ${width}x${height}`;
            expect(Array.from(wasmBlur(src, width, height, kernelSize, sigma)), label)
              .toEqual(Array.from(referenceBlur(src, width, height, kernelSize, sigma)));
            compared++;
          }
        }
      }
    }
    expect(compared).toBe(108);
  });
});

describe('rgbaToGrayscale', () => {
  it('gives the same bytes from WASM and JS, pixel counts that are not multiples of 16 included', async () => {
    await initializeWasm();
    let seed = 77;
    for (const pixels of [1, 15, 16, 17, 33, 1037]) {
      const rgba = new Uint8ClampedArray(pixels * 4);
      for (let i = 0; i < rgba.length; i++) rgba[i] = (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24;
      const fromJs = Array.from(rgbaToGrayscaleJs(rgba));
      expect(Array.from(wasmRgbaToGrayscale(rgba)), `${pixels} pixels`).toEqual(fromJs);
      expect(Array.from(rgbaToGrayscale(rgba)), `${pixels} pixels`).toEqual(fromJs);
      expect(Array.from(convertToGrayscale({ data: rgba, width: pixels, height: 1 })), `${pixels} pixels`).toEqual(fromJs);
    }
  });
});
