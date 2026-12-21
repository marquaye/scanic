#![no_std]
//! Perspective warp with bilinear sampling, four output pixels per step.
//!
//! The JS caller copies the RGBA source region into this module's memory,
//! calls `warp_f32` or `warp_f64` and reads the RGBA output back. A call can
//! produce a band of output rows from a crop of the source, which lets
//! several workers warp one image in parallel.
//!
//! Sample positions follow the JS warpRow in src/index.js: the inverse matrix
//! maps the output pixel to the source, the position is clamped to the source
//! bounds and the four neighbours are blended. The blend runs in 16-bit fixed
//! point (Q15 weights, Q7 intermediates), so a channel can differ from the
//! float blend by at most 1. Alpha is always 255.

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

extern "C" {
    static __heap_base: u8;
}

/// Makes `bytes` of memory usable after the heap base and returns its address,
/// or 0 if memory could not grow.
#[no_mangle]
pub extern "C" fn reserve(bytes: usize) -> usize {
    let base = unsafe { &__heap_base as *const u8 as usize };
    let need = match base.checked_add(bytes) {
        Some(n) => n,
        None => return 0,
    };
    let have = memory_size(0) * 65536;
    if need > have {
        let pages = (need - have + 65535) / 65536;
        if memory_grow(0, pages) == usize::MAX {
            return 0;
        }
    }
    base
}

/// Fraction bits of the Q7 intermediate pixel values. Blend weights use Q15
/// via i16x8_q15mulr_sat, giving max error < 0.01 brightness levels vs float.
const Q7_BITS: u32 = 7;
/// Using 32767 keeps floor(fx * scale + 0.5) in 0..=32767 without a clamp.
const Q15_SCALE: f32 = 32767.0;
/// Fraction bits for the scalar fallback (degenerate NaN spans only).
const BITS: u32 = 11;
const ONE: i32 = 1 << BITS;

/// Laid out by the JS side (src/warpWasm.js): 9 f64 then 12 i32.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Params {
    /// Inverse perspective matrix, row major (output pixel to source pixel).
    m: [f64; 9],
    /// Width of the source buffer in pixels. The buffer starts at (org_x, org_y).
    src_w: u32,
    /// Inclusive source bounds that sample positions are clamped to.
    min_x: i32,
    min_y: i32,
    max_x: i32,
    max_y: i32,
    out_w: u32,
    /// Number of output rows to produce, starting at output row `row0`.
    /// Output row `row0` goes to the start of `dst`.
    out_h: u32,
    row0: u32,
    /// Source pixel at the start of the buffer. Every pixel a sample reads
    /// must be inside the buffer.
    org_x: i32,
    org_y: i32,
    _pad: [u32; 2],
}

#[inline(always)]
fn clampf(v: f64, lo: f64, hi: f64) -> f64 {
    // Written like the JS so that NaN passes through unchanged.
    if v < lo {
        lo
    } else if v > hi {
        hi
    } else {
        v
    }
}

/// True when the inverse projective mapping is guaranteed finite and non-zero
/// in f32 over the entire output band, so sx and sy can never be NaN.
fn safe_f32_domain(p: &Params) -> bool {
    let m = &p.m;
    for &v in m {
        if !v.is_finite() {
            return false;
        }
    }
    if p.out_w == 0 || p.out_h == 0 {
        return true;
    }
    let x1 = (p.out_w - 1) as f64;
    let y0 = p.row0 as f64;
    let y1 = (p.row0 + p.out_h - 1) as f64;
    let w00 = m[7] * y0 + m[8];
    let w10 = m[6] * x1 + m[7] * y0 + m[8];
    let w01 = m[7] * y1 + m[8];
    let w11 = m[6] * x1 + m[7] * y1 + m[8];
    let all_pos = w00 > 0.0 && w10 > 0.0 && w01 > 0.0 && w11 > 0.0;
    let all_neg = w00 < 0.0 && w10 < 0.0 && w01 < 0.0 && w11 < 0.0;
    if !(all_pos || all_neg) {
        return false;
    }
    let min_w = w00.abs().min(w10.abs()).min(w01.abs()).min(w11.abs());
    let max_w = w00.abs().max(w10.abs()).max(w01.abs()).max(w11.abs());
    if !(min_w > 1e-20 && max_w < 1e20) {
        return false;
    }
    let max_n = (m[0].abs() * x1 + m[1].abs() * y1 + m[2].abs())
        .max(m[3].abs() * x1 + m[4].abs() * y1 + m[5].abs());
    max_n < 1e20
}

/// Positions in f32. The four positions of a step start from f64 values every
/// 64 pixels and step in f32x4 within each chunk, keeping position error well
/// below one Q15 weight step. Use it when the mapping does not fold.
///
/// The source buffer needs 8 bytes of slack after its last pixel: when x0 is
/// the last column the right neighbour is read with weight 0.
#[no_mangle]
#[target_feature(enable = "simd128")]
pub unsafe extern "C" fn warp_f32(p: *const Params, src: *const u8, dst: *mut u32) {
    let p = &*p;
    let m = &p.m;
    let lox = f32x4_splat(p.min_x as f32);
    let loy = f32x4_splat(p.min_y as f32);
    let hix = f32x4_splat(p.max_x as f32);
    let hiy = f32x4_splat(p.max_y as f32);
    let one_f = f32x4_splat(1.0);
    let lane = f32x4(0.0, 1.0, 2.0, 3.0);
    let d_w = f32x4_mul(lane, f32x4_splat(m[6] as f32));
    let d_x = f32x4_mul(lane, f32x4_splat(m[0] as f32));
    let d_y = f32x4_mul(lane, f32x4_splat(m[3] as f32));
    let step_w = f32x4_splat((4.0 * m[6]) as f32);
    let step_x = f32x4_splat((4.0 * m[0]) as f32);
    let step_y = f32x4_splat((4.0 * m[3]) as f32);
    let k = Consts::new(p);
    let out_w = p.out_w as usize;
    if !safe_f32_domain(p) {
        warp_f64(p, src, dst);
        return;
    }

    let full_end = out_w & !3;
    for oy in p.row0..p.row0 + p.out_h {
        let oyf = oy as f64;
        let nx0 = m[1] * oyf + m[2];
        let ny0 = m[4] * oyf + m[5];
        let w0 = m[7] * oyf + m[8];
        let row = dst.add((oy - p.row0) as usize * out_w);
        let mut ox = 0usize;

        // Fast path: non-folding finite mapping, no per-step NaN or tail checks.
        while ox < full_end {
            let chunk_end = (ox + 64).min(full_end);
            let oxf = ox as f64;
            let mut w = f32x4_add(f32x4_splat((m[6] * oxf + w0) as f32), d_w);
            let mut nx = f32x4_add(f32x4_splat((m[0] * oxf + nx0) as f32), d_x);
            let mut ny = f32x4_add(f32x4_splat((m[3] * oxf + ny0) as f32), d_y);
            while ox < chunk_end {
                let inv = f32x4_div(one_f, w);
                let sx = f32x4_pmin(hix, f32x4_pmax(lox, f32x4_mul(nx, inv)));
                let sy = f32x4_pmin(hiy, f32x4_pmax(loy, f32x4_mul(ny, inv)));
                let x0 = i32x4_trunc_sat_f32x4(sx);
                let y0 = i32x4_trunc_sat_f32x4(sy);
                let wx = i32x4_trunc_sat_f32x4(f32x4_add(f32x4_mul(f32x4_sub(sx, f32x4_convert_i32x4(x0)), k.q15f), k.halff));
                let wy = i32x4_trunc_sat_f32x4(f32x4_add(f32x4_mul(f32x4_sub(sy, f32x4_convert_i32x4(y0)), k.q15f), k.halff));
                store4_full(&k, src, row, ox, x0, y0, wx, wy);
                w = f32x4_add(w, step_w);
                nx = f32x4_add(nx, step_x);
                ny = f32x4_add(ny, step_y);
                ox += 4;
            }
        }
        if ox < out_w {
            let oxf = ox as f64;
            let w = f32x4_add(f32x4_splat((m[6] * oxf + w0) as f32), d_w);
            let nx = f32x4_add(f32x4_splat((m[0] * oxf + nx0) as f32), d_x);
            let ny = f32x4_add(f32x4_splat((m[3] * oxf + ny0) as f32), d_y);
            let inv = f32x4_div(one_f, w);
            let sx = f32x4_pmin(hix, f32x4_pmax(lox, f32x4_mul(nx, inv)));
            let sy = f32x4_pmin(hiy, f32x4_pmax(loy, f32x4_mul(ny, inv)));
            let x0 = i32x4_trunc_sat_f32x4(sx);
            let y0 = i32x4_trunc_sat_f32x4(sy);
            let wx = i32x4_trunc_sat_f32x4(f32x4_add(f32x4_mul(f32x4_sub(sx, f32x4_convert_i32x4(x0)), k.q15f), k.halff));
            let wy = i32x4_trunc_sat_f32x4(f32x4_add(f32x4_mul(f32x4_sub(sy, f32x4_convert_i32x4(y0)), k.q15f), k.halff));
            store4_tail(&k, src, row, ox, out_w - ox, x0, y0, wx, wy);
        }
    }
}

/// Positions in f64, exactly as the JS computes them. Slower than warp_f32;
/// used when the mapping folds, where f32 positions can drift.
#[no_mangle]
#[target_feature(enable = "simd128")]
pub unsafe extern "C" fn warp_f64(p: *const Params, src: *const u8, dst: *mut u32) {
    let p = &*p;
    let m = &p.m;
    let lox = f64x2_splat(p.min_x as f64);
    let loy = f64x2_splat(p.min_y as f64);
    let hix = f64x2_splat(p.max_x as f64);
    let hiy = f64x2_splat(p.max_y as f64);
    let one_d = f64x2_splat(1.0);
    let q15f = f64x2_splat(Q15_SCALE as f64);
    let halff = f64x2_splat(0.5);
    let i00 = f64x2_splat(m[0]);
    let i10 = f64x2_splat(m[3]);
    let i20 = f64x2_splat(m[6]);
    let lane_lo = f64x2(0.0, 1.0);
    let lane_hi = f64x2(2.0, 3.0);
    let k = Consts::new(p);
    let out_w = p.out_w as usize;
    for oy in p.row0..p.row0 + p.out_h {
        let oyf = oy as f64;
        let iy1 = f64x2_splat(m[1] * oyf + m[2]);
        let iy2 = f64x2_splat(m[4] * oyf + m[5]);
        let iy3 = f64x2_splat(m[7] * oyf + m[8]);
        let row = dst.add((oy - p.row0) as usize * out_w);
        let mut ox = 0usize;
        while ox < out_w {
            let base = f64x2_splat(ox as f64);
            let xa = f64x2_add(base, lane_lo);
            let xb = f64x2_add(base, lane_hi);
            // Same expression order as warpRow: (i00*ox + iy1) * (1 / (i20*ox + iy3))
            let inva = f64x2_div(one_d, f64x2_add(f64x2_mul(i20, xa), iy3));
            let invb = f64x2_div(one_d, f64x2_add(f64x2_mul(i20, xb), iy3));
            let sxa = f64x2_mul(f64x2_add(f64x2_mul(i00, xa), iy1), inva);
            let sxb = f64x2_mul(f64x2_add(f64x2_mul(i00, xb), iy1), invb);
            let sya = f64x2_mul(f64x2_add(f64x2_mul(i10, xa), iy2), inva);
            let syb = f64x2_mul(f64x2_add(f64x2_mul(i10, xb), iy2), invb);
            let nan = v128_or(
                v128_or(f64x2_ne(sxa, sxa), f64x2_ne(sxb, sxb)),
                v128_or(f64x2_ne(sya, sya), f64x2_ne(syb, syb)),
            );
            if v128_any_true(nan) {
                warp_span_f64(p, src, row, oy, ox, out_w);
                ox += 4;
                continue;
            }
            let sxa = v128_bitselect(hix, v128_bitselect(lox, sxa, f64x2_lt(sxa, lox)), f64x2_gt(sxa, hix));
            let sxb = v128_bitselect(hix, v128_bitselect(lox, sxb, f64x2_lt(sxb, lox)), f64x2_gt(sxb, hix));
            let sya = v128_bitselect(hiy, v128_bitselect(loy, sya, f64x2_lt(sya, loy)), f64x2_gt(sya, hiy));
            let syb = v128_bitselect(hiy, v128_bitselect(loy, syb, f64x2_lt(syb, loy)), f64x2_gt(syb, hiy));
            let fxa = f64x2_trunc(sxa);
            let fxb = f64x2_trunc(sxb);
            let fya = f64x2_trunc(sya);
            let fyb = f64x2_trunc(syb);
            let x0 = i32x4_shuffle::<0, 1, 4, 5>(i32x4_trunc_sat_f64x2_zero(fxa), i32x4_trunc_sat_f64x2_zero(fxb));
            let y0 = i32x4_shuffle::<0, 1, 4, 5>(i32x4_trunc_sat_f64x2_zero(fya), i32x4_trunc_sat_f64x2_zero(fyb));
            let wxa = i32x4_trunc_sat_f64x2_zero(f64x2_add(f64x2_mul(f64x2_sub(sxa, fxa), q15f), halff));
            let wxb = i32x4_trunc_sat_f64x2_zero(f64x2_add(f64x2_mul(f64x2_sub(sxb, fxb), q15f), halff));
            let wya = i32x4_trunc_sat_f64x2_zero(f64x2_add(f64x2_mul(f64x2_sub(sya, fya), q15f), halff));
            let wyb = i32x4_trunc_sat_f64x2_zero(f64x2_add(f64x2_mul(f64x2_sub(syb, fyb), q15f), halff));
            let wx = i32x4_shuffle::<0, 1, 4, 5>(wxa, wxb);
            let wy = i32x4_shuffle::<0, 1, 4, 5>(wya, wyb);
            let left = out_w - ox;
            if left >= 4 {
                store4_full(&k, src, row, ox, x0, y0, wx, wy);
            } else {
                store4_tail(&k, src, row, ox, left, x0, y0, wx, wy);
            }
            ox += 4;
        }
    }
}

/// Constants shared by both kernels.
struct Consts {
    q15f: v128,
    halff: v128,
    maxy: v128,
    stride: v128,
    stride4: v128,
    origin: v128,
    round: v128,
    alpha: v128,
}

impl Consts {
    #[inline(always)]
    fn new(p: &Params) -> Consts {
        let stride = p.src_w as i32;
        Consts {
            q15f: f32x4_splat(Q15_SCALE),
            halff: f32x4_splat(0.5),
            maxy: i32x4_splat(p.max_y),
            stride: i32x4_splat(stride),
            stride4: i32x4_splat(stride * 4),
            origin: i32x4_splat(-(p.org_y * stride + p.org_x)),
            round: i16x8_splat(1 << (Q7_BITS - 1)),
            alpha: u32x4_splat(0xFF00_0000),
        }
    }
}

/// Blends four output pixels from their offsets and Q15 weights into a v128 of
/// 4 RGBA u32 pixels.
#[inline(always)]
unsafe fn blend4(k: &Consts, src: *const u8, off0: v128, off1: v128, wx: v128, wy: v128) -> v128 {
    let wx16 = i16x8_narrow_i32x4(wx, wx);
    let wy16 = i16x8_narrow_i32x4(wy, wy);
    let p01 = blend2(
        k,
        src,
        i32x4_extract_lane::<0>(off0),
        i32x4_extract_lane::<0>(off1),
        i32x4_extract_lane::<1>(off0),
        i32x4_extract_lane::<1>(off1),
        i16x8_shuffle::<0, 0, 0, 0, 1, 1, 1, 1>(wx16, wx16),
        i16x8_shuffle::<0, 0, 0, 0, 1, 1, 1, 1>(wy16, wy16),
    );
    let p23 = blend2(
        k,
        src,
        i32x4_extract_lane::<2>(off0),
        i32x4_extract_lane::<2>(off1),
        i32x4_extract_lane::<3>(off0),
        i32x4_extract_lane::<3>(off1),
        i16x8_shuffle::<2, 2, 2, 2, 3, 3, 3, 3>(wx16, wx16),
        i16x8_shuffle::<2, 2, 2, 2, 3, 3, 3, 3>(wy16, wy16),
    );
    v128_or(u8x16_narrow_i16x8(p01, p23), k.alpha)
}

/// Blends and stores four full in-bounds output pixels.
#[inline(always)]
unsafe fn store4_full(k: &Consts, src: *const u8, row: *mut u32, ox: usize, x0: v128, y0: v128, wx: v128, wy: v128) {
    let off0 = i32x4_shl(i32x4_add(i32x4_add(i32x4_mul(y0, k.stride), x0), k.origin), 2);
    let off1 = i32x4_add(off0, v128_and(i32x4_lt(y0, k.maxy), k.stride4));
    v128_store(row.add(ox) as *mut v128, blend4(k, src, off0, off1, wx, wy));
}

/// Blends and stores the final 1..3 pixels of a row. Lanes past the end of the
/// row read lane 0's source pixels so they stay inside the band crop.
#[inline(never)]
#[target_feature(enable = "simd128")]
unsafe fn store4_tail(k: &Consts, src: *const u8, row: *mut u32, ox: usize, left: usize, x0: v128, y0: v128, wx: v128, wy: v128) {
    let mut off0 = i32x4_shl(i32x4_add(i32x4_add(i32x4_mul(y0, k.stride), x0), k.origin), 2);
    let mut off1 = i32x4_add(off0, v128_and(i32x4_lt(y0, k.maxy), k.stride4));
    let valid = i32x4_lt(i32x4(0, 1, 2, 3), i32x4_splat(left as i32));
    off0 = v128_bitselect(off0, i32x4_shuffle::<0, 0, 0, 0>(off0, off0), valid);
    off1 = v128_bitselect(off1, i32x4_shuffle::<0, 0, 0, 0>(off1, off1), valid);
    let px = blend4(k, src, off0, off1, wx, wy);
    let mut tmp = [0u32; 4];
    v128_store(tmp.as_mut_ptr() as *mut v128, px);
    for i in 0..left {
        *row.add(ox + i) = tmp[i];
    }
}

/// Two pixels at once in i16x8: promotes bytes to Q7 (0..32640) and blends
/// horizontally and vertically with i16x8_q15mulr_sat (rounding Q15 multiply).
#[inline(always)]
unsafe fn blend2(
    k: &Consts,
    src: *const u8,
    o0a: i32,
    o1a: i32,
    o0b: i32,
    o1b: i32,
    wx: v128,
    wy: v128,
) -> v128 {
    let t = v128_load64_zero(src.offset(o0a as isize) as *const u64);
    let t = v128_load64_lane::<1>(t, src.offset(o0b as isize) as *const u64);
    let t = i32x4_shuffle::<0, 2, 1, 3>(t, t);
    let t0 = i16x8_shl(u16x8_extend_low_u8x16(t), Q7_BITS);
    let t1 = i16x8_shl(u16x8_extend_high_u8x16(t), Q7_BITS);
    let top = i16x8_add(t0, i16x8_q15mulr_sat(i16x8_sub(t1, t0), wx));

    let b = v128_load64_zero(src.offset(o1a as isize) as *const u64);
    let b = v128_load64_lane::<1>(b, src.offset(o1b as isize) as *const u64);
    let b = i32x4_shuffle::<0, 2, 1, 3>(b, b);
    let b0 = i16x8_shl(u16x8_extend_low_u8x16(b), Q7_BITS);
    let b1 = i16x8_shl(u16x8_extend_high_u8x16(b), Q7_BITS);
    let bot = i16x8_add(b0, i16x8_q15mulr_sat(i16x8_sub(b1, b0), wx));

    let res = i16x8_add(top, i16x8_q15mulr_sat(i16x8_sub(bot, top), wy));
    u16x8_shr(i16x8_add(res, k.round), Q7_BITS)
}

/// Scalar f64 path for the (up to) four pixels of one step whose position is
/// NaN for at least one of them, which only happens for degenerate quads. A
/// NaN position gives an opaque black pixel, like the JS.
unsafe fn warp_span_f64(p: &Params, src: *const u8, row: *mut u32, oy: u32, ox0: usize, out_w: usize) {
    let m = &p.m;
    let (minx, miny, maxx, maxy) = (p.min_x as f64, p.min_y as f64, p.max_x as f64, p.max_y as f64);
    let stride = p.src_w as isize;
    let oyf = oy as f64;
    let iy1 = m[1] * oyf + m[2];
    let iy2 = m[4] * oyf + m[5];
    let iy3 = m[7] * oyf + m[8];
    let end = if out_w - ox0 < 4 { out_w } else { ox0 + 4 };
    for ox in ox0..end {
        let oxf = ox as f64;
        let inv = 1.0 / (m[6] * oxf + iy3);
        let sx = clampf((m[0] * oxf + iy1) * inv, minx, maxx);
        let sy = clampf((m[3] * oxf + iy2) * inv, miny, maxy);
        if sx != sx || sy != sy {
            *row.add(ox) = 0xFF00_0000;
            continue;
        }
        let x0 = sx as i32;
        let y0 = sy as i32;
        let wx = ((sx - x0 as f64) * ONE as f64 + 0.5) as i32;
        let wy = ((sy - y0 as f64) * ONE as f64 + 0.5) as i32;
        let x1 = if x0 < p.max_x { x0 + 1 } else { x0 };
        let y1 = if y0 < p.max_y { y0 + 1 } else { y0 };
        let r0 = (y0 - p.org_y) as isize * stride - p.org_x as isize;
        let r1 = (y1 - p.org_y) as isize * stride - p.org_x as isize;
        let a = src.offset((r0 + x0 as isize) * 4);
        let b = src.offset((r0 + x1 as isize) * 4);
        let c = src.offset((r1 + x0 as isize) * 4);
        let d = src.offset((r1 + x1 as isize) * 4);
        let mut px = 0xFF00_0000u32;
        for ch in 0..3 {
            let top = *a.add(ch) as i32 * (ONE - wx) + *b.add(ch) as i32 * wx;
            let bot = *c.add(ch) as i32 * (ONE - wx) + *d.add(ch) as i32 * wx;
            let v = (top * (ONE - wy) + bot * wy + (1 << (2 * BITS - 1))) >> (2 * BITS);
            px |= (v as u32) << (8 * ch);
        }
        *row.add(ox) = px;
    }
}
