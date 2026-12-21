use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
use std::arch::wasm32::*;

// tan(67.5 degrees): splits the gradient direction into 45 degree sectors.
const TAN_67_5: f32 = 2.4142;

#[inline]
fn magnitude_scalar(gx: f32, gy: f32, l2_gradient: bool) -> f32 {
    if l2_gradient {
        (gx * gx + gy * gy).sqrt()
    } else {
        gx.abs() + gy.abs() // L1 norm
    }
}

#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn calculate_magnitude_simd(
    dx: &[i16],
    dy: &[i16],
    magnitude: &mut [f32],
    l2_gradient: bool,
) {
    let n = dx.len().min(dy.len()).min(magnitude.len());
    let (px, py, pm) = (dx.as_ptr(), dy.as_ptr(), magnitude.as_mut_ptr());
    let mut i = 0;
    // Eight pixels per step: widen i16 -> i32 -> f32, exactly like `as f32`.
    while i + 8 <= n {
        let gx16 = v128_load(px.add(i) as *const v128);
        let gy16 = v128_load(py.add(i) as *const v128);
        for (half, gx, gy) in [
            (0, i32x4_extend_low_i16x8(gx16), i32x4_extend_low_i16x8(gy16)),
            (4, i32x4_extend_high_i16x8(gx16), i32x4_extend_high_i16x8(gy16)),
        ] {
            let gx = f32x4_convert_i32x4(gx);
            let gy = f32x4_convert_i32x4(gy);
            let mag = if l2_gradient {
                f32x4_sqrt(f32x4_add(f32x4_mul(gx, gx), f32x4_mul(gy, gy)))
            } else {
                f32x4_add(f32x4_abs(gx), f32x4_abs(gy))
            };
            v128_store(pm.add(i + half) as *mut v128, mag);
        }
        i += 8;
    }
    for i in i..n {
        magnitude[i] = magnitude_scalar(dx[i] as f32, dy[i] as f32, l2_gradient);
    }
}

/// Suppression decision for one pixel.
///
/// The two neighbours along the gradient always sit at idx - offset and
/// idx + offset, so the direction only has to pick the offset:
///   vertical edge:   top / bottom                 offset = width
///   horizontal edge: left / right                 offset = 1
///   45 degrees:      top-right / bottom-left      offset = width - 1
///   135 degrees:     top-left / bottom-right      offset = width + 1
/// The pixel is kept if it is at least as strong as both neighbours. A zero
/// magnitude stays zero either way.
#[inline]
fn suppress_pixel(dx: &[i16], dy: &[i16], magnitude: &[f32], width: usize, idx: usize) -> f32 {
    let mag = magnitude[idx];
    let gx = dx[idx] as f32;
    let gy = dy[idx] as f32;
    let abs_gx = gx.abs();
    let abs_gy = gy.abs();

    let same_sign = (gx > 0.0 && gy > 0.0) || (gx < 0.0 && gy < 0.0);
    let diagonal = if same_sign { width - 1 } else { width + 1 };
    let horizontal_or_diagonal = if abs_gx > abs_gy * TAN_67_5 { 1 } else { diagonal };
    let offset = if abs_gy > abs_gx * TAN_67_5 { width } else { horizontal_or_diagonal };

    let keep = (mag >= magnitude[idx - offset]) & (mag >= magnitude[idx + offset]);
    if keep { mag } else { 0.0 }
}

/// `suppress_pixel` for four neighbouring pixels at once, idx..idx + 4.
///
/// Every candidate neighbour is loaded for all four lanes and the direction
/// masks pick one per lane. The f32 arithmetic and comparisons are the scalar
/// ones, lane by lane, so the result is bit for bit the same.
#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
#[inline]
unsafe fn suppress_4(dx: *const i16, dy: *const i16, mag: *const f32, width: usize, idx: usize) -> v128 {
    let w = width as isize;
    let at = mag.add(idx);

    let gx = f32x4_convert_i32x4(i32x4_load_extend_i16x4(dx.add(idx)));
    let gy = f32x4_convert_i32x4(i32x4_load_extend_i16x4(dy.add(idx)));
    let abs_gx = f32x4_abs(gx);
    let abs_gy = f32x4_abs(gy);
    let k = f32x4_splat(TAN_67_5);
    let zero = f32x4_splat(0.0);

    let vertical = f32x4_gt(abs_gy, f32x4_mul(abs_gx, k));
    let horizontal = f32x4_gt(abs_gx, f32x4_mul(abs_gy, k));
    let same_sign = v128_or(
        v128_and(f32x4_gt(gx, zero), f32x4_gt(gy, zero)),
        v128_and(f32x4_lt(gx, zero), f32x4_lt(gy, zero)),
    );

    // Same priority as the scalar code: vertical, then horizontal, then diagonal.
    let before = neighbours(at, -1, w, vertical, horizontal, same_sign);
    let after = neighbours(at, 1, w, vertical, horizontal, same_sign);
    let m = v128_load(at as *const v128);
    let keep = v128_and(f32x4_ge(m, before), f32x4_ge(m, after));
    // Kept lanes keep their bits, the rest become +0.0, like the scalar `0.0`.
    v128_and(m, keep)
}

/// The neighbour on one side (`side` = -1 or +1) of each of four lanes,
/// chosen by the direction masks.
#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
#[inline]
unsafe fn neighbours(at: *const f32, side: isize, w: isize, vertical: v128, horizontal: v128, same_sign: v128) -> v128 {
    let diagonal_45 = v128_load(at.offset(side * (w - 1)) as *const v128);
    let diagonal_135 = v128_load(at.offset(side * (w + 1)) as *const v128);
    let left_right = v128_load(at.offset(side) as *const v128);
    let up_down = v128_load(at.offset(side * w) as *const v128);

    let diagonal = v128_bitselect(diagonal_45, diagonal_135, same_sign);
    let n = v128_bitselect(left_right, diagonal, horizontal);
    v128_bitselect(up_down, n, vertical)
}

/// Fills `suppressed` (all zeros on entry) from the gradients. Borders stay 0.
fn suppress(dx: &[i16], dy: &[i16], magnitude: &[f32], suppressed: &mut [f32], width: usize, height: usize) {
    for y in 1..height.saturating_sub(1) {
        let row = y * width;
        let end = width.saturating_sub(1);
        let mut x = 1;

        #[cfg(target_arch = "wasm32")]
        unsafe {
            // Lanes x..x+4 must stay inside the row's interior, x + 3 < width - 1.
            while x + 4 <= end {
                let out = suppress_4(dx.as_ptr(), dy.as_ptr(), magnitude.as_ptr(), width, row + x);
                v128_store(suppressed.as_mut_ptr().add(row + x) as *mut v128, out);
                x += 4;
            }
        }

        for x in x..end {
            suppressed[row + x] = suppress_pixel(dx, dy, magnitude, width, row + x);
        }
    }
}

#[wasm_bindgen]
pub fn non_maximum_suppression(
    dx: &[i16],
    dy: &[i16],
    width: usize,
    height: usize,
    l2_gradient: bool,
) -> Vec<f32> {
    // The SIMD loop reads through raw pointers, so the planes must cover the image.
    assert!(dx.len() >= width * height && dy.len() >= width * height, "gradient planes smaller than width * height");
    let mut magnitude = vec![0.0f32; width * height];
    let mut suppressed = vec![0.0f32; width * height];

    #[cfg(target_arch = "wasm32")]
    unsafe {
        calculate_magnitude_simd(dx, dy, &mut magnitude, l2_gradient);
    }

    #[cfg(not(target_arch = "wasm32"))]
    for i in 0..magnitude.len() {
        magnitude[i] = magnitude_scalar(dx[i] as f32, dy[i] as f32, l2_gradient);
    }

    suppress(dx, dy, &magnitude, &mut suppressed, width, height);
    suppressed
}

// L1 fast path, used by the Canny pipeline in canny.rs.
//
// With the L1 norm the magnitude |gx| + |gy| is an integer of at most 2040,
// and the f32 path above only ever compares such integers with each other, so
// it keeps or drops exactly the pixels this path keeps or drops when the
// magnitudes are i16 lanes. The direction tests still run in f32, the same
// operations as `suppress_4`. The kept magnitudes come out as u16, which
// hysteresis compares with the thresholds exactly (see canny.rs).
//
// Gradients and magnitudes are computed a row ahead into three-row rings, so
// neither the dx / dy planes nor a magnitude plane are ever stored.

/// Suppressed L1 magnitude of a blurred frame: the same values as
/// `non_maximum_suppression(dx, dy, width, height, false)` on the gradients of
/// `calculate_gradients_split(blurred, width, height)`, as u16.
pub(crate) fn suppressed_l1(blurred: &[u8], width: usize, height: usize) -> Vec<u16> {
    let mut suppressed = vec![0u16; width * height];
    if width < 3 || height < 3 {
        return suppressed; // no interior pixels
    }

    // Slot r % 3 holds row r. Rows 0 and height - 1, and columns 0 and
    // width - 1, have zero gradients, like the planes of the reference path.
    let mut gx = vec![0i16; 3 * width];
    let mut gy = vec![0i16; 3 * width];
    let mut mag = vec![0i16; 3 * width];

    let fill_row = |r: usize, gx: &mut [i16], gy: &mut [i16], mag: &mut [i16]| {
        let s = (r % 3) * width;
        let (gx_row, gy_row, mag_row) = (&mut gx[s..s + width], &mut gy[s..s + width], &mut mag[s..s + width]);
        if r == 0 || r == height - 1 {
            gx_row.fill(0);
            gy_row.fill(0);
            mag_row.fill(0);
            return;
        }
        crate::gradient_calculation::sobel_row(
            &blurred[(r - 1) * width..r * width],
            &blurred[r * width..(r + 1) * width],
            &blurred[(r + 1) * width..(r + 2) * width],
            gx_row,
            gy_row,
        );
        // The border columns of all three stay 0: sobel_row leaves them alone
        // and |0| + |0| is 0.
        l1_row(gx_row, gy_row, mag_row);
    };

    fill_row(0, &mut gx, &mut gy, &mut mag);
    fill_row(1, &mut gx, &mut gy, &mut mag);
    for y in 1..height - 1 {
        fill_row(y + 1, &mut gx, &mut gy, &mut mag);
        let (p, c, n) = (((y - 1) % 3) * width, (y % 3) * width, ((y + 1) % 3) * width);
        let out = &mut suppressed[y * width..(y + 1) * width];
        suppress_row_l1(
            &gx[c..c + width],
            &gy[c..c + width],
            &mag[p..p + width],
            &mag[c..c + width],
            &mag[n..n + width],
            out,
        );
    }

    suppressed
}

/// mag = |gx| + |gy|, exact in i16 (at most 2040).
fn l1_row(gx: &[i16], gy: &[i16], mag: &mut [i16]) {
    #[cfg(target_arch = "wasm32")]
    let start = unsafe { l1_row_simd(gx, gy, mag) };
    #[cfg(not(target_arch = "wasm32"))]
    let start = 0;
    for x in start..mag.len() {
        mag[x] = gx[x].abs() + gy[x].abs();
    }
}

#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn l1_row_simd(gx: &[i16], gy: &[i16], mag: &mut [i16]) -> usize {
    let n = mag.len().min(gx.len()).min(gy.len());
    let mut x = 0;
    while x + 8 <= n {
        let a = v128_load(gx.as_ptr().add(x) as *const v128);
        let b = v128_load(gy.as_ptr().add(x) as *const v128);
        v128_store(mag.as_mut_ptr().add(x) as *mut v128, i16x8_add(i16x8_abs(a), i16x8_abs(b)));
        x += 8;
    }
    x
}

/// One interior row of `suppressed_l1`: x = 1 .. width - 1.
fn suppress_row_l1(gx: &[i16], gy: &[i16], prev: &[i16], curr: &[i16], next: &[i16], out: &mut [u16]) {
    let width = curr.len();
    let end = width - 1;
    #[cfg(target_arch = "wasm32")]
    let start = unsafe { suppress_row_l1_simd(gx, gy, prev, curr, next, out) };
    #[cfg(not(target_arch = "wasm32"))]
    let start = 1;

    for x in start..end {
        let (fx, fy) = (gx[x] as f32, gy[x] as f32);
        let (abs_gx, abs_gy) = (fx.abs(), fy.abs());
        let same_sign = (fx > 0.0 && fy > 0.0) || (fx < 0.0 && fy < 0.0);
        let (before, after) = if abs_gy > abs_gx * TAN_67_5 {
            (prev[x], next[x])
        } else if abs_gx > abs_gy * TAN_67_5 {
            (curr[x - 1], curr[x + 1])
        } else if same_sign {
            (prev[x + 1], next[x - 1]) // idx -/+ (width - 1)
        } else {
            (prev[x - 1], next[x + 1]) // idx -/+ (width + 1)
        };
        let m = curr[x];
        out[x] = if m >= before && m >= after { m as u16 } else { 0 };
    }
}

/// `suppress_row_l1` eight pixels at a time while x + 8 <= width - 1, so every
/// read (x - 1 ..= x + 8) stays in the row. Returns the first x it did not
/// handle.
///
/// Direction tests use exact integer arithmetic: for integers ax, ay in 0..=1020,
/// ay * 10000 > ax * 24142 matches (ay as f32) > (ax as f32) * 2.4142f32 on all
/// 1,042,441 pairs without any float conversions.
#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn suppress_row_l1_simd(gx: &[i16], gy: &[i16], prev: &[i16], curr: &[i16], next: &[i16], out: &mut [u16]) -> usize {
    let end = curr.len() - 1;
    let k_num = u16x8_splat(24142);
    let k_den = u16x8_splat(10000);
    let zero = i16x8_splat(0);
    let (gp, gyp) = (gx.as_ptr(), gy.as_ptr());
    let (pp, cp, np) = (prev.as_ptr(), curr.as_ptr(), next.as_ptr());
    let op = out.as_mut_ptr();
    let mut x = 1;
    while x + 8 <= end {
        let gx16 = v128_load(gp.add(x) as *const v128);
        let gy16 = v128_load(gyp.add(x) as *const v128);

        let ax = i16x8_abs(gx16);
        let ay = i16x8_abs(gy16);
        let vertical = i16x8_narrow_i32x4(
            u32x4_gt(u32x4_extmul_low_u16x8(ay, k_den), u32x4_extmul_low_u16x8(ax, k_num)),
            u32x4_gt(u32x4_extmul_high_u16x8(ay, k_den), u32x4_extmul_high_u16x8(ax, k_num)),
        );
        let horizontal = i16x8_narrow_i32x4(
            u32x4_gt(u32x4_extmul_low_u16x8(ax, k_den), u32x4_extmul_low_u16x8(ay, k_num)),
            u32x4_gt(u32x4_extmul_high_u16x8(ax, k_den), u32x4_extmul_high_u16x8(ay, k_num)),
        );
        let same_sign = v128_or(
            v128_and(i16x8_gt(gx16, zero), i16x8_gt(gy16, zero)),
            v128_and(i16x8_lt(gx16, zero), i16x8_lt(gy16, zero)),
        );

        // Same priority as the scalar code: vertical, then horizontal, then diagonal.
        let before = v128_bitselect(
            v128_load(pp.add(x) as *const v128),
            v128_bitselect(
                v128_load(cp.add(x - 1) as *const v128),
                v128_bitselect(
                    v128_load(pp.add(x + 1) as *const v128),
                    v128_load(pp.add(x - 1) as *const v128),
                    same_sign,
                ),
                horizontal,
            ),
            vertical,
        );
        let after = v128_bitselect(
            v128_load(np.add(x) as *const v128),
            v128_bitselect(
                v128_load(cp.add(x + 1) as *const v128),
                v128_bitselect(
                    v128_load(np.add(x - 1) as *const v128),
                    v128_load(np.add(x + 1) as *const v128),
                    same_sign,
                ),
                horizontal,
            ),
            vertical,
        );
        let m = v128_load(cp.add(x) as *const v128);
        let keep = v128_and(i16x8_ge(m, before), i16x8_ge(m, after));
        v128_store(op.add(x) as *mut v128, v128_and(m, keep));
        x += 8;
    }
    x
}
