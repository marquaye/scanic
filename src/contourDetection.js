/**
 * Pure JavaScript implementation of contour detection algorithms
 * Based on Suzuki, S. and Abe, K. (1985). Topological structural analysis of digitized binary images by border following.
 * Replaces the previous flood-fill based connected components analysis.
 */

import { DEFAULTS } from './constants.js';
import { findContoursWasm } from './edgeDetection.js';

// Constants for different retrieval modes (subset of OpenCV)
const RETR_EXTERNAL = 0;
const RETR_LIST = 1;
// Constants for different approximation methods (subset of OpenCV)
const CHAIN_APPROX_SIMPLE = 2;

// Deltas for 8-connectivity neighborhood checks (0-7 clockwise from top).
// Must match wasm_blur/src/contours.rs.
const DX = [0, 1, 1, 1, 0, -1, -1, -1];
const DY = [-1, -1, 0, 1, 1, 1, 0, -1];
const EAST = 2;
const WEST = 6;

/**
 * Detects contours in a binary edge image using Suzuki's border following algorithm.
 * @param {Uint8ClampedArray} edges - Binary edge image (pixels > 0 are foreground)
 * @param {Object} options - Configuration options
 * @param {number} [options.width] - Image width (required if not square)
 * @param {number} [options.height] - Image height (required if not square)
 * @param {number} [options.mode=RETR_LIST] - Contour retrieval mode (RETR_EXTERNAL or RETR_LIST)
 * @param {number} [options.method=CHAIN_APPROX_SIMPLE] - Contour approximation method (1=none, or CHAIN_APPROX_SIMPLE)
 * @param {number} [options.minArea=DEFAULTS.MIN_CONTOUR_AREA] - Minimum contour area filter (applied after detection)
 * @param {Object} [options.debug] - Optional debug object to store intermediate results
 * @returns {Array} Array of contours, each contour is an array of points {x, y}. Sorted by area (largest first).
 */
export function detectDocumentContour(edges, options = {}) {
  const width = options.width || Math.sqrt(edges.length);
  const height = options.height || edges.length / width;
  const mode = options.mode !== undefined ? options.mode : RETR_LIST;
  const method = options.method !== undefined ? options.method : CHAIN_APPROX_SIMPLE;
  const minArea = options.minArea || DEFAULTS.MIN_CONTOUR_AREA;

  // WASM traces the borders and hands back only the simplified polygons, which
  // keeps the edge map from being walked in JS at all. It also measures area
  // and bounding box (the same numbers calculateContourArea and
  // calculateBoundingBox give) and applies the min-area filter, so the
  // thousands of tiny contours a busy edge map yields never cross into JS.
  // Sorting stays here. Debug runs keep every contour for rawContours.
  const minPoints = method === CHAIN_APPROX_SIMPLE ? 4 : DEFAULTS.MIN_CONTOUR_POINTS;
  if (mode === RETR_LIST && method === CHAIN_APPROX_SIMPLE) {
    const encoded = findContoursWasm(edges, width, height, minPoints, options.debug ? -Infinity : minArea);
    if (encoded) {
      return finishContours(decodeWasmContours(encoded), minArea, options, null, true);
    }
  }

  // Padded label map, so every neighbour of an image pixel exists.
  // 0: background
  // 1: foreground not yet on a followed border
  // +NBD / -NBD: on border number NBD (2, 3, ...); negative when the pixel's
  //   east neighbour is background, which stops the border from being started
  //   again (Suzuki-Abe step 3.4).
  const paddedWidth = width + 2;
  const paddedHeight = height + 2;
  const labels = new Int32Array(paddedWidth * paddedHeight); // Initialized to 0

  // Copy edges data to the label map, mapping foreground pixels to 1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (edges[y * width + x] > 0) {
        labels[(y + 1) * paddedWidth + (x + 1)] = 1;
      }
    }
  }

  const contours = [];
  let nbd = 1; // border numbers start at 2

  // Allocated once per image and reused by every trace.
  const tracedPoints = createPointBuffer();
  const keptIndices = [];

  // Raster scan (Suzuki-Abe step 2)
  for (let y = 1; y <= height; y++) {
    for (let x = 1; x <= width; x++) {
      const p = y * paddedWidth + x;
      const label = labels[p];
      if (label === 0) continue; // borders only start on foreground pixels

      // An outer border starts at an unfollowed pixel with background to its
      // west, a hole border at a pixel not marked -NBD with background to its east.
      let firstZero;
      if (label === 1 && labels[p - 1] === 0) {
        firstZero = WEST;
      } else if (label >= 1 && labels[p + 1] === 0) {
        firstZero = EAST;
      } else {
        continue;
      }
      const isOuter = firstZero === WEST;

      // RETR_EXTERNAL: hole borders are not followed.
      if (mode === RETR_EXTERNAL && !isOuter) continue;

      nbd++;
      traceBorder(labels, paddedWidth, x, y, firstZero, nbd, tracedPoints);

      if (method === CHAIN_APPROX_SIMPLE) {
        simplifyChainApproxSimple(tracedPoints, keptIndices);
      } else {
        keptIndices.length = 0;
        for (let i = 0; i < tracedPoints.count; i++) keptIndices.push(i);
      }

      if (keptIndices.length >= minPoints) {
        // Materialize once, dropping the padding offset in the same pass.
        const data = tracedPoints.data;
        const adjustedPoints = new Array(keptIndices.length);
        for (let i = 0; i < keptIndices.length; i++) {
          const offset = keptIndices[i] * 2;
          adjustedPoints[i] = { x: data[offset] - 1, y: data[offset + 1] - 1 };
        }
        contours.push({ id: nbd, points: adjustedPoints, isOuter });
      }
    }
  }

  return finishContours(contours, minArea, options, labels);
}

/**
 * Contours from an encoding the WASM tracer produced on its own edge map (the
 * Canny frame traces the edges it keeps). The same contours
 * detectDocumentContour returns for those edges with the default mode and
 * method, when the tracer got the same minArea and 4 as minPoints.
 * @param {Int32Array} encoded
 * @param {number} minArea
 * @returns {Array} Contours sorted by area (largest first)
 */
export function contoursFromWasmEncoding(encoded, minArea) {
  return finishContours(decodeWasmContours(encoded), minArea, {}, null, true);
}

/**
 * Decodes the flat contour encoding produced by the WASM tracer.
 * Layout: [count, (id, isOuter, pointCount, area2Low, area2High,
 *                  minX, minY, maxX, maxY, x0, y0, ...) * count]
 *
 * The tracer measures area (twice the shoelace area, exact in i64) and the
 * bounding box, the same numbers calculateContourArea and
 * calculateBoundingBox give for integer points, and `points` is a lazy
 * getter. A busy edge map yields large contours, but only the handful that
 * survive the area sort are ever inspected, mostly through `coords`.
 */
function decodeWasmContours(encoded) {
  const contours = [];
  const count = encoded[0];
  let offset = 1;

  for (let c = 0; c < count; c++) {
    const id = encoded[offset];
    const isOuter = encoded[offset + 1] === 1;
    const pointCount = encoded[offset + 2];
    // The coordinates are integers, so the shoelace sum is exact both in the
    // tracer's i64 and in calculateContourArea's f64.
    const doubledArea = encoded[offset + 4] * 4294967296 + (encoded[offset + 3] >>> 0);
    const boundingBox = {
      minX: encoded[offset + 5],
      minY: encoded[offset + 6],
      maxX: encoded[offset + 7],
      maxY: encoded[offset + 8]
    };
    const start = offset + 9;
    offset = start + pointCount * 2;

    contours.push({
      id,
      isOuter,
      // A view, not a copy: the measuring code reads these directly.
      coords: encoded.subarray(start, start + pointCount * 2),
      area: doubledArea / 2,
      boundingBox,
      get points() {
        const materialized = new Array(pointCount);
        for (let i = 0; i < pointCount; i++) {
          materialized[i] = { x: encoded[start + i * 2], y: encoded[start + i * 2 + 1] };
        }
        // Replace the getter so repeated reads cost nothing.
        Object.defineProperty(this, 'points', { value: materialized, writable: true, configurable: true });
        return materialized;
      }
    });
  }

  return contours;
}

/**
 * The contour as scanDocument returns it: a plain object with its own points
 * array and nothing else. A contour from the WASM tracer holds `coords`, a
 * view into the encoding of the whole pass, which would keep every contour of
 * that pass in memory and be copied along by postMessage or JSON.stringify.
 * @param {Object} contour
 * @returns {{id: number, points: Array<{x: number, y: number}>, isOuter: boolean,
 *   area: number, boundingBox: {minX: number, minY: number, maxX: number, maxY: number}}}
 */
export function detachedContour(contour) {
  const { minX, minY, maxX, maxY } = contour.boundingBox;
  return {
    id: contour.id,
    points: contour.points.map((p) => ({ x: p.x, y: p.y })),
    isOuter: contour.isOuter,
    area: contour.area,
    boundingBox: { minX, minY, maxX, maxY }
  };
}

/**
 * Area, bounding box, min-area filter and area sort. Shared by both tracers.
 * Contours from the WASM tracer arrive already measured (alreadyMeasured), so
 * their area and bounding box come from contours.rs; the contour tests check
 * that both tracers give the same numbers.
 */
function finishContours(contours, minArea, options, labels, alreadyMeasured = false) {
  // Calculate area and bounding box for filtering and sorting
  if (!alreadyMeasured) {
    contours.forEach(contour => {
      contour.area = calculateContourArea(contour.points);
      contour.boundingBox = calculateBoundingBox(contour.points);
    });
  }

  // Filter by minimum area
  const filteredContours = contours.filter(contour => contour.area >= minArea);

  // Sort contours by area (largest first)
  filteredContours.sort((a, b) => b.area - a.area);

  // Store debug info if requested
  if (options.debug) {
    options.debug.labels = labels; // null when the WASM tracer ran
    options.debug.rawContours = contours; // Store contours before filtering/sorting
    options.debug.finalContours = filteredContours;
  }
  return filteredContours // Return only the points array per contour
}

/**
 * Growable flat point buffer: [x0, y0, x1, y1, ...] in padded coordinates.
 * Tracing a border touches one entry per boundary pixel, so this is the hottest
 * allocation in the whole pipeline. Keeping the coordinates in an Int32Array and
 * materializing {x, y} objects only for the simplified output avoids allocating
 * a short-lived object per traced pixel.
 */
function createPointBuffer(initialPairs = 1024) {
  return { data: new Int32Array(initialPairs * 2), count: 0 };
}

function pushPoint(buffer, x, y) {
  const offset = buffer.count * 2;
  if (offset + 2 > buffer.data.length) {
    const grown = new Int32Array(buffer.data.length * 2);
    grown.set(buffer.data);
    buffer.data = grown;
  }
  buffer.data[offset] = x;
  buffer.data[offset + 1] = y;
  buffer.count++;
}

/**
 * Follows one border from (startX, startY), Suzuki-Abe steps 3.1 to 3.5, and
 * labels its pixels with nbd or -nbd. Same algorithm as trace_border in
 * wasm_blur/src/contours.rs. Every border is followed exactly once: the walk
 * ends only when it is back at the start pixel and about to repeat its first
 * move, and pixels with background to the east get -nbd so no later raster
 * position starts the border again.
 * @param {Int32Array} labels - The padded label map (modified during tracing)
 * @param {number} width - Padded width of the label map
 * @param {number} startX - Starting x in padded coordinates
 * @param {number} startY - Starting y in padded coordinates
 * @param {number} firstZero - Direction of the background pixel that started
 *   the border: WEST for an outer border, EAST for a hole border
 * @param {number} nbd - This border's number
 * @param {Object} points - Reusable point buffer, filled with padded
 *   coordinates running clockwise from the start pixel
 */
function traceBorder(labels, width, startX, startY, firstZero, nbd, points) {
  points.count = 0;

  // Index offsets matching DX/DY, clockwise from top.
  const offsets = [-width, -width + 1, 1, width + 1, width, width - 1, -1, -width - 1];
  const start = startY * width + startX;

  // 3.1: clockwise from the starting background pixel, find the first
  // foreground neighbour (i1). None means an isolated pixel.
  let firstDirection = -1;
  for (let i = 0; i < 8; i++) {
    const d = (firstZero + i) & 7;
    if (labels[start + offsets[d]] !== 0) {
      firstDirection = d;
      break;
    }
  }
  if (firstDirection === -1) {
    labels[start] = -nbd;
    pushPoint(points, startX, startY);
    return;
  }
  const i1 = start + offsets[firstDirection];

  // 3.2 to 3.5: walk the border. `back` is the direction from the current
  // pixel (i3) to the previous one (i2).
  let current = start;
  let x = startX;
  let y = startY;
  let back = firstDirection;
  // A pixel can lie on one border at most four times; the guard only stops a
  // runaway loop and never triggers on a well-formed map.
  const maxSteps = 4 * labels.length + 8;
  for (let step = 0; step < maxSteps; step++) {
    // 3.3: counterclockwise from the pixel after i2, find the first foreground
    // neighbour (i4). It always exists: i2 itself is foreground.
    let nextDirection = back;
    let eastExamined = false;
    for (let k = 0; k < 8; k++) {
      const d = (back + 7 - k) & 7;
      if (labels[current + offsets[d]] !== 0) {
        nextDirection = d;
        break;
      }
      if (d === EAST) eastExamined = true;
    }

    // 3.4: mark the pixel, negative when its (background) east neighbour was
    // examined in this sweep.
    if (eastExamined) {
      labels[current] = -nbd;
    } else if (labels[current] === 1) {
      labels[current] = nbd;
    }
    pushPoint(points, x, y);

    const next = current + offsets[nextDirection];
    // 3.5: done when the walk is about to repeat its first move.
    if (next === start && current === i1) break;
    current = next;
    x += DX[nextDirection];
    y += DY[nextDirection];
    back = (nextDirection + 4) & 7;
  }

  // The walk went counterclockwise; reverse everything after the start pixel
  // so the points run clockwise from it.
  const data = points.data;
  for (let i = 1, j = points.count - 1; i < j; i++, j--) {
    const tx = data[2 * i], ty = data[2 * i + 1];
    data[2 * i] = data[2 * j];
    data[2 * i + 1] = data[2 * j + 1];
    data[2 * j] = tx;
    data[2 * j + 1] = ty;
  }
}

/**
 * Simplifies a contour polygon using CHAIN_APPROX_SIMPLE.
 * Removes intermediate points that lie on the straight line segment between their neighbors.
 * Works on indices into the flat point buffer so nothing is allocated per point;
 * the caller materializes only the surviving points.
 * @param {Object} points - Flat point buffer from traceBorder
 * @param {number[]} kept - Output array of surviving point indices (cleared first)
 */
function simplifyChainApproxSimple(points, kept) {
    kept.length = 0;
    const n = points.count;
    const data = points.data;

    if (n <= 2) {
        for (let i = 0; i < n; i++) kept.push(i);
        return;
    }

    // Corner turns are kept, collinear runs dropped. Indices wrap around, so the
    // first and last points compare against each other.
    for (let i = 0; i < n; i++) {
        const prev = (i === 0 ? n - 1 : i - 1) * 2;
        const curr = i * 2;
        const next = (i === n - 1 ? 0 : i + 1) * 2;

        const dx1 = data[curr] - data[prev];
        const dy1 = data[curr + 1] - data[prev + 1];
        const dx2 = data[next] - data[curr];
        const dy2 = data[next + 1] - data[curr + 1];

        if (dx1 * dy2 !== dy1 * dx2) {
            kept.push(i);
        }
    }

    // Handle cases where all points are collinear (e.g., straight line)
    if (kept.length === 0) {
        // Find the point most distant from the first point
        let maxDistSq = 0;
        let farthestIdx = 1;
        const p0x = data[0];
        const p0y = data[1];
        for (let i = 1; i < n; i++) {
            const dx = data[i * 2] - p0x;
            const dy = data[i * 2 + 1] - p0y;
            const distSq = dx * dx + dy * dy;
            if (distSq > maxDistSq) {
                maxDistSq = distSq;
                farthestIdx = i;
            }
        }
        kept.push(0, farthestIdx);
    }
}


// --- Helper functions (keep or adapt from original) ---

/**
 * Calculates the area of a contour using the shoelace formula
 * @param {Array} points - Array of point coordinates {x, y}
 * @returns {number} Contour area
 */
function calculateContourArea(points) {
  let area = 0;
  const n = points.length;

  if (n < 3) return 0;

  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    area += points[i].x * points[j].y;
    area -= points[j].x * points[i].y;
  }

  return Math.abs(area) / 2;
}

/**
 * Calculates the bounding box of a contour
 * @param {Array} points - Array of point coordinates
 * @returns {Object} Bounding box with minX, minY, maxX, maxY properties
 */
function calculateBoundingBox(points) {
  if (points.length === 0) {
      return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }
  let minX = points[0].x;
  let minY = points[0].y;
  let maxX = points[0].x;
  let maxY = points[0].y;

  for (let i = 1; i < points.length; i++) {
      const point = points[i];
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
  }

  return { minX, minY, maxX, maxY };
}


// --- Ramer-Douglas-Peucker polygon approximation ---
// Not used by the border-following pass above; it runs afterwards, on the
// traced contours, from cornerDetection.js and the candidate scoring in index.js.

/**
 * Flat [x0, y0, x1, y1, ...] coordinates of a contour. Contours from the WASM
 * tracer carry them already (`coords`), so their {x, y} points never have to
 * be built just to be measured; other contours are flattened from `points`.
 * @param {Object} contour
 * @returns {Int32Array|Float64Array}
 */
export function contourCoordinates(contour) {
  if (contour.coords) return contour.coords;
  const points = contour.points;
  const xy = new Float64Array(points.length * 2);
  for (let i = 0; i < points.length; i++) {
    xy[2 * i] = points[i].x;
    xy[2 * i + 1] = points[i].y;
  }
  return xy;
}

/**
 * The points at the given indexes of flat coordinates, as {x, y} objects.
 * @param {Int32Array|Float64Array|number[]} xy
 * @param {number[]} indexes
 * @returns {Array<{x: number, y: number}>}
 */
export function pointsAt(xy, indexes) {
  return indexes.map((i) => ({ x: xy[2 * i], y: xy[2 * i + 1] }));
}

/**
 * The recursion of an RDP run with `epsilon`, recorded: every segment it
 * looked at, the farthest point found there and that point's distance. A run
 * with a larger epsilon splits a segment only where this one did (its distance
 * must exceed the larger epsilon too), so simplifyFromTree can replay any
 * epsilon >= this one without measuring a single distance again. The corner
 * search tries up to four growing epsilons per contour, and this makes all but
 * the first nearly free.
 * @param {Int32Array|Float64Array|number[]} xy - [x0, y0, x1, y1, ...]
 * @param {number} epsilon
 */
export function simplificationTree(xy, epsilon) {
  const n = xy.length >> 1;
  const tree = { epsilon, pointCount: n, first: [], last: [], distance: [], left: [], right: [] };
  if (n > 2) buildSimplificationNode(xy, 0, n - 1, epsilon, tree);
  return tree;
}

/**
 * Replays a simplificationTree for `epsilon`, which must be at least the
 * tree's epsilon. Returns the indexes of the points RDP with `epsilon` keeps,
 * in order; with two points or fewer, every index. The same indexes as a tree
 * built for `epsilon` itself gives.
 * @returns {number[]}
 */
export function simplifyFromTree(tree, epsilon) {
  const out = [];
  if (tree.pointCount <= 2) {
    for (let i = 0; i < tree.pointCount; i++) out.push(i);
    return out;
  }
  emitSimplificationNode(tree, 0, epsilon, out);
  out.push(tree.pointCount - 1);
  return out;
}

/**
 * RDP on points first..last. Records the segment and, when the farthest point
 * is farther than epsilon, the two halves split at it.
 * @returns {number} The node's id in `tree`
 */
function buildSimplificationNode(xy, first, last, epsilon, tree) {
  const id = tree.first.length;
  tree.first.push(first);
  tree.last.push(last);
  tree.distance.push(0);
  tree.left.push(-1);
  tree.right.push(-1);
  // Two points: both are kept, nothing to measure.
  if (last - first < 2) return id;

  // Find point with the maximum distance
  let maxDistance = 0;
  // Square of maxDistance's operand. A point whose square is not larger
  // cannot have a larger square root, so only the others need Math.sqrt;
  // those still compare by their square roots, so ties come out as before.
  let maxSquared = 0;
  let index = first;

  const x0 = xy[2 * first];
  const y0 = xy[2 * first + 1];
  const x1 = xy[2 * last];
  const y1 = xy[2 * last + 1];
  const dx = x1 - x0;
  const dy = y1 - y0;

  // Line length squared
  const lineLengthSq = dx * dx + dy * dy;

  for (let i = first + 1; i < last; i++) {
    const px = xy[2 * i];
    const py = xy[2 * i + 1];
    let squared;
    if (lineLengthSq === 0) {
      // Point to point distance if the line has zero length
      squared = Math.pow(px - x0, 2) + Math.pow(py - y0, 2);
    } else {
      // Distance to the closest point of the segment, via the projection
      // parameter t
      const t = ((px - x0) * dx + (py - y0) * dy) / lineLengthSq;
      let closestPointX, closestPointY;
      if (t < 0) {
        closestPointX = x0;
        closestPointY = y0;
      } else if (t > 1) {
        closestPointX = x1;
        closestPointY = y1;
      } else {
        closestPointX = x0 + t * dx;
        closestPointY = y0 + t * dy;
      }
      const distDx = px - closestPointX;
      const distDy = py - closestPointY;
      squared = distDx * distDx + distDy * distDy;
    }

    if (squared > maxSquared) {
      const distance = Math.sqrt(squared);
      if (distance > maxDistance) {
        maxDistance = distance;
        maxSquared = squared;
        index = i;
      }
    }
  }

  tree.distance[id] = maxDistance;
  // If max distance is greater than epsilon, recursively simplify
  if (maxDistance > epsilon) {
    tree.left[id] = buildSimplificationNode(xy, first, index, epsilon, tree);
    tree.right[id] = buildSimplificationNode(xy, index, last, epsilon, tree);
  }
  return id;
}

/**
 * Appends the index of every point node `id` keeps, except its last point.
 */
function emitSimplificationNode(tree, id, epsilon, out) {
  if (tree.last[id] - tree.first[id] >= 2 && tree.distance[id] > epsilon) {
    emitSimplificationNode(tree, tree.left[id], epsilon, out);
    emitSimplificationNode(tree, tree.right[id], epsilon, out);
  } else {
    // Two points, or no point farther than epsilon: keep the first endpoint.
    out.push(tree.first[id]);
  }
}

/**
 * Perimeter of a closed polygon given as flat [x0, y0, x1, y1, ...]
 * coordinates. The corner search uses it to scale its RDP epsilons.
 * @param {Int32Array|Float64Array|number[]} xy
 * @returns {number}
 */
export function coordinatesPerimeter(xy) {
  let perimeter = 0;
  const n = xy.length >> 1;

  if (n < 2) return 0;

  for (let i = 0; i < n; i++) {
    const j = i + 1 === n ? 0 : i + 1; // Wrap around for the last segment
    const dx = xy[2 * i] - xy[2 * j];
    const dy = xy[2 * i + 1] - xy[2 * j + 1];
    perimeter += Math.sqrt(dx * dx + dy * dy);
  }

  return perimeter;
}
