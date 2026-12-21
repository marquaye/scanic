use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
use std::arch::wasm32::*;

/// BT.709 luminance of RGBA pixels with integer weights:
/// gray = (r * 54 + g * 183 + b * 19) >> 8, alpha ignored. Same formula as the
/// JS conversion in src/index.js. The weighted sum is at most 255 * 256, so it
/// fits a u16 lane exactly.
#[wasm_bindgen]
pub fn rgba_to_grayscale(rgba: &[u8]) -> Vec<u8> {
    let pixels = rgba.len() / 4;
    let mut gray = vec![0u8; pixels];

    #[cfg(target_arch = "wasm32")]
    let start = unsafe { rgba_to_grayscale_simd(rgba, &mut gray) };
    #[cfg(not(target_arch = "wasm32"))]
    let start = 0;

    for (i, g) in gray.iter_mut().enumerate().skip(start) {
        let (r, gr, b) = (rgba[4 * i] as u32, rgba[4 * i + 1] as u32, rgba[4 * i + 2] as u32);
        *g = ((r * 54 + gr * 183 + b * 19) >> 8) as u8;
    }
    gray
}

/// Sixteen pixels per step. Returns the first pixel it did not handle.
///
/// Each pixel is two u16 lanes, r | g << 8 and b | a << 8. Multiplying the low
/// bytes by (54, 19) and the high bytes by (183, 0) gives r * 54 + g * 183 and
/// b * 19, and the pairwise add sums them per pixel. Every partial and the sum
/// are at most 255 * 256, so the u16 products are exact.
#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn rgba_to_grayscale_simd(rgba: &[u8], gray: &mut [u8]) -> usize {
    let src = rgba.as_ptr();
    let dst = gray.as_mut_ptr();
    let low_byte = u16x8_splat(0xff);
    let low_weights = u16x8(54, 19, 54, 19, 54, 19, 54, 19);
    let high_weights = u16x8(183, 0, 183, 0, 183, 0, 183, 0);
    let mut i = 0;
    while i + 16 <= gray.len() {
        let mut lum = [u32x4_splat(0); 4];
        for (j, l) in lum.iter_mut().enumerate() {
            let px = v128_load(src.add(4 * (i + 4 * j)) as *const v128);
            let partial = i16x8_add(
                i16x8_mul(v128_and(px, low_byte), low_weights),
                i16x8_mul(u16x8_shr(px, 8), high_weights),
            );
            *l = u32x4_shr(u32x4_extadd_pairwise_u16x8(partial), 8);
        }
        // Every lane is at most 255, so the saturating narrows are exact.
        let lo = i16x8_narrow_i32x4(lum[0], lum[1]);
        let hi = i16x8_narrow_i32x4(lum[2], lum[3]);
        v128_store(dst.add(i) as *mut v128, u8x16_narrow_i16x8(lo, hi));
        i += 16;
    }
    i
}
