// @vitest-environment node
//
// The Suzuki tracer exists twice: once in JS (src/contourDetection.js) and once
// in Rust (wasm_blur/src/contours.rs). detectDocumentContour prefers the WASM
// one and silently falls back, so a regression there would be invisible. These
// tests pin that both produce exactly the same contours.
//
// The JS path is reachable because findContoursWasm returns null until the
// module is instantiated, so anything traced before initializeWasm() uses JS.
// The fixtures are therefore built in plain JS: cannyEdgeDetector would load
// the module. Each trace also checks debug.labels, which is null only when the
// WASM tracer ran.
import { describe, it, expect, beforeAll } from 'vitest';
import {
  coordinatesPerimeter,
  detectDocumentContour,
  simplificationTree,
  simplifyFromTree
} from './contourDetection.js';
import { initializeWasm, findContoursWasm, dilateEdges } from './edgeDetection.js';

// Deterministic pseudo random numbers in [0, 1).
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1103515245 + 12345) >>> 0;
    return (state >>> 8) / 16777216;
  };
}

// The outline of a rotated quad and of a smaller box, plus some speckle,
// dilated like the Canny output: several contours, outer and hole borders,
// corners in every direction, and collinear runs for CHAIN_APPROX_SIMPLE.
function quadEdges(width, height) {
  const inside = (x, y) => {
    const skewed = x - Math.floor((y - 8) * 0.35);
    return y >= 8 && y < 60 && x >= 10 && x < 80 && skewed > 14 && skewed < 70;
  };
  const box = (x, y) => x >= 30 && x < 50 && y >= 20 && y < 34;
  const edges = new Uint8ClampedArray(width * height);
  for (let y = 0; y < height - 1; y++) {
    for (let x = 0; x < width - 1; x++) {
      const differs = (f) => f(x, y) !== f(x + 1, y) || f(x, y) !== f(x, y + 1);
      if (differs(inside) || differs(box)) edges[y * width + x] = 255;
    }
  }
  for (let i = 0; i < 40; i++) edges[((i * 104729) % height) * width + ((i * 7919) % width)] = 255;
  return dilateEdges(edges, width, height, 3);
}

// Undilated maps: one pixel wide lines, spurs, isolated pixels and pixels on
// the image border. Many of their contours enclose less than one pixel.
function thinEdges(width, height, seed) {
  const next = random(seed);
  const edges = new Uint8ClampedArray(width * height);
  const put = (x, y) => {
    if (x >= 0 && y >= 0 && x < width && y < height) edges[y * width + x] = 255;
  };
  for (let x = 2; x < width - 2; x++) put(x, Math.min(3, height - 1)); // horizontal line
  for (let i = 0; i < 9; i++) put(5 + i, 6 + i); // diagonal line
  for (let i = 0; i < 4; i++) put(8, Math.min(3, height - 1) + i); // spur off the line
  put(1, height - 2); // isolated pixel
  put(width - 1, 0); // corner pixels
  put(0, height - 1);
  for (let x = 0; x < width; x += 2) put(x, height - 1); // dotted bottom border
  for (let y = 0; y < height; y++) put(width - 1, y); // right border
  // Crosses and L shapes made of one pixel lines.
  for (let i = 0; i < 4; i++) {
    const cx = Math.floor(next() * width);
    const cy = Math.floor(next() * height);
    for (let d = -2; d <= 2; d++) {
      put(cx + d, cy);
      put(cx, cy + d);
    }
    const lx = Math.floor(next() * width);
    const ly = Math.floor(next() * height);
    for (let d = 0; d < 4; d++) {
      put(lx, ly + d);
      put(lx + d, ly + 3);
    }
  }
  // Short random walks.
  for (let walk = 0; walk < 8; walk++) {
    let x = Math.floor(next() * width);
    let y = Math.floor(next() * height);
    for (let step = 0; step < 25; step++) {
      put(x, y);
      const d = Math.floor(next() * 8);
      x += [0, 1, 1, 1, 0, -1, -1, -1][d];
      y += [-1, -1, 0, 1, 1, 1, 0, -1][d];
    }
  }
  return edges;
}

// Random noise: thousands of tiny contours, many of them zero area.
function noiseEdges(width, height, seed) {
  const next = random(seed);
  const edges = new Uint8ClampedArray(width * height);
  for (let i = 0; i < edges.length; i++) edges[i] = next() < 0.35 ? 255 : 0;
  return edges;
}

const QUAD = { name: 'dilated quad 96x72', width: 96, height: 72, edges: quadEdges(96, 72) };

// Widths that are not multiples of 16 exercise the partial last step of the
// sixteen pixel raster scan.
const THIN_AND_ODD = [];
for (const [width, height] of [[97, 71], [17, 5], [33, 9], [16, 16], [15, 3], [31, 1], [2, 7], [1, 1]]) {
  THIN_AND_ODD.push({ name: `thin ${width}x${height}`, width, height, edges: thinEdges(width, height, width * 31 + height) });
  THIN_AND_ODD.push({ name: `noise ${width}x${height}`, width, height, edges: noiseEdges(width, height, width * 17 + height) });
}
THIN_AND_ODD.push({ name: 'dilated quad 97x71', width: 97, height: 71, edges: quadEdges(97, 71) });

// Every contour the tracer keeps (debug runs skip the area filter), as plain data.
function trace({ width, height, edges }, minArea = 1) {
  const debug = {};
  const contours = detectDocumentContour(edges, { width, height, minArea, debug });
  const shape = (c) => ({
    id: c.id,
    isOuter: c.isOuter,
    area: c.area,
    boundingBox: { ...c.boundingBox },
    points: c.points.map((p) => [p.x, p.y])
  });
  return { usedJs: debug.labels !== null, raw: debug.rawContours.map(shape), final: contours.map(shape) };
}

describe('contour detection: WASM vs JS tracer', () => {
  const fromJs = new Map();

  beforeAll(() => {
    // Before initializeWasm() the WASM tracer is unavailable, so this is JS.
    expect(findContoursWasm(new Uint8ClampedArray(4), 2, 2, 4)).toBeNull();
    for (const fixture of [QUAD, ...THIN_AND_ODD]) fromJs.set(fixture.name, trace(fixture));
  });

  it('produces identical contours from both implementations', async () => {
    await initializeWasm();
    expect(findContoursWasm(QUAD.edges, QUAD.width, QUAD.height, 4)).not.toBeNull(); // WASM path is live

    const js = fromJs.get(QUAD.name);
    const wasm = trace(QUAD);
    expect(js.usedJs).toBe(true);
    expect(wasm.usedJs).toBe(false);

    // The fixture has to be non trivial for the comparison to mean anything.
    expect(js.final.length).toBeGreaterThan(3);
    expect(wasm.final).toEqual(js.final);
    expect(wasm.raw).toEqual(js.raw);
  });

  it('agrees on odd sizes, thin undilated lines, tiny contours and border pixels', async () => {
    await initializeWasm();
    let tiny = 0;
    for (const fixture of THIN_AND_ODD) {
      const js = fromJs.get(fixture.name);
      const wasm = trace(fixture);
      expect(js.usedJs, fixture.name).toBe(true);
      expect(wasm.usedJs, fixture.name).toBe(false);
      expect(wasm.raw, fixture.name).toEqual(js.raw);
      expect(wasm.final, fixture.name).toEqual(js.final);
      tiny += js.raw.filter((c) => c.area < 1).length;
    }
    // Lines, spurs and specks give contours that enclose (almost) nothing,
    // which minArea 1 would drop; the comparison above must have covered some.
    expect(tiny).toBeGreaterThan(10);
  });

  it('applies the same min-area filter and area ordering', async () => {
    await initializeWasm();
    const { width, height, edges } = QUAD;
    const all = detectDocumentContour(edges, { width, height, minArea: 1 });
    const big = detectDocumentContour(edges, { width, height, minArea: 500 });

    expect(big.length).toBeLessThan(all.length);
    expect(big.length).toBeGreaterThan(0);
    expect(big.every((c) => c.area >= 500)).toBe(true);
    for (let i = 1; i < all.length; i++) {
      expect(all[i - 1].area).toBeGreaterThanOrEqual(all[i].area);
    }
  });
});

// The corner search builds one RDP tree for the smallest epsilon and replays
// it for the larger ones. A replay must keep exactly the points a tree built
// for that epsilon keeps, ties between equally far points included.
describe('simplifyFromTree', () => {
  it('replays any larger epsilon like a fresh tree, on tie heavy integer contours', () => {
    const next = random(4242);
    let compared = 0;
    for (let t = 0; t < 300; t++) {
      const n = 5 + Math.floor(next() * 60);
      const xy = new Int32Array(n * 2);
      // A small coordinate range makes many points equally far from a segment.
      for (let i = 0; i < xy.length; i++) xy[i] = Math.floor(next() * 12);
      const perimeter = coordinatesPerimeter(xy);
      const e0 = 0.02 * perimeter;
      const tree = simplificationTree(xy, e0);
      for (const factor of [1, 1.3, 1.6, 2, 3, 6]) {
        const epsilon = 0.02 * factor * perimeter;
        const replayed = simplifyFromTree(tree, epsilon);
        const fresh = simplifyFromTree(simplificationTree(xy, epsilon), epsilon);
        expect(replayed, `contour ${t} factor ${factor}`).toEqual(fresh);
        compared++;
      }
    }
    expect(compared).toBe(1800);
  });
});
