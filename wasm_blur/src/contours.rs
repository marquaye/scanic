use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
use std::arch::wasm32::*;

// Suzuki-Abe border following (Suzuki and Abe, 1985, Algorithm 1, the one
// OpenCV's findContours uses) + CHAIN_APPROX_SIMPLE, in RETR_LIST mode, which
// is the only mode the scanner pipeline uses. src/contourDetection.js has the
// same algorithm in JS; the two must agree. Keeping the trace on this side
// means the edge map never has to be walked in JavaScript, and only the
// simplified polygons cross back.
//
// Every border is followed exactly once. Two parts of the algorithm make sure
// of that, and both matter on real edge maps, where dilated texture forms one
// large connected network:
//   - a trace ends only when it is back at the start pixel AND about to repeat
//     its first move. Ending at the first return to the start cut borders that
//     pass through their start pixel twice.
//   - a border pixel whose east neighbour is background (and was examined)
//     gets the negative label -NBD, so no later raster position can start the
//     same border again.
// Without them, leftover pixels of a long border each started a new trace of
// the whole border: on busy photos most pixels were traced 7 or more times,
// and the 12 largest contours were often copies of one blob.
//
// Output encoding, as a flat i32 array:
//   [contour_count,
//    (id, is_outer, point_count, area2_low, area2_high,
//     min_x, min_y, max_x, max_y, x0, y0, x1, y1, ...) * contour_count]
// area2 is twice the shoelace area (0 below three points), split into its low
// and high 32 bits; min/max are the bounding box. Coordinates are already
// converted back to unpadded image space, and the points run clockwise (on
// screen) from the border's start pixel.
//
// The min-area filter runs here, so only contours that can survive it cross
// into JS. A busy edge map yields thousands of tiny contours (noise, texture),
// and copying and measuring all of them in JS cost more than the trace. Area and
// bounding box come along, so JS never has to walk the points to sort and
// filter them.

// Deltas for 8-connectivity, clockwise from top. Must match the JS arrays.
const DX: [i32; 8] = [0, 1, 1, 1, 0, -1, -1, -1];
const DY: [i32; 8] = [-1, -1, 0, 1, 1, 1, 0, -1];
const EAST: u32 = 2;
const WEST: u32 = 6;

// One state byte per padded pixel. The algorithm never reads the value of a
// border number, only whether a pixel is background, foreground not yet on a
// followed border (label 1), on a border with a positive label (+NBD) or on a
// border with a negative label (-NBD). These bits keep exactly that, in a
// quarter of the memory an i32 label plane takes.
const FG: u8 = 1; // foreground (label != 0)
const POS: u8 = 2; // labelled +NBD
const NEG: u8 = 4; // labelled -NBD; wins over POS, like the later write did

/// Bit d of the result is set when the neighbour in direction d (DX/DY order)
/// is foreground. `p` must not be on the padding, so every neighbour is inside
/// the plane.
#[inline(always)]
fn neighbour_mask(state: &[u8], p: usize, w: usize) -> u8 {
    debug_assert!(p > w && p + w + 1 < state.len());
    // SAFETY: the caller only passes pixels off the padding (see above).
    unsafe {
        let s = state.as_ptr();
        (*s.add(p - w) & FG)
            | (*s.add(p - w + 1) & FG) << 1
            | (*s.add(p + 1) & FG) << 2
            | (*s.add(p + w + 1) & FG) << 3
            | (*s.add(p + w) & FG) << 4
            | (*s.add(p + w - 1) & FG) << 5
            | (*s.add(p - 1) & FG) << 6
            | (*s.add(p - w - 1) & FG) << 7
    }
}

/// The eight neighbours of `p` as foreground bits, in the order three 4-byte
/// reads deliver them cheaply: bits 0..2 are NW, N, NE, bits 3..4 are W, E,
/// bits 5..7 are SW, S, SE. Only SWEEP decodes this order. Reads p - w - 1 to
/// p + w + 2, so `p` must be off the padding and the plane must extend at
/// least one byte past the last padded pixel's right neighbour.
#[inline(always)]
fn packed_neighbours(state: &[u8], p: usize, w: usize) -> u32 {
    debug_assert!(p > w && p + w + 3 <= state.len());
    // SAFETY: see above; the reads are unaligned, which wasm allows.
    let (top, mid, bottom) = unsafe {
        let s = state.as_ptr();
        (
            u32::from_le((s.add(p - w - 1) as *const u32).read_unaligned()),
            u32::from_le((s.add(p - 1) as *const u32).read_unaligned()),
            u32::from_le((s.add(p + w - 1) as *const u32).read_unaligned()),
        )
    };
    let fg = FG as u32 * 0x0001_0101;
    let three = |v: u32| {
        let v = v & fg;
        (v | v >> 7 | v >> 14) & 7
    };
    let mid = mid & fg;
    three(top) | ((mid & 1) | (mid >> 15 & 2)) << 3 | three(bottom) << 5
}

/// Bit d of a DX/DY order mask for each bit of the packed_neighbours order.
const PACKED_TO_DIRECTION: [u8; 8] = [
    7, // NW
    0, // N
    1, // NE
    6, // W
    2, // E
    5, // SW
    4, // S
    3, // SE
];

const SWEEP_EAST_EXAMINED: u8 = 8;

/// SWEEP[back][packed] is one step of the trace (3.3 and 3.4) from a pixel
/// whose previous pixel lies in direction `back` and whose foreground
/// neighbours are `packed` (packed_neighbours order). Bits 0..2 hold the next
/// direction: the first foreground neighbour counterclockwise from the one
/// after `back`. Bit 3 is set when the east neighbour was examined before it.
/// Entries without foreground are never used (the previous pixel is always
/// foreground).
static SWEEP: [[u8; 256]; 8] = build_sweep_table();

const fn build_sweep_table() -> [[u8; 256]; 8] {
    let mut table = [[0u8; 256]; 8];
    let mut back = 0u32;
    while back < 8 {
        let mut packed = 1usize;
        while packed < 256 {
            let mut mask = 0u8;
            let mut bit = 0;
            while bit < 8 {
                if packed & (1 << bit) != 0 {
                    mask |= 1 << PACKED_TO_DIRECTION[bit];
                }
                bit += 1;
            }
            // Reversing the mask's bit order turns the counterclockwise sweep
            // into a trailing-zero count: bit k of `sweep` is direction
            // back - 1 - k.
            let sweep = mask.reverse_bits().rotate_right((8 - back) & 7);
            let k = sweep.trailing_zeros();
            let next_direction = (back + 7 - k) & 7;
            let east_examined = (back + 5) & 7 < k;
            table[back as usize][packed] =
                next_direction as u8 | if east_examined { SWEEP_EAST_EXAMINED } else { 0 };
            packed += 1;
        }
        back += 1;
    }
    table
}

/// What `trace_border` found besides the turns it collected.
struct Trace {
    /// Number of points on the border (pixels can repeat).
    steps: usize,
    /// The second point, i1 (only meaningful when steps >= 2).
    second: usize,
    /// Whether the start pixel is a turn.
    start_is_turn: bool,
    /// False when the step guard ended the walk; the turns are then unusable.
    closed: bool,
}

/// Follows one border from `start` (Suzuki-Abe steps 3.1 to 3.5) and labels
/// its pixels POS or NEG. `first_zero` is the direction of the background
/// pixel that started it: west for an outer border, east for a hole border.
///
/// Instead of storing every border pixel, it keeps only the CHAIN_APPROX_SIMPLE
/// points: pixels where the walk turns. Every move goes to one of the eight
/// neighbours, so three consecutive points are collinear exactly when the two
/// moves have the same or opposite directions, i.e. the directions agree
/// modulo 4. `turns` gets the padded indexes of the turning pixels after the
/// start, in walk order; whether the start turns (between the last and the
/// first move) is in the result.
///
/// Every pixel the trace stands on is foreground, and foreground never touches
/// the padding, so all neighbours are inside the image.
fn trace_border(state: &mut [u8], width: usize, start: usize, first_zero: u32, turns: &mut Vec<u32>) -> Trace {
    turns.clear();

    // 3.1: clockwise from the starting background pixel, find the first
    // foreground neighbour (i1). None means an isolated pixel.
    let around_start = neighbour_mask(state, start, width).rotate_right(first_zero);
    if around_start == 0 {
        state[start] |= NEG;
        return Trace { steps: 1, second: start, start_is_turn: false, closed: true };
    }
    let offsets = direction_offsets(width);
    let first_direction = (first_zero + around_start.trailing_zeros()) & 7;
    let i1 = (start as isize + offsets[first_direction as usize]) as usize;

    // 3.2 to 3.5: walk the border. `back` is the direction from the current
    // pixel (i3) to the previous one (i2), `incoming` the direction of the
    // move that reached it.
    let mut current = start;
    let mut back = first_direction;
    let mut incoming = 0u32;
    let mut first_move = 0u32;
    let mut steps = 0usize;
    let mut closed = false;
    // A pixel can lie on one border at most four times; the guard only stops a
    // runaway loop and never triggers on a well-formed plane.
    let max_steps = 4 * state.len() + 8;
    while steps < max_steps {
        // 3.3: counterclockwise from the pixel after i2, find the first
        // foreground neighbour (i4). 3.4: if the east neighbour was examined
        // in this sweep (it comes before i4) it is background, and the pixel
        // is marked -NBD so no later raster position starts this border again.
        // Both come from one table lookup, see SWEEP.
        let step = SWEEP[back as usize][packed_neighbours(state, current, width) as usize];
        let next_direction = (step & 7) as u32;
        if step & SWEEP_EAST_EXAMINED != 0 {
            state[current] |= NEG;
        } else if state[current] == FG {
            state[current] = FG | POS;
        }

        if steps == 0 {
            first_move = next_direction;
        } else if (incoming ^ next_direction) & 3 != 0 {
            turns.push(current as u32);
        }
        steps += 1;
        incoming = next_direction;

        let next = (current as isize + offsets[next_direction as usize]) as usize;
        // 3.5: done when the walk is about to repeat its first move.
        if next == start && current == i1 {
            closed = true;
            break;
        }
        current = next;
        back = (next_direction + 4) & 7;
    }

    Trace { steps, second: i1, start_is_turn: (incoming ^ first_move) & 3 != 0, closed }
}

/// Index offsets matching DX/DY, clockwise from top.
fn direction_offsets(width: usize) -> [isize; 8] {
    let w = width as isize;
    [-w, -w + 1, 1, w + 1, w, w - 1, -1, -w - 1]
}

/// The same walk as `trace_border` without labelling, collecting every point
/// as padded coordinates, clockwise from the start pixel (the walk itself goes
/// counterclockwise; everything after the start is reversed). The walk only
/// reads foreground bits, which labelling never changes, so after
/// `trace_border` it repeats exactly the same path. Only used for the rare
/// borders whose turns alone do not describe the CHAIN_APPROX_SIMPLE result.
fn walk_points(state: &[u8], width: usize, start: usize, first_zero: u32, points: &mut Vec<i32>) {
    points.clear();
    let (mut x, mut y) = ((start % width) as i32, (start / width) as i32);
    points.push(x);
    points.push(y);
    let around_start = neighbour_mask(state, start, width).rotate_right(first_zero);
    if around_start == 0 {
        return;
    }
    let offsets = direction_offsets(width);
    let first_direction = (first_zero + around_start.trailing_zeros()) & 7;
    let i1 = (start as isize + offsets[first_direction as usize]) as usize;

    let mut current = start;
    let mut back = first_direction;
    let max_steps = 4 * state.len() + 8;
    for step in 0..max_steps {
        let next_direction = (SWEEP[back as usize][packed_neighbours(state, current, width) as usize] & 7) as u32;
        let next = (current as isize + offsets[next_direction as usize]) as usize;
        if (next == start && current == i1) || step + 1 == max_steps {
            break;
        }
        current = next;
        x += DX[next_direction as usize];
        y += DY[next_direction as usize];
        points.push(x);
        points.push(y);
        back = (next_direction + 4) & 7;
    }

    let n = points.len() / 2;
    let (mut i, mut j) = (1, n.saturating_sub(1));
    while i < j {
        points.swap(2 * i, 2 * j);
        points.swap(2 * i + 1, 2 * j + 1);
        i += 1;
        j -= 1;
    }
}

/// CHAIN_APPROX_SIMPLE: keep only points where the path changes direction.
/// Fills `kept` with indices into `points`.
fn simplify_chain_approx_simple(points: &[i32], kept: &mut Vec<usize>) {
    kept.clear();
    let n = points.len() / 2;

    if n <= 2 {
        kept.extend(0..n);
        return;
    }

    for i in 0..n {
        let prev = (if i == 0 { n - 1 } else { i - 1 }) * 2;
        let curr = i * 2;
        let next = (if i == n - 1 { 0 } else { i + 1 }) * 2;

        let dx1 = points[curr] - points[prev];
        let dy1 = points[curr + 1] - points[prev + 1];
        let dx2 = points[next] - points[curr];
        let dy2 = points[next + 1] - points[curr + 1];

        if dx1 * dy2 != dy1 * dx2 {
            kept.push(i);
        }
    }

    if kept.is_empty() {
        // Fully collinear: keep the endpoints of the longest span.
        let mut max_dist_sq: i64 = 0;
        let mut farthest_idx = 1usize;
        let p0x = points[0] as i64;
        let p0y = points[1] as i64;
        for i in 1..n {
            let dx = points[i * 2] as i64 - p0x;
            let dy = points[i * 2 + 1] as i64 - p0y;
            let dist_sq = dx * dx + dy * dy;
            if dist_sq > max_dist_sq {
                max_dist_sq = dist_sq;
                farthest_idx = i;
            }
        }
        kept.push(0);
        kept.push(farthest_idx);
    }
}

/// Twice the shoelace area of a polygon given as [x0, y0, x1, y1, ...],
/// exact in i64. The coordinates are integers, so this is the same number the
/// JS shoelace computes in f64.
fn doubled_area(points: &[i32]) -> i64 {
    let n = points.len() / 2;
    let mut sum = 0i64;
    for i in 0..n {
        let j = if i + 1 == n { 0 } else { i + 1 };
        let (xi, yi) = (points[i * 2] as i64, points[i * 2 + 1] as i64);
        let (xj, yj) = (points[j * 2] as i64, points[j * 2 + 1] as i64);
        sum += xi * yj - xj * yi;
    }
    sum.abs()
}

/// Copies one edge row into the state plane: FG where the edge is > 0.
fn fill_state_row(src: &[u8], dst: &mut [u8]) {
    #[cfg(target_arch = "wasm32")]
    let start = unsafe { fill_state_row_simd(src, dst) };
    #[cfg(not(target_arch = "wasm32"))]
    let start = 0;

    for x in start..src.len() {
        dst[x] = (src[x] > 0) as u8;
    }
}

#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn fill_state_row_simd(src: &[u8], dst: &mut [u8]) -> usize {
    let one = u8x16_splat(FG);
    let mut x = 0;
    while x + 16 <= src.len() {
        let v = v128_load(src.as_ptr().add(x) as *const v128);
        v128_store(dst.as_mut_ptr().add(x) as *mut v128, u8x16_min(v, one));
        x += 16;
    }
    x
}

/// Bit i is set when pixel p0 + i is foreground with background on at least
/// one side (west or east). Only such pixels can start a border: step 2 needs
/// background to the west (outer) or to the east (hole). Foreground bits never
/// change during the scan, so the mask can be taken before tracing. Reads
/// p0 - 1 ..= p0 + 16.
#[inline(always)]
fn run_boundaries(state: &[u8], p0: usize) -> u32 {
    #[cfg(target_arch = "wasm32")]
    {
        unsafe { run_boundaries_simd(state, p0) }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let mut bits = 0u32;
        for i in 0..16 {
            let p = p0 + i;
            let fg = state[p] & FG;
            if fg != 0 && (state[p - 1] & state[p + 1] & FG) == 0 {
                bits |= 1 << i;
            }
        }
        bits
    }
}

#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn run_boundaries_simd(state: &[u8], p0: usize) -> u32 {
    debug_assert!(p0 >= 1 && p0 + 17 <= state.len());
    let s = state.as_ptr();
    let fg = u8x16_splat(FG);
    let cur = v128_and(v128_load(s.add(p0) as *const v128), fg);
    let left = v128_load(s.add(p0 - 1) as *const v128);
    let right = v128_load(s.add(p0 + 1) as *const v128);
    // cur & !(left & right & FG): foreground without foreground on both sides.
    let boundary = v128_andnot(cur, v128_and(left, right));
    u8x16_bitmask(i8x16_shl(boundary, 7)) as u32
}

/// Finds all contours reusing caller-owned scratch buffers across passes.
pub(crate) fn find_contours_with_scratch(
    edges: &[u8],
    width: usize,
    height: usize,
    min_points: usize,
    min_area: f64,
    state: &mut Vec<u8>,
    turns: &mut Vec<u32>,
    kept: &mut Vec<i32>,
) -> Vec<i32> {
    let padded_width = width + 2;
    let padded_height = height + 2;

    // State plane with a one-pixel background border, plus 16 spare bytes so
    // the 16-pixel boundary scan of the last row stays inside the buffer.
    let needed = padded_width * padded_height + 16;
    if state.len() < needed {
        state.resize(needed, 0);
    } else {
        // Clear only the top/bottom padding and trailing spare bytes; interior
        // pixels are overwritten below and side borders are zeroed per row.
        state[..padded_width].fill(0);
        let tail_start = (height + 1) * padded_width;
        state[tail_start..needed].fill(0);
    }
    for y in 0..height {
        let row_start = (y + 1) * padded_width;
        state[row_start] = 0;
        state[row_start + width + 1] = 0;
        fill_state_row(&edges[y * width..(y + 1) * width], &mut state[row_start + 1..row_start + 1 + width]);
    }

    let mut points: Vec<i32> = Vec::new();
    let mut kept_indexes: Vec<usize> = Vec::new();
    let mut out: Vec<i32> = vec![0]; // slot 0 holds the contour count
    let mut contour_count = 0i32;
    let mut nbd = 1i32; // border numbers start at 2

    for y in 1..=height {
        let row = y * padded_width;
        // Raster scan (step 2), sixteen pixels at a time. Pixels with
        // foreground on both sides are skipped without a look: neither kind of
        // border can start there. The rest are visited in raster order, so
        // the labels they read are the ones the per-pixel scan saw.
        let mut x0 = 1;
        while x0 <= width {
            let mut bits = run_boundaries(state, row + x0);
            let remaining = width + 1 - x0;
            if remaining < 16 {
                bits &= (1u32 << remaining) - 1;
            }
            while bits != 0 {
                let x = x0 + bits.trailing_zeros() as usize;
                bits &= bits - 1;
                let p = row + x;
                let v = state[p];
                // An outer border starts at an unfollowed pixel with
                // background to its west, a hole border at a pixel not marked
                // -NBD with background to its east.
                let first_zero = if v == FG && state[p - 1] == 0 {
                    WEST
                } else if v & (FG | NEG) == FG && state[p + 1] == 0 {
                    EAST
                } else {
                    continue;
                };
                let is_outer = first_zero == WEST;
                nbd += 1;

                let trace = trace_border(state, padded_width, p, first_zero, turns);

                // The CHAIN_APPROX_SIMPLE points as padded coordinates, in the
                // clockwise order: the start pixel, then the rest of the walk
                // reversed.
                kept.clear();
                let xy = |i: usize| [(i % padded_width) as i32, (i / padded_width) as i32];
                if trace.steps <= 2 {
                    // One or two points are kept as they are.
                    kept.extend(xy(p));
                    if trace.steps == 2 {
                        kept.extend(xy(trace.second));
                    }
                } else if trace.closed && (trace.start_is_turn || !turns.is_empty()) {
                    if trace.start_is_turn {
                        kept.extend(xy(p));
                    }
                    for &i in turns.iter().rev() {
                        kept.extend(xy(i as usize));
                    }
                } else {
                    // No turn at all (a straight line, walked out and back),
                    // or a walk the guard cut short: take every point and
                    // simplify them the long way.
                    walk_points(state, padded_width, p, first_zero, &mut points);
                    simplify_chain_approx_simple(&points, &mut kept_indexes);
                    for &i in kept_indexes.iter() {
                        kept.push(points[i * 2]);
                        kept.push(points[i * 2 + 1]);
                    }
                }

                let kept_count = kept.len() / 2;
                // Shoelace is translation invariant, so padded coordinates give
                // the same area as the unpadded ones returned below.
                let area2 = if kept_count < 3 { 0 } else { doubled_area(kept) };
                if kept_count >= min_points && area2 as f64 / 2.0 >= min_area {
                    contour_count += 1;
                    out.push(nbd);
                    out.push(if is_outer { 1 } else { 0 });
                    out.push(kept_count as i32);
                    out.push(area2 as u32 as i32);
                    out.push((area2 >> 32) as i32);
                    let (mut min_x, mut min_y, mut max_x, mut max_y) = (i32::MAX, i32::MAX, i32::MIN, i32::MIN);
                    for xy in kept.chunks_exact(2) {
                        min_x = min_x.min(xy[0]);
                        max_x = max_x.max(xy[0]);
                        min_y = min_y.min(xy[1]);
                        max_y = max_y.max(xy[1]);
                    }
                    // Drop the padding offset on the way out.
                    out.extend([min_x - 1, min_y - 1, max_x - 1, max_y - 1]);
                    out.extend(kept.iter().map(|&c| c - 1));
                }
            }
            x0 += 16;
        }
    }

    out[0] = contour_count;
    out
}

/// Finds all contours in a binary edge image (pixels > 0 are foreground).
/// `min_points` mirrors the JS length filter applied after simplification.
/// `min_area` mirrors the JS area filter: a contour is returned only if
/// `area >= min_area`, with area 0 below three points, like
/// calculateContourArea. Pass -Infinity to return every contour.
#[wasm_bindgen]
pub fn find_contours(edges: &[u8], width: usize, height: usize, min_points: usize, min_area: f64) -> Vec<i32> {
    let mut state = Vec::new();
    let mut turns = Vec::with_capacity(1024);
    let mut kept = Vec::with_capacity(1024);
    find_contours_with_scratch(edges, width, height, min_points, min_area, &mut state, &mut turns, &mut kept)
}
