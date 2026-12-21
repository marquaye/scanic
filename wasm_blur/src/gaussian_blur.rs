use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
use std::arch::wasm32::*;

const FIXED_POINT_SCALE: f32 = 65536.0; // 2^16

// Fixed-point kernel for better performance
type FixedPoint = u32;

// Convert float to fixed point
#[inline]
fn to_fixed_point(val: f32) -> FixedPoint {
    (val * FIXED_POINT_SCALE + 0.5) as FixedPoint
}

// Optimized 1D Gaussian kernel creation with fixed-point arithmetic
#[inline]
pub fn create_gaussian_kernel_fixed(size: usize, sigma: f32) -> Vec<FixedPoint> {
    let mut kernel = Vec::with_capacity(size);
    let mut float_kernel = Vec::with_capacity(size);

    let half_size = (size / 2) as i32;
    let neg_inv_2sigma_sq = -1.0 / (2.0 * sigma * sigma);
    let mut sum = 0.0;

    // Calculate kernel values in floating point first
    for i in 0..size {
        let x = i as i32 - half_size;
        let val = ((x * x) as f32 * neg_inv_2sigma_sq).exp();
        float_kernel.push(val);
        sum += val;
    }

    // Normalize and convert to fixed point
    let inv_sum = 1.0 / sum;
    for &val in float_kernel.iter() {
        kernel.push(to_fixed_point(val * inv_sum));
    }

    kernel
}

// The blur is defined pixel by pixel, with the image edge clamped:
//
//   horizontal  h[x] = (sum_i k[i] * src[clamp(x + i - half)]) >> 8      (Q8)
//   vertical    out  = min(255, (sum_i k[i] * h[clamp(y + i - half)]) >> 24)
//
// with k the Q16 kernel above. Both sums fit in u32 for every kernel this
// module can build (255 * sum(k) and max(h) * sum(k) stay below 2^32), so the
// SIMD paths below compute them in u32 lanes and give exactly the same bytes
// as the u64 reference. `fits_in_u32` checks that bound per kernel; a kernel
// that broke it would take the u64 path instead.

/// Whether both passes of this kernel can run in u32 without overflow.
fn fits_in_u32(kernel: &[FixedPoint]) -> bool {
    let sum: u64 = kernel.iter().map(|&k| k as u64).sum();
    let max_h = (255 * sum) >> 8;
    255 * sum <= u32::MAX as u64 && max_h * sum <= u32::MAX as u64
}

/// One horizontal output with clamped reads, the reference definition.
#[inline]
fn horizontal_clamped(row: &[u8], x: usize, kernel: &[FixedPoint]) -> u32 {
    let half = kernel.len() / 2;
    let last = row.len() - 1;
    let mut sum = 0u64;
    for (i, &k) in kernel.iter().enumerate() {
        let px = (x + i).saturating_sub(half).min(last);
        sum += row[px] as u64 * k as u64;
    }
    (sum >> 8) as u32
}

/// One vertical output with clamped reads, the reference definition.
#[inline]
fn vertical_clamped(src: &[u32], width: usize, height: usize, x: usize, y: usize, kernel: &[FixedPoint]) -> u8 {
    let half = kernel.len() / 2;
    let mut sum = 0u64;
    for (i, &k) in kernel.iter().enumerate() {
        let ny = (y + i).saturating_sub(half).min(height - 1);
        sum += src[ny * width + x] as u64 * k as u64;
    }
    (sum >> 24).min(255) as u8
}

/// Horizontal outputs for x in [start, end), where no read needs clamping.
/// Returns the first x it did not handle.
#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn horizontal_interior_simd(
    row: &[u8],
    out: &mut [u32],
    start: usize,
    end: usize,
    kernel: &[FixedPoint],
) -> usize {
    let half = kernel.len() / 2;
    let src = row.as_ptr();
    let dst = out.as_mut_ptr();
    let mut x = start;
    // Eight outputs per step: each tap reads 8 consecutive bytes, widens them
    // to two u32x4 and accumulates k * pixel.
    while x + 8 <= end {
        let mut lo = u32x4_splat(0);
        let mut hi = u32x4_splat(0);
        for (i, &k) in kernel.iter().enumerate() {
            let bytes = core::ptr::read_unaligned(src.add(x + i - half) as *const u64);
            let px = u16x8_extend_low_u8x16(u64x2(bytes, 0));
            let kv = u32x4_splat(k);
            lo = u32x4_add(lo, u32x4_mul(u32x4_extend_low_u16x8(px), kv));
            hi = u32x4_add(hi, u32x4_mul(u32x4_extend_high_u16x8(px), kv));
        }
        v128_store(dst.add(x) as *mut v128, u32x4_shr(lo, 8));
        v128_store(dst.add(x + 4) as *mut v128, u32x4_shr(hi, 8));
        x += 8;
    }
    x
}

fn horizontal_pass(src: &[u8], dst: &mut [u32], width: usize, height: usize, kernel: &[FixedPoint], simd: bool) {
    let half = kernel.len() / 2;
    // Outputs in [start, end) read only in-bounds pixels.
    let start = half.min(width);
    let end = width.saturating_sub(half).max(start);

    for y in 0..height {
        let row = &src[y * width..(y + 1) * width];
        let out = &mut dst[y * width..(y + 1) * width];

        for x in 0..start {
            out[x] = horizontal_clamped(row, x, kernel);
        }

        let mut x = start;
        #[cfg(target_arch = "wasm32")]
        if simd {
            x = unsafe { horizontal_interior_simd(row, out, start, end, kernel) };
        }
        #[cfg(not(target_arch = "wasm32"))]
        let _ = simd;

        for x in x..end {
            out[x] = if simd {
                // fits_in_u32 holds, so the u32 sum is exact.
                let mut sum = 0u32;
                for (i, &k) in kernel.iter().enumerate() {
                    sum = sum.wrapping_add(row[x + i - half] as u32 * k);
                }
                sum >> 8
            } else {
                horizontal_clamped(row, x, kernel)
            };
        }

        for x in end..width {
            out[x] = horizontal_clamped(row, x, kernel);
        }
    }
}

/// One output row of the vertical pass. `rows` holds the (already clamped)
/// start offset of each tap's source row. Returns the first x it did not handle.
#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn vertical_row_simd(src: &[u32], rows: &[usize], out: &mut [u8], kernel: &[FixedPoint]) -> usize {
    let width = out.len();
    let src = src.as_ptr();
    let dst = out.as_mut_ptr();
    let mut x = 0;
    // Sixteen outputs per step: four u32x4 accumulators, narrowed to bytes.
    while x + 16 <= width {
        let mut acc = [u32x4_splat(0); 4];
        for (&row, &k) in rows.iter().zip(kernel.iter()) {
            let kv = u32x4_splat(k);
            let p = src.add(row + x);
            for (j, a) in acc.iter_mut().enumerate() {
                let v = v128_load(p.add(j * 4) as *const v128);
                *a = u32x4_add(*a, u32x4_mul(v, kv));
            }
        }
        // >> 24 leaves at most 255, so the saturating narrows are exact.
        let a = i16x8_narrow_i32x4(u32x4_shr(acc[0], 24), u32x4_shr(acc[1], 24));
        let b = i16x8_narrow_i32x4(u32x4_shr(acc[2], 24), u32x4_shr(acc[3], 24));
        v128_store(dst.add(x) as *mut v128, u8x16_narrow_i16x8(a, b));
        x += 16;
    }
    x
}

fn vertical_pass(src: &[u32], dst: &mut [u8], width: usize, height: usize, kernel: &[FixedPoint], simd: bool) {
    let half = kernel.len() / 2;
    let mut rows = vec![0usize; kernel.len()];

    for y in 0..height {
        // Clamping is per row here, so every x of the row reads the same rows.
        for (i, row) in rows.iter_mut().enumerate() {
            *row = (y + i).saturating_sub(half).min(height - 1) * width;
        }
        let out = &mut dst[y * width..(y + 1) * width];

        let mut x = 0;
        #[cfg(target_arch = "wasm32")]
        if simd {
            x = unsafe { vertical_row_simd(src, &rows, out, kernel) };
        }
        #[cfg(not(target_arch = "wasm32"))]
        let _ = simd;

        for x in x..width {
            out[x] = vertical_clamped(src, width, height, x, y, kernel);
        }
    }
}

/// Whether `blur_u16_rows` computes exactly the reference blur for this
/// kernel (on top of `fits_in_u32`): the taps are symmetric, so mirrored
/// pixels can be added before multiplying, every tap fits a u16 lane, and
/// every horizontal output fits a u16.
#[cfg(target_arch = "wasm32")]
fn fits_in_u16_rows(kernel: &[FixedPoint]) -> bool {
    let n = kernel.len();
    let symmetric = (0..n / 2).all(|i| kernel[i] == kernel[n - 1 - i]);
    let sum: u64 = kernel.iter().map(|&k| k as u64).sum();
    symmetric && kernel.iter().all(|&k| k <= u16::MAX as u32) && (255 * sum) >> 8 <= u16::MAX as u64
}

/// Horizontal pass of one row into u16 outputs. Same values as
/// `horizontal_pass`: k * (a + b) = k * a + k * b exactly in u32, because
/// `fits_in_u32` bounds the whole sum.
#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn horizontal_row_u16(row: &[u8], out: &mut [u16], kernel: &[FixedPoint]) {
    let width = row.len();
    let half = kernel.len() / 2;
    let src = row.as_ptr();

    for x in 0..half.min(width) {
        out[x] = horizontal_clamped(row, x, kernel) as u16;
    }

    // Sixteen outputs per step read x - half .. x + 15 + half.
    let mut x = half;
    while x + 16 + half <= width {
        let mut a0 = u32x4_splat(0);
        let mut a1 = u32x4_splat(0);
        let mut a2 = u32x4_splat(0);
        let mut a3 = u32x4_splat(0);
        for i in 0..half {
            // Taps i and n - 1 - i share a weight; their pixel sum fits a u16.
            let a = v128_load(src.add(x - half + i) as *const v128);
            let b = v128_load(src.add(x + half - i) as *const v128);
            let lo = i16x8_add(u16x8_extend_low_u8x16(a), u16x8_extend_low_u8x16(b));
            let hi = i16x8_add(u16x8_extend_high_u8x16(a), u16x8_extend_high_u8x16(b));
            let kv = u16x8_splat(kernel[i] as u16);
            a0 = u32x4_add(a0, u32x4_extmul_low_u16x8(lo, kv));
            a1 = u32x4_add(a1, u32x4_extmul_high_u16x8(lo, kv));
            a2 = u32x4_add(a2, u32x4_extmul_low_u16x8(hi, kv));
            a3 = u32x4_add(a3, u32x4_extmul_high_u16x8(hi, kv));
        }
        let c = v128_load(src.add(x) as *const v128);
        let lo = u16x8_extend_low_u8x16(c);
        let hi = u16x8_extend_high_u8x16(c);
        let kv = u16x8_splat(kernel[half] as u16);
        a0 = u32x4_add(a0, u32x4_extmul_low_u16x8(lo, kv));
        a1 = u32x4_add(a1, u32x4_extmul_high_u16x8(lo, kv));
        a2 = u32x4_add(a2, u32x4_extmul_low_u16x8(hi, kv));
        a3 = u32x4_add(a3, u32x4_extmul_high_u16x8(hi, kv));

        // Every output fits a u16 (fits_in_u16_rows), so the narrows are exact.
        let dst = out.as_mut_ptr().add(x);
        v128_store(dst as *mut v128, u16x8_narrow_i32x4(u32x4_shr(a0, 8), u32x4_shr(a1, 8)));
        v128_store(dst.add(8) as *mut v128, u16x8_narrow_i32x4(u32x4_shr(a2, 8), u32x4_shr(a3, 8)));
        x += 16;
    }

    for x in x..width {
        out[x] = horizontal_clamped(row, x, kernel) as u16;
    }
}

/// The blur with u16 horizontal outputs kept for only the `kernel.len()` rows
/// the vertical pass needs, instead of a u32 plane for the whole image. Gives
/// exactly the bytes of the reference passes when `fits_in_u32` and
/// `fits_in_u16_rows` hold and the width covers one SIMD step.
#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn blur_u16_rows(grayscale: &[u8], width: usize, height: usize, kernel: &[FixedPoint]) -> Vec<u8> {
    let n = kernel.len();
    let half = n / 2;
    // Source row r lives in slot r % n. Output row y reads rows
    // y - half ..= y + half (clamped): at most n consecutive rows, so their
    // slots differ, and row r is only overwritten by row r + n, which is first
    // needed after the last output row that reads r.
    let mut ring = vec![0u16; n * width];
    let mut result = vec![0u8; width * height];
    let mut next_row = 0;
    let mut offsets = vec![0usize; n];

    for y in 0..height {
        let last_needed = (y + half).min(height - 1);
        while next_row <= last_needed {
            let slot = (next_row % n) * width;
            horizontal_row_u16(
                &grayscale[next_row * width..(next_row + 1) * width],
                &mut ring[slot..slot + width],
                kernel,
            );
            next_row += 1;
        }
        for (i, offset) in offsets.iter_mut().enumerate() {
            *offset = ((y + i).saturating_sub(half).min(height - 1) % n) * width;
        }

        let out = &mut result[y * width..(y + 1) * width];
        let src = ring.as_ptr();
        let mut x = 0;
        while x + 16 <= width {
            let mut a0 = u32x4_splat(0);
            let mut a1 = u32x4_splat(0);
            let mut a2 = u32x4_splat(0);
            let mut a3 = u32x4_splat(0);
            for (&offset, &k) in offsets.iter().zip(kernel.iter()) {
                let kv = u16x8_splat(k as u16);
                let lo = v128_load(src.add(offset + x) as *const v128);
                let hi = v128_load(src.add(offset + x + 8) as *const v128);
                a0 = u32x4_add(a0, u32x4_extmul_low_u16x8(lo, kv));
                a1 = u32x4_add(a1, u32x4_extmul_high_u16x8(lo, kv));
                a2 = u32x4_add(a2, u32x4_extmul_low_u16x8(hi, kv));
                a3 = u32x4_add(a3, u32x4_extmul_high_u16x8(hi, kv));
            }
            // >> 24 leaves at most 255, so the saturating narrows are exact.
            let a = i16x8_narrow_i32x4(u32x4_shr(a0, 24), u32x4_shr(a1, 24));
            let b = i16x8_narrow_i32x4(u32x4_shr(a2, 24), u32x4_shr(a3, 24));
            v128_store(out.as_mut_ptr().add(x) as *mut v128, u8x16_narrow_i16x8(a, b));
            x += 16;
        }
        for x in x..width {
            let mut sum = 0u64;
            for (&offset, &k) in offsets.iter().zip(kernel.iter()) {
                sum += ring[offset + x] as u64 * k as u64;
            }
            out[x] = (sum >> 24).min(255) as u8;
        }
    }

    result
}

// Main blur function using fixed-point arithmetic
#[wasm_bindgen]
pub fn blur(
    grayscale: &[u8],
    width: usize,
    height: usize,
    kernel_size: usize,
    mut sigma: f32,
) -> Vec<u8> {
    // Validate inputs
    if grayscale.len() != width * height {
        panic!("Input array size doesn't match width * height");
    }
    if kernel_size == 0 || kernel_size % 2 == 0 {
        panic!("Kernel size must be odd and greater than 0");
    }
    if width == 0 || height == 0 {
        return Vec::new();
    }

    // Calculate sigma using OpenCV's default formula if not provided
    if sigma <= 0.0 {
        sigma = 0.3 * (((kernel_size - 1) as f32) * 0.5 - 1.0) + 0.8;
    }

    let kernel_fixed = create_gaussian_kernel_fixed(kernel_size, sigma);
    let simd = fits_in_u32(&kernel_fixed);

    #[cfg(target_arch = "wasm32")]
    if simd && fits_in_u16_rows(&kernel_fixed) && width >= 16 + kernel_size {
        return unsafe { blur_u16_rows(grayscale, width, height, &kernel_fixed) };
    }

    let pixel_count = width * height;
    let mut temp_buffer = vec![0u32; pixel_count];
    let mut result = vec![0u8; pixel_count];

    horizontal_pass(grayscale, &mut temp_buffer, width, height, &kernel_fixed, simd);
    vertical_pass(&temp_buffer, &mut result, width, height, &kernel_fixed, simd);

    result
}
