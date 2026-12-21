use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn calculate_gradients(blurred: &[u8], width: usize, height: usize) -> Vec<i16> {
    let size = width * height;
    let mut result = vec![0i16; 2 * size];

    // Full 3×3 Sobel operator (matches the JS calculateGradients implementation)
    for y in 1..height.saturating_sub(1) {
        let prev_row = (y - 1) * width;
        let curr_row = y * width;
        let next_row = (y + 1) * width;

        for x in 1..width.saturating_sub(1) {
            let p0 = blurred[prev_row + x - 1] as i16;
            let p1 = blurred[prev_row + x]     as i16;
            let p2 = blurred[prev_row + x + 1] as i16;
            let p3 = blurred[curr_row + x - 1] as i16;
            let p5 = blurred[curr_row + x + 1] as i16;
            let p6 = blurred[next_row + x - 1] as i16;
            let p7 = blurred[next_row + x]     as i16;
            let p8 = blurred[next_row + x + 1] as i16;

            let gx = (p2 - p0) + 2 * (p5 - p3) + (p8 - p6);
            let gy = (p6 + 2 * p7 + p8) - (p0 + 2 * p1 + p2);

            let idx = curr_row + x;
            result[2 * idx] = gx;
            result[2 * idx + 1] = gy;
        }
    }

    result
}

/// Sobel for x = 1, 9, 17, ... eight pixels at a time while the 3×3 window of
/// all eight stays inside the row. Returns the first x it did not handle.
///
/// Sobel values lie within ±1020, so the i16 lane arithmetic is exact.
#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn sobel_row_simd(prev: &[u8], curr: &[u8], next: &[u8], dx_row: &mut [i16], dy_row: &mut [i16]) -> usize {
    use std::arch::wasm32::*;

    let width = curr.len();
    // Eight bytes starting at `at`, widened to i16x8.
    #[inline(always)]
    unsafe fn px(row: &[u8], at: usize) -> v128 {
        i16x8_load_extend_u8x8(row.as_ptr().add(at))
    }

    let mut x = 1;
    // Outputs x..x+8 read columns x-1..x+8, which must be < width.
    while x + 9 <= width {
        let (p0, p1, p2) = (px(prev, x - 1), px(prev, x), px(prev, x + 1));
        let (p3, p5) = (px(curr, x - 1), px(curr, x + 1));
        let (p6, p7, p8) = (px(next, x - 1), px(next, x), px(next, x + 1));

        // gx = (p2 - p0) + 2 * (p5 - p3) + (p8 - p6)
        let gx = i16x8_add(
            i16x8_add(i16x8_sub(p2, p0), i16x8_shl(i16x8_sub(p5, p3), 1)),
            i16x8_sub(p8, p6),
        );
        // gy = (p6 + 2 * p7 + p8) - (p0 + 2 * p1 + p2)
        let gy = i16x8_sub(
            i16x8_add(i16x8_add(p6, i16x8_shl(p7, 1)), p8),
            i16x8_add(i16x8_add(p0, i16x8_shl(p1, 1)), p2),
        );

        v128_store(dx_row.as_mut_ptr().add(x) as *mut v128, gx);
        v128_store(dy_row.as_mut_ptr().add(x) as *mut v128, gy);
        x += 8;
    }
    x
}

/// Sobel for the interior of one row (x = 1 .. width - 1) into dx_row / dy_row.
/// Border entries are left untouched.
pub(crate) fn sobel_row(prev: &[u8], curr: &[u8], next: &[u8], dx_row: &mut [i16], dy_row: &mut [i16]) {
    #[cfg(target_arch = "wasm32")]
    let start = unsafe { sobel_row_simd(prev, curr, next, dx_row, dy_row) };
    #[cfg(not(target_arch = "wasm32"))]
    let start = 1;

    for x in start..curr.len().saturating_sub(1) {
        let p0 = prev[x - 1] as i16;
        let p1 = prev[x] as i16;
        let p2 = prev[x + 1] as i16;
        let p3 = curr[x - 1] as i16;
        let p5 = curr[x + 1] as i16;
        let p6 = next[x - 1] as i16;
        let p7 = next[x] as i16;
        let p8 = next[x + 1] as i16;

        dx_row[x] = (p2 - p0) + 2 * (p5 - p3) + (p8 - p6);
        dy_row[x] = (p6 + 2 * p7 + p8) - (p0 + 2 * p1 + p2);
    }
}

/// Same 3×3 Sobel as `calculate_gradients`, written straight into separate dx
/// and dy planes, which is the layout non-maximum suppression reads. Border
/// pixels stay 0.
pub(crate) fn calculate_gradients_split(blurred: &[u8], width: usize, height: usize) -> (Vec<i16>, Vec<i16>) {
    let size = width * height;
    let mut dx = vec![0i16; size];
    let mut dy = vec![0i16; size];

    for y in 1..height.saturating_sub(1) {
        sobel_row(
            &blurred[(y - 1) * width..y * width],
            &blurred[y * width..(y + 1) * width],
            &blurred[(y + 1) * width..(y + 2) * width],
            &mut dx[y * width..(y + 1) * width],
            &mut dy[y * width..(y + 1) * width],
        );
    }

    (dx, dy)
}

/// |gx| + |gy| of the 3×3 Sobel for x = 1 .. width - 1 of one row, clamped
/// to 1023, into `out` (same indexing as the row). Border entries are left
/// untouched.
fn sobel_l1_row(prev: &[u8], curr: &[u8], next: &[u8], out: &mut [u16]) {
    #[cfg(target_arch = "wasm32")]
    let start = unsafe { sobel_l1_row_simd(prev, curr, next, out) };
    #[cfg(not(target_arch = "wasm32"))]
    let start = 1;

    for x in start..curr.len().saturating_sub(1) {
        let p0 = prev[x - 1] as i16;
        let p1 = prev[x] as i16;
        let p2 = prev[x + 1] as i16;
        let p3 = curr[x - 1] as i16;
        let p5 = curr[x + 1] as i16;
        let p6 = next[x - 1] as i16;
        let p7 = next[x] as i16;
        let p8 = next[x + 1] as i16;

        let gx = (p2 - p0) + 2 * (p5 - p3) + (p8 - p6);
        let gy = (p6 + 2 * p7 + p8) - (p0 + 2 * p1 + p2);
        out[x] = (gx.unsigned_abs() + gy.unsigned_abs()).min(1023);
    }
}

/// `sobel_l1_row` eight pixels at a time, the same arithmetic as
/// `sobel_row_simd`. |gx| + |gy| is at most 2040, so the u16 lanes are exact.
/// Returns the first x it did not handle.
#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn sobel_l1_row_simd(prev: &[u8], curr: &[u8], next: &[u8], out: &mut [u16]) -> usize {
    use std::arch::wasm32::*;

    let width = curr.len();
    #[inline(always)]
    unsafe fn px(row: &[u8], at: usize) -> v128 {
        i16x8_load_extend_u8x8(row.as_ptr().add(at))
    }

    let cap = u16x8_splat(1023);
    let mut x = 1;
    while x + 9 <= width {
        let (p0, p1, p2) = (px(prev, x - 1), px(prev, x), px(prev, x + 1));
        let (p3, p5) = (px(curr, x - 1), px(curr, x + 1));
        let (p6, p7, p8) = (px(next, x - 1), px(next, x), px(next, x + 1));

        let gx = i16x8_add(
            i16x8_add(i16x8_sub(p2, p0), i16x8_shl(i16x8_sub(p5, p3), 1)),
            i16x8_sub(p8, p6),
        );
        let gy = i16x8_sub(
            i16x8_add(i16x8_add(p6, i16x8_shl(p7, 1)), p8),
            i16x8_add(i16x8_add(p0, i16x8_shl(p1, 1)), p2),
        );
        let magnitude = u16x8_min(i16x8_add(i16x8_abs(gx), i16x8_abs(gy)), cap);
        v128_store(out.as_mut_ptr().add(x) as *mut v128, magnitude);
        x += 8;
    }
    x
}

/// Histogram of the L1 Sobel magnitude |gx| + |gy| over the interior pixels of
/// an (unblurred) grayscale frame, clamped to bin 1023. This is the input of
/// computeAdaptiveThresholds in src/edgeDetection.js, which picks the Canny
/// thresholds from it; the JS fallback builds the same histogram.
#[wasm_bindgen]
pub fn gradient_magnitude_histogram(grayscale: &[u8], width: usize, height: usize) -> Vec<u32> {
    assert!(grayscale.len() >= width * height, "grayscale smaller than width * height");
    let mut magnitudes = vec![0u16; width];
    // Four partial histograms, so runs of equal magnitudes (flat areas) do not
    // wait on the previous increment of the same counter. Counts are summed at
    // the end, so the result is the same.
    let mut partial = vec![[0u32; 4]; 1024];

    for y in 1..height.saturating_sub(1) {
        sobel_l1_row(
            &grayscale[(y - 1) * width..y * width],
            &grayscale[y * width..(y + 1) * width],
            &grayscale[(y + 1) * width..(y + 2) * width],
            &mut magnitudes,
        );
        let interior = magnitudes.get(1..width.saturating_sub(1)).unwrap_or(&[]);
        let mut chunks = interior.chunks_exact(4);
        for c in &mut chunks {
            // Every magnitude is at most 1023, so the indexes are in range.
            partial[c[0] as usize][0] += 1;
            partial[c[1] as usize][1] += 1;
            partial[c[2] as usize][2] += 1;
            partial[c[3] as usize][3] += 1;
        }
        for &m in chunks.remainder() {
            partial[m as usize][0] += 1;
        }
    }

    partial.iter().map(|p| p[0] + p[1] + p[2] + p[3]).collect()
}
