/**
 * Pure JavaScript implementation for detecting corners of a document
 * Replaces OpenCV's corner detection and point finding logic
 */

import {
  contourCoordinates,
  coordinatesPerimeter,
  pointsAt,
  simplificationTree,
  simplifyFromTree
} from './contourDetection.js';

/**
 * Calculate distance between two points
 * @param {Object} p1 - First point {x, y}
 * @param {Object} p2 - Second point {x, y}
 * @returns {number} Distance between points
 */
export function distance(p1, p2) {
  return Math.hypot(p2.x - p1.x, p2.y - p1.y);
}

/**
 * Find the center point of a contour
 * @param {Array} points - Array of contour points
 * @returns {Object} Center point {x, y}
 */
function findCenter(points) {
  let sumX = 0;
  let sumY = 0;
  
  for (const point of points) {
    sumX += point.x;
    sumY += point.y;
  }
  
  return {
    x: sumX / points.length,
    y: sumY / points.length
  };
}

/**
 * Find the four corners of a document contour
 * @param {Object} contour - Contour object with points property
 * @param {Object} options - Configuration options
 * @param {number} [options.epsilon=0.02] - Relative epsilon of the first approximation
 * @param {{tree: Object, perimeter: number}} [options.simplification] - The
 *   contour's perimeter and a simplificationTree built for epsilon * perimeter,
 *   when the caller already has them
 * @returns {Object} Object with topLeft, topRight, bottomRight, bottomLeft corners
 */
export function findCornerPoints(contour, options = {}) {
  const xy = contour && (contour.coords || contour.points) ? contourCoordinates(contour) : null;
  if (!xy || xy.length < 8) {
    console.warn('Contour does not have enough points for corner detection');
    return null;
  }
  
  // Try to find a quadrilateral approximation of the contour.
  // We sweep a few larger epsilons to stabilize hard/noisy contours.
  const epsilon = options.epsilon || 0.02;
  const approximation = findBestQuadrilateralApproximation(xy, epsilon, options.simplification);
  
  let corners;
  
  // If we get exactly 4 points, we can use them as corners
  if (approximation && approximation.length === 4) {
    // console.log('Found 4-point approximation, using as corners');
    corners = orderCornerPoints(approximation);
  } else {
    // Fallback 1: legacy-style farthest corner per quadrant, more robust against
    // single-point outliers than pure coordinate-extremes. Runs on flat xy so
    // WASM contours never materialize all {x, y} point objects.
    corners = findCornersByQuadrants(xy);
    if (!corners || !corners.topLeft || !corners.topRight || !corners.bottomRight || !corners.bottomLeft) {
      // Fallback 2: coordinate-extremes heuristic.
      corners = findCornersByCoordinateExtremes(xy);
    }
  }
  
  // Ensure all corners were found
  if (!corners || !corners.topLeft || !corners.topRight || !corners.bottomRight || !corners.bottomLeft) {
      console.warn('Failed to find all four corners.', corners);
      // Return null or partial corners? Returning null might be safer downstream.
      return null; 
  }

  return corners;
}

/**
 * Try multiple approximation tolerances and return the first quadrilateral.
 * @param {Int32Array|Float64Array} xy - Flat contour coordinates [x0, y0, ...]
 * @param {number} baseEpsilon - Base relative epsilon value
 * @param {{tree: Object, perimeter: number}} [simplification] - See findCornerPoints
 * @returns {Array|null} Approximation points if quadrilateral found
 */
function findBestQuadrilateralApproximation(xy, baseEpsilon, simplification) {
  if (!xy || xy.length < 8) return null;

  const epsilonCandidates = [
    baseEpsilon,
    baseEpsilon * 1.3,
    baseEpsilon * 1.6,
    baseEpsilon * 2.0
  ];

  // RDP with each candidate epsilon relative to the perimeter. The perimeter
  // is measured once, and every candidate replays one RDP tree built for the
  // smallest epsilon (see simplificationTree).
  const perimeter = simplification ? simplification.perimeter : coordinatesPerimeter(xy);
  let tree = simplification ? simplification.tree : null;
  const seen = new Set();
  for (const candidate of epsilonCandidates) {
    const epsilon = Math.min(0.12, candidate);
    const key = epsilon.toFixed(4);
    if (seen.has(key)) continue;
    seen.add(key);

    const absoluteEpsilon = epsilon * perimeter;
    // A tree replays only epsilons at least as large as its own. The
    // candidates grow, so a rebuilt tree serves the remaining ones too.
    if (!tree || !(absoluteEpsilon >= tree.epsilon)) {
      tree = simplificationTree(xy, absoluteEpsilon);
    }
    const approximation = pointsAt(xy, simplifyFromTree(tree, absoluteEpsilon));
    const quad = reduceApproximationToQuadrilateral(approximation);
    if (quad && quad.length === 4) {
      return quad;
    }
  }

  return null;
}

/**
 * Reduce a polygon approximation to a quadrilateral when possible.
 * Handles near-duplicate vertices and small collinear kinks.
 * @param {Array} approximation - Approximation points
 * @returns {Array|null} Four-point approximation when reduction succeeds
 */
function reduceApproximationToQuadrilateral(approximation) {
  if (!approximation || approximation.length < 4) return null;
  if (approximation.length === 4) return approximation;
  if (approximation.length > 8) return null;

  let points = removeNearDuplicateVertices(approximation, 6);
  if (points.length === 4) return points;
  if (points.length < 4) return null;

  // Keep non-duplicate polygons as-is. The fallback corner heuristics are
  // more stable than forcing arbitrary 5->4 simplification.
  return null;
}

/**
 * Remove consecutive/cyclic vertices that are effectively duplicates.
 * @param {Array} points - Polygon points
 * @param {number} tolerance - Distance threshold in pixels
 * @returns {Array} Deduplicated points
 */
function removeNearDuplicateVertices(points, tolerance) {
  if (!points || points.length === 0) return [];

  const filtered = [];
  for (const point of points) {
    if (filtered.length === 0 || distance(point, filtered[filtered.length - 1]) > tolerance) {
      filtered.push(point);
    }
  }

  // Also collapse a closing duplicate between last and first vertices.
  if (filtered.length > 2 && distance(filtered[0], filtered[filtered.length - 1]) <= tolerance) {
    filtered.pop();
  }

  return filtered;
}

/**
 * Find corners using farthest-point-in-quadrant around contour centroid.
 * Operates on flat [x0, y0, ...] coordinates to avoid allocating {x, y}
 * objects for every point of a WASM contour.
 * @param {Int32Array|Float64Array} xy - Flat contour coordinates
 * @returns {Object|null} Object with topLeft, topRight, bottomRight, bottomLeft
 */
function findCornersByQuadrants(xy) {
  const n = xy ? xy.length >> 1 : 0;
  if (n < 4) return null;

  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < xy.length; i += 2) {
    sumX += xy[i];
    sumY += xy[i + 1];
  }
  const cx = sumX / n;
  const cy = sumY / n;

  let topLeftIdx = -1;
  let topRightIdx = -1;
  let bottomRightIdx = -1;
  let bottomLeftIdx = -1;

  let topLeftDistSq = 0;
  let topRightDistSq = 0;
  let bottomRightDistSq = 0;
  let bottomLeftDistSq = 0;

  for (let i = 0; i < xy.length; i += 2) {
    const px = xy[i];
    const py = xy[i + 1];
    const dx = px - cx;
    const dy = py - cy;
    const distSq = dx * dx + dy * dy;

    if (px < cx && py < cy) {
      if (distSq > topLeftDistSq) {
        topLeftIdx = i;
        topLeftDistSq = distSq;
      }
    } else if (px > cx && py < cy) {
      if (distSq > topRightDistSq) {
        topRightIdx = i;
        topRightDistSq = distSq;
      }
    } else if (px > cx && py > cy) {
      if (distSq > bottomRightDistSq) {
        bottomRightIdx = i;
        bottomRightDistSq = distSq;
      }
    } else if (px < cx && py > cy) {
      if (distSq > bottomLeftDistSq) {
        bottomLeftIdx = i;
        bottomLeftDistSq = distSq;
      }
    }
  }

  if (topLeftIdx < 0 || topRightIdx < 0 || bottomRightIdx < 0 || bottomLeftIdx < 0) {
    return null;
  }

  return {
    topLeft: { x: xy[topLeftIdx], y: xy[topLeftIdx + 1] },
    topRight: { x: xy[topRightIdx], y: xy[topRightIdx + 1] },
    bottomRight: { x: xy[bottomRightIdx], y: xy[bottomRightIdx + 1] },
    bottomLeft: { x: xy[bottomLeftIdx], y: xy[bottomLeftIdx + 1] }
  };
}

/**
 * Find corners by finding points with min/max coordinate sums/differences.
 * Operates on flat [x0, y0, ...] coordinates.
 * @param {Int32Array|Float64Array} xy - Flat contour coordinates
 * @returns {Object|null} Object with topLeft, topRight, bottomRight, bottomLeft corners
 */
function findCornersByCoordinateExtremes(xy) {
  if (!xy || xy.length < 2) return null;

  let tlIdx = 0; // Min sum x + y
  let trIdx = 0; // Max diff x - y
  let brIdx = 0; // Max sum x + y
  let blIdx = 0; // Min diff x - y

  let minSum = xy[0] + xy[1];
  let maxDiff = xy[0] - xy[1];
  let maxSum = minSum;
  let minDiff = maxDiff;

  for (let i = 2; i < xy.length; i += 2) {
    const px = xy[i];
    const py = xy[i + 1];
    const sum = px + py;
    const diff = px - py;

    if (sum < minSum) {
      minSum = sum;
      tlIdx = i;
    }
    if (sum > maxSum) {
      maxSum = sum;
      brIdx = i;
    }
    if (diff > maxDiff) {
      maxDiff = diff;
      trIdx = i;
    }
    if (diff < minDiff) {
      minDiff = diff;
      blIdx = i;
    }
  }

  return {
    topLeft: { x: xy[tlIdx], y: xy[tlIdx + 1] },
    topRight: { x: xy[trIdx], y: xy[trIdx + 1] },
    bottomRight: { x: xy[brIdx], y: xy[brIdx + 1] },
    bottomLeft: { x: xy[blIdx], y: xy[blIdx + 1] }
  };
}

/**
 * Orders 4 points in clockwise order starting from top-left
 * @param {Array} points - Array of 4 points to order
 * @returns {Object} Object with ordered points
 */
function orderCornerPoints(points) {
  if (points.length !== 4) {
    console.warn(`Expected 4 points, got ${points.length}`);
    return null;
  }
  
  // Calculate centroid
  const center = findCenter(points);
  
  // Sort the points by their angles relative to the center
  const sortedPoints = [...points].sort((a, b) => {
    const angleA = Math.atan2(a.y - center.y, a.x - center.x);
    const angleB = Math.atan2(b.y - center.y, b.x - center.x);
    return angleA - angleB;
  });
  
  // Now find the top-left point (minimum sum of x and y)
  let minSum = Infinity;
  let minIndex = 0;
  
  for (let i = 0; i < 4; i++) {
    const sum = sortedPoints[i].x + sortedPoints[i].y;
    if (sum < minSum) {
      minSum = sum;
      minIndex = i;
    }
  }
  
  // Reorder array to start with the top-left point
  const orderedPoints = [
    sortedPoints[minIndex],
    sortedPoints[(minIndex + 1) % 4],
    sortedPoints[(minIndex + 2) % 4],
    sortedPoints[(minIndex + 3) % 4]
  ];
  
  // Return as named corners
  return {
    topLeft: orderedPoints[0],
    topRight: orderedPoints[1],
    bottomRight: orderedPoints[2],
    bottomLeft: orderedPoints[3]
  };
}