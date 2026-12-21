// NHWC f32 kernels on wasm simd128. All pointers are raw and shapes are
// trusted: the callers in lib.rs only pass the fixed shapes of the network.
use core::arch::wasm32::*;

pub const ACT_NONE: u32 = 0;
pub const ACT_RELU6: u32 = 1;
pub const ACT_RELU: u32 = 2;
/// Only gemm() applies swish (in a separate pass, see swish_rows).
pub const ACT_SWISH: u32 = 3;

#[inline(always)]
unsafe fn ld(p: *const f32) -> v128 {
    v128_load(p as *const v128)
}
#[inline(always)]
unsafe fn st(p: *mut f32, v: v128) {
    v128_store(p as *mut v128, v)
}

/// a * b + c. With relaxed SIMD this may be a fused multiply add, so the
/// relaxed and plain simd128 builds can differ in the last bits.
#[inline(always)]
fn madd(a: v128, b: v128, c: v128) -> v128 {
    #[cfg(target_feature = "relaxed-simd")]
    {
        f32x4_relaxed_madd(a, b, c)
    }
    #[cfg(not(target_feature = "relaxed-simd"))]
    {
        f32x4_add(f32x4_mul(a, b), c)
    }
}

/// Swish coefficients: 0.5, the tanh clamp, then Eigen's 13/6 rational
/// approximation of tanh (numerator high to low, then denominator).
static SWISH_K: [f32; 14] = [
    0.5, -7.905_311, 7.905_311,
    -2.760_768_5e-16, 2.000_187_9e-13, -8.604_671_5e-11, 5.122_297e-8, 1.485_722_4e-5, 6.372_619_3e-4, 4.893_524_6e-3,
    1.198_258_4e-6, 1.185_347_1e-4, 2.268_434_6e-3, 4.893_525e-3,
];

/// The swish coefficients as vectors. Loaded from memory once per call site:
/// constants written inline would be rebuilt by V8 at every use (three
/// instructions each), which costs more than the arithmetic.
#[inline(always)]
unsafe fn swish_consts() -> [v128; 14] {
    let k = core::hint::black_box(SWISH_K.as_ptr());
    let mut c = [f32x4_splat(0.0); 14];
    for i in 0..14 {
        c[i] = v128_load32_splat(k.add(i) as *const u32);
    }
    c
}

/// x * sigmoid(x) = 0.5 x (1 + tanh(x / 2)), tanh by Eigen's 13/6 rational
/// approximation (a few ulp on its clamped range, exactly +-1 beyond it).
#[inline(always)]
fn swish4k(x: v128, k: &[v128; 14]) -> v128 {
    let h = f32x4_mul(x, k[0]);
    let u = vmin(vmax(h, k[1]), k[2]);
    let u2 = f32x4_mul(u, u);
    let mut p = k[3];
    p = madd(u2, p, k[4]);
    p = madd(u2, p, k[5]);
    p = madd(u2, p, k[6]);
    p = madd(u2, p, k[7]);
    p = madd(u2, p, k[8]);
    p = madd(u2, p, k[9]);
    p = f32x4_mul(p, u);
    let mut q = k[10];
    q = madd(u2, q, k[11]);
    q = madd(u2, q, k[12]);
    q = madd(u2, q, k[13]);
    let t = f32x4_div(p, q);
    madd(h, t, h)
}

/// max(a, b) and min(a, b) for inputs that are never NaN. Relaxed SIMD maps
/// them to single maxps / minps; the pseudo min / max of plain simd128 need a
/// compare and a select.
#[inline(always)]
fn vmax(a: v128, b: v128) -> v128 {
    #[cfg(target_feature = "relaxed-simd")]
    {
        f32x4_relaxed_max(a, b)
    }
    #[cfg(not(target_feature = "relaxed-simd"))]
    {
        f32x4_pmax(a, b)
    }
}
#[inline(always)]
fn vmin(a: v128, b: v128) -> v128 {
    #[cfg(target_feature = "relaxed-simd")]
    {
        f32x4_relaxed_min(a, b)
    }
    #[cfg(not(target_feature = "relaxed-simd"))]
    {
        f32x4_pmin(a, b)
    }
}

/// The splat 6.0 for relu6, built once per kernel call. A constant written
/// inline would be rebuilt by V8 at every use (three instructions).
#[inline(always)]
fn six() -> v128 {
    f32x4_splat(core::hint::black_box(6.0f32))
}

/// relu6, relu or nothing; `six` is six() hoisted by the caller.
#[inline(always)]
fn activate(v: v128, act: u32, six: v128) -> v128 {
    match act {
        ACT_RELU6 => vmin(vmax(v, f32x4_splat(0.0)), six),
        ACT_RELU => vmax(v, f32x4_splat(0.0)),
        _ => v,
    }
}

/// One MR x 8 output tile of the 1x1 conv: rows [r0, r0+MR), panel columns [j, j+8).
#[inline(always)]
unsafe fn pw_tile8<const MR: usize>(
    inp: *const f32, r0: usize, k: usize, lda: usize, wp: *const f32, b: *const f32, n: usize, j: usize,
    out: *mut f32, act: u32, res: *const f32, six: v128,
) {
    let b0 = ld(b.add(j));
    let b1 = ld(b.add(j + 4));
    let mut a0 = [b0; MR];
    let mut a1 = [b1; MR];
    let mut rows = [inp; MR];
    for r in 0..MR {
        rows[r] = inp.add((r0 + r) * lda);
    }
    let mut kk = 0;
    while kk < k {
        let w0 = ld(wp.add(kk * 8));
        let w1 = ld(wp.add(kk * 8 + 4));
        for r in 0..MR {
            let s = v128_load32_splat(rows[r].add(kk) as *const u32);
            a0[r] = madd(s, w0, a0[r]);
            a1[r] = madd(s, w1, a1[r]);
        }
        kk += 1;
    }
    for r in 0..MR {
        let o = (r0 + r) * n + j;
        let mut v0 = activate(a0[r], act, six);
        let mut v1 = activate(a1[r], act, six);
        if !res.is_null() {
            v0 = f32x4_add(v0, ld(res.add(o)));
            v1 = f32x4_add(v1, ld(res.add(o + 4)));
        }
        st(out.add(o), v0);
        st(out.add(o + 4), v1);
    }
}

#[inline(always)]
unsafe fn pw_tile4<const MR: usize>(
    inp: *const f32, r0: usize, k: usize, lda: usize, wp: *const f32, b: *const f32, n: usize, j: usize,
    out: *mut f32, act: u32, res: *const f32, six: v128,
) {
    let mut a0 = [ld(b.add(j)); MR];
    for kk in 0..k {
        let w0 = ld(wp.add(kk * 4));
        for r in 0..MR {
            let s = v128_load32_splat(inp.add((r0 + r) * lda + kk) as *const u32);
            a0[r] = madd(s, w0, a0[r]);
        }
    }
    for r in 0..MR {
        let o = (r0 + r) * n + j;
        let mut v0 = activate(a0[r], act, six);
        if !res.is_null() {
            v0 = f32x4_add(v0, ld(res.add(o)));
        }
        st(out.add(o), v0);
    }
}

const MR: usize = 4;

/// 1x1 conv as GEMM: out[m][n] = act(inp[m][k] . W[k][n] + b[n]) (+ res[m][n]).
/// W is packed in [n/8] panels of [k][8], with a final [k][4] panel when n % 8 == 4.
pub unsafe fn pointwise(
    inp: *const f32, m: usize, k: usize, w: *const f32, b: *const f32, n: usize,
    out: *mut f32, act: u32, res: *const f32,
) {
    gemm(inp, m, k, k, w, b, n, out, n, act, res)
}

/// GEMM with input row stride lda and output row stride ldc (n is the column count).
pub unsafe fn gemm(
    inp: *const f32, m: usize, k: usize, lda: usize, w: *const f32, b: *const f32, n: usize,
    out: *mut f32, ldc: usize, act: u32, res: *const f32,
) {
    if act == ACT_SWISH {
        // Swish needs more constants than there are registers; in the tile
        // epilogue V8 would rebuild them for every tile. A separate pass over
        // the (L1 resident) result loads them once.
        gemm_tiles(inp, m, k, lda, w, b, n, out, ldc, ACT_NONE, core::ptr::null());
        swish_rows(out, m, n, ldc, res);
        return;
    }
    gemm_tiles(inp, m, k, lda, w, b, n, out, ldc, act, res)
}

/// Applies swish in place to m rows of n values, ldc floats apart, then adds
/// the residual (same layout) if there is one.
#[inline(never)]
unsafe fn swish_rows(out: *mut f32, m: usize, n: usize, ldc: usize, res: *const f32) {
    let k = swish_consts();
    for r in 0..m {
        let row = out.add(r * ldc);
        let mut j = 0;
        while j < n {
            let mut v = swish4k(ld(row.add(j)), &k);
            if !res.is_null() {
                v = f32x4_add(v, ld(res.add(r * ldc + j)));
            }
            st(row.add(j), v);
            j += 4;
        }
    }
}

#[inline(always)]
unsafe fn gemm_tiles(
    inp: *const f32, m: usize, k: usize, lda: usize, w: *const f32, b: *const f32, n: usize,
    out: *mut f32, ldc: usize, act: u32, res: *const f32,
) {
    let six = six();
    let mut r = 0;
    while r + MR <= m {
        let mut j = 0;
        let mut wp = w;
        while j + 8 <= n {
            pw_tile8::<MR>(inp, r, k, lda, wp, b, ldc, j, out, act, res, six);
            wp = wp.add(k * 8);
            j += 8;
        }
        if j < n {
            pw_tile4::<MR>(inp, r, k, lda, wp, b, ldc, j, out, act, res, six);
        }
        r += MR;
    }
    while r < m {
        let mut j = 0;
        let mut wp = w;
        while j + 8 <= n {
            pw_tile8::<1>(inp, r, k, lda, wp, b, ldc, j, out, act, res, six);
            wp = wp.add(k * 8);
            j += 8;
        }
        if j < n {
            pw_tile4::<1>(inp, r, k, lda, wp, b, ldc, j, out, act, res, six);
        }
        r += 1;
    }
}

/// Depthwise 3x3. stride 1: pad 1 all round. stride 2: pad 0 top/left, 1 bottom/right
/// (the explicit Pad before the stride 2 depthwise convs in the graph).
pub unsafe fn depthwise(
    inp: *const f32, h: usize, w: usize, c: usize, stride: usize, wt: *const f32, b: *const f32,
    out: *mut f32, act: u32, zero: *const f32, lo: usize, hi: usize,
) {
    let wo = if stride == 1 { w } else { w / 2 };
    for oy in lo..hi {
        let rp = dw_rows(inp, h, w * c, stride, oy, zero);
        dw_row(rp, w, c, stride, wt, b, out.add(oy * wo * c), act);
    }
}

/// The three input rows output row oy reads, with a zero row for padding.
#[inline(always)]
pub unsafe fn dw_rows(inp: *const f32, h: usize, rs: usize, stride: usize, oy: usize, zero: *const f32) -> [*const f32; 3] {
    let pad = if stride == 1 { 1isize } else { 0 };
    let mut rp = [zero; 3];
    for ky in 0..3 {
        let iy = (oy * stride + ky) as isize - pad;
        if iy >= 0 && (iy as usize) < h {
            rp[ky] = inp.add(iy as usize * rs);
        }
    }
    rp
}

const DWU: usize = 4;

/// Runs the interior outputs [x0, x0 + n) of a depthwise row through
/// dw_passes when the shape has a specialized copy; false otherwise.
#[inline(always)]
unsafe fn dw_fast(
    rp: [*const f32; 3], c: usize, stride: usize, wt: *const f32, b: *const f32, orow: *mut f32, act: u32,
    x0: usize, n: usize,
) -> bool {
    macro_rules! go {
        ($($c:literal $s:literal $a:ident),*) => {
            match (c, stride, act) {
                $(($c, $s, $a) => dw_passes::<$c, $s, $a>(rp, wt, b, orow, x0, n),)*
                _ => return false,
            }
        };
    }
    // Only the shapes that occur at 28x28 and above: on the 14x14 and 7x7
    // layers the passes do not pay off.
    go!(16 1 ACT_RELU6, 48 1 ACT_RELU6, 96 1 ACT_RELU6, 24 1 ACT_NONE, 48 1 ACT_NONE, 48 2 ACT_RELU6, 96 2 ACT_RELU6);
    true
}

/// Interior outputs [x0, x0 + n) of one depthwise row, n a multiple of DWU.
/// Each kernel row is a separate pass that adds its three taps to partial
/// sums kept in the output row (in L1), so only three weights and a few
/// inputs are live at a time and nothing spills. The sums are formed in the
/// same order as in dw_row, so the results are identical. With C and S
/// known at compile time every offset is a load immediate; the base
/// pointers go through black_box so loop strength reduction cannot turn
/// them back into separate address computations.
#[inline(never)]
unsafe fn dw_passes<const C: usize, const S: usize, const A: u32>(
    rp: [*const f32; 3], wt: *const f32, b: *const f32, orow: *mut f32, x0: usize, n: usize,
) {
    let pad = if S == 1 { 1 } else { 0 };
    let six = six();
    let mut cb = 0;
    let cend = core::hint::black_box(C);
    while cb < cend {
        for ky in 0..3 {
            let wa = ld(wt.add(3 * ky * C + cb));
            let wb = ld(wt.add((3 * ky + 1) * C + cb));
            let wc = ld(wt.add((3 * ky + 2) * C + cb));
            let bb = ld(b.add(cb));
            let rr = rp[ky].add(cb);
            let mut x = x0;
            while x < x0 + n {
                let p = core::hint::black_box(rr.add((x * S - pad) * C));
                let o = core::hint::black_box(orow.add(x * C + cb));
                let mut a = [bb; DWU];
                if ky > 0 {
                    for j in 0..DWU {
                        a[j] = ld(o.add(j * C));
                    }
                }
                let mut v = [bb; 2 * DWU + 1];
                for i in 0..(DWU - 1) * S + 3 {
                    v[i] = ld(p.add(i * C));
                }
                for j in 0..DWU {
                    a[j] = madd(v[j * S], wa, a[j]);
                    a[j] = madd(v[j * S + 1], wb, a[j]);
                    a[j] = madd(v[j * S + 2], wc, a[j]);
                }
                for j in 0..DWU {
                    st(o.add(j * C), if ky == 2 { activate(a[j], A, six) } else { a[j] });
                }
                x += DWU;
            }
        }
        cb += 4;
    }
}

/// One output row of the depthwise conv from its three input rows.
pub unsafe fn dw_row(
    rp: [*const f32; 3], w: usize, c: usize, stride: usize, wt: *const f32, b: *const f32,
    orow: *mut f32, act: u32,
) {
    let pad = if stride == 1 { 1isize } else { 0 };
    let wo = if stride == 1 { w } else { w / 2 };
    let x_lo = if stride == 1 { 1 } else { 0 };
    let mut x_hi = wo;
    while x_hi > x_lo && ((x_hi - 1) * stride + 2) as isize - pad > (w - 1) as isize {
        x_hi -= 1;
    }
    // Most of the interior goes through a kernel specialized for the shape.
    let six = six();
    let n4 = (x_hi - x_lo) / DWU * DWU;
    let x_start = if n4 > 0 && dw_fast(rp, c, stride, wt, b, orow, act, x_lo, n4) { x_lo + n4 } else { x_lo };
    let mut cb = 0;
    while cb < c {
        let w0 = ld(wt.add(cb));
        let w1 = ld(wt.add(c + cb));
        let w2 = ld(wt.add(2 * c + cb));
        let w3 = ld(wt.add(3 * c + cb));
        let w4 = ld(wt.add(4 * c + cb));
        let w5 = ld(wt.add(5 * c + cb));
        let w6 = ld(wt.add(6 * c + cb));
        let w7 = ld(wt.add(7 * c + cb));
        let w8 = ld(wt.add(8 * c + cb));
        let bb = ld(b.add(cb));
        let r0 = rp[0].add(cb);
        let r1 = rp[1].add(cb);
        let r2 = rp[2].add(cb);
        // Interior columns, where all three taps are inside the row.
        let mut ox = x_start;
        if stride == 1 {
            // Four outputs per step: each loaded input feeds up to three of them
            while ox + 4 <= x_hi {
                let ix = (ox - 1) * c;
                let (mut a0, mut a1, mut a2, mut a3) = (bb, bb, bb, bb);
                let rows = [(r0, w0, w1, w2), (r1, w3, w4, w5), (r2, w6, w7, w8)];
                for &(rr, wa, wb, wc) in rows.iter() {
                    let p = rr.add(ix);
                    let v0 = ld(p);
                    let v1 = ld(p.add(c));
                    let v2 = ld(p.add(2 * c));
                    let v3 = ld(p.add(3 * c));
                    let v4 = ld(p.add(4 * c));
                    let v5 = ld(p.add(5 * c));
                    a0 = madd(v0, wa, a0);
                    a1 = madd(v1, wa, a1);
                    a2 = madd(v2, wa, a2);
                    a3 = madd(v3, wa, a3);
                    a0 = madd(v1, wb, a0);
                    a1 = madd(v2, wb, a1);
                    a2 = madd(v3, wb, a2);
                    a3 = madd(v4, wb, a3);
                    a0 = madd(v2, wc, a0);
                    a1 = madd(v3, wc, a1);
                    a2 = madd(v4, wc, a2);
                    a3 = madd(v5, wc, a3);
                }
                st(orow.add(ox * c + cb), activate(a0, act, six));
                st(orow.add((ox + 1) * c + cb), activate(a1, act, six));
                st(orow.add((ox + 2) * c + cb), activate(a2, act, six));
                st(orow.add((ox + 3) * c + cb), activate(a3, act, six));
                ox += 4;
            }
            while ox + 2 <= x_hi {
                let ix = (ox - 1) * c;
                let (p0, p1, p2) = (r0.add(ix), r1.add(ix), r2.add(ix));
                let (c2, c3) = (2 * c, 3 * c);
                let mut a = bb;
                let mut z = bb;
                let v = ld(p0); a = madd(v, w0, a);
                let v = ld(p0.add(c)); a = madd(v, w1, a); z = madd(v, w0, z);
                let v = ld(p0.add(c2)); a = madd(v, w2, a); z = madd(v, w1, z);
                let v = ld(p0.add(c3)); z = madd(v, w2, z);
                let v = ld(p1); a = madd(v, w3, a);
                let v = ld(p1.add(c)); a = madd(v, w4, a); z = madd(v, w3, z);
                let v = ld(p1.add(c2)); a = madd(v, w5, a); z = madd(v, w4, z);
                let v = ld(p1.add(c3)); z = madd(v, w5, z);
                let v = ld(p2); a = madd(v, w6, a);
                let v = ld(p2.add(c)); a = madd(v, w7, a); z = madd(v, w6, z);
                let v = ld(p2.add(c2)); a = madd(v, w8, a); z = madd(v, w7, z);
                let v = ld(p2.add(c3)); z = madd(v, w8, z);
                st(orow.add(ox * c + cb), activate(a, act, six));
                st(orow.add((ox + 1) * c + cb), activate(z, act, six));
                ox += 2;
            }
        }
        if stride == 2 {
            // Two outputs per step share the middle input column.
            while ox + 2 <= x_hi {
                let ix = ox * 2 * c;
                let (mut a, mut z) = (bb, bb);
                let rows = [(r0, w0, w1, w2), (r1, w3, w4, w5), (r2, w6, w7, w8)];
                for &(rr, wa, wb, wc) in rows.iter() {
                    let p = rr.add(ix);
                    let v0 = ld(p);
                    let v1 = ld(p.add(c));
                    let v2 = ld(p.add(2 * c));
                    let v3 = ld(p.add(3 * c));
                    let v4 = ld(p.add(4 * c));
                    a = madd(v0, wa, a);
                    a = madd(v1, wb, a);
                    a = madd(v2, wc, a);
                    z = madd(v2, wa, z);
                    z = madd(v3, wb, z);
                    z = madd(v4, wc, z);
                }
                st(orow.add(ox * c + cb), activate(a, act, six));
                st(orow.add((ox + 1) * c + cb), activate(z, act, six));
                ox += 2;
            }
        }
        while ox < x_hi {
            let ix = ((ox * stride) as isize - pad) as usize * c;
            let mut a = madd(ld(r0.add(ix)), w0, bb);
            a = madd(ld(r0.add(ix + c)), w1, a);
            a = madd(ld(r0.add(ix + 2 * c)), w2, a);
            a = madd(ld(r1.add(ix)), w3, a);
            a = madd(ld(r1.add(ix + c)), w4, a);
            a = madd(ld(r1.add(ix + 2 * c)), w5, a);
            a = madd(ld(r2.add(ix)), w6, a);
            a = madd(ld(r2.add(ix + c)), w7, a);
            a = madd(ld(r2.add(ix + 2 * c)), w8, a);
            st(orow.add(ox * c + cb), activate(a, act, six));
            ox += 1;
        }
        // Edge columns, whose taps reach into the padding.
        let ws = [w0, w1, w2, w3, w4, w5, w6, w7, w8];
        let edge = |ox: usize| {
            let mut a = bb;
            for ky in 0..3 {
                let rr = [r0, r1, r2][ky];
                for kx in 0..3 {
                    let ix = (ox * stride + kx) as isize - pad;
                    if ix >= 0 && (ix as usize) < w {
                        a = madd(ld(rr.add(ix as usize * c)), ws[ky * 3 + kx], a);
                    }
                }
            }
            st(orow.add(ox * c + cb), activate(a, act, six));
        };
        for ox in 0..x_lo {
            edge(ox);
        }
        for ox in x_hi.max(x_lo)..wo {
            edge(ox);
        }
        cb += 4;
    }
}

/// One output row of the first conv: 3x3 stride 2, 3 -> 16 channels, relu6.
/// `rp` holds the three zero-padded 225x3 input rows. Four output pixels by
/// eight channels per tile (8 accumulators, 2 weight vectors) halves weight
/// loads vs 2x16 while staying inside x64's 16 SIMD registers. Weights [27][16].
pub unsafe fn conv3x3_s2_c3_row(rp: [*const f32; 3], w: *const f32, b: *const f32, orow: *mut f32) {
    let b0 = ld(b);
    let b1 = ld(b.add(4));
    let b2 = ld(b.add(8));
    let b3 = ld(b.add(12));
    let six = six();
    let mut ox = 0;
    while ox < 112 {
        let base_in = ox * 6;
        // First 8 output channels, 4 output pixels at a time.
        let mut a0 = [b0; 4];
        let mut a1 = [b1; 4];
        for ky in 0..core::hint::black_box(3) {
            let p = rp[ky].add(base_in);
            for t in 0..core::hint::black_box(9) {
                let wr = w.add((ky * 9 + t) * 16);
                let (w0, w1) = (ld(wr), ld(wr.add(4)));
                for q in 0..4 {
                    let s = v128_load32_splat(p.add(t + q * 6) as *const u32);
                    a0[q] = madd(s, w0, a0[q]);
                    a1[q] = madd(s, w1, a1[q]);
                }
            }
        }
        let o = orow.add(ox * 16);
        for q in 0..4 {
            st(o.add(q * 16), activate(a0[q], ACT_RELU6, six));
            st(o.add(q * 16 + 4), activate(a1[q], ACT_RELU6, six));
        }
        // Second 8 output channels, same 4 output pixels.
        let mut a0 = [b2; 4];
        let mut a1 = [b3; 4];
        for ky in 0..core::hint::black_box(3) {
            let p = rp[ky].add(base_in);
            for t in 0..core::hint::black_box(9) {
                let wr = w.add((ky * 9 + t) * 16 + 8);
                let (w0, w1) = (ld(wr), ld(wr.add(4)));
                for q in 0..4 {
                    let s = v128_load32_splat(p.add(t + q * 6) as *const u32);
                    a0[q] = madd(s, w0, a0[q]);
                    a1[q] = madd(s, w1, a1[q]);
                }
            }
        }
        for q in 0..4 {
            st(o.add(q * 16 + 8), activate(a0[q], ACT_RELU6, six));
            st(o.add(q * 16 + 12), activate(a1[q], ACT_RELU6, six));
        }
        ox += 4;
    }
}

/// Column means: out[j] = mean_p inp[p * rs + j] for j in [0, n), n a
/// multiple of 4. Sixteen columns at a time so the four sums run in
/// parallel; each column still sums its pixels in order.
pub unsafe fn col_mean(inp: *const f32, pixels: usize, rs: usize, n: usize, out: *mut f32) {
    let inv = f32x4_splat(pixels as f32);
    let mut j = 0;
    while j < n & !15 {
        let mut a = [f32x4_splat(0.0); 4];
        for p in 0..pixels {
            let r = inp.add(p * rs + j);
            for q in 0..4 {
                a[q] = f32x4_add(a[q], ld(r.add(4 * q)));
            }
        }
        for q in 0..4 {
            st(out.add(j + 4 * q), f32x4_div(a[q], inv));
        }
        j += 16;
    }
    while j < n {
        let mut a = f32x4_splat(0.0);
        for p in 0..pixels {
            a = f32x4_add(a, ld(inp.add(p * rs + j)));
        }
        st(out.add(j), f32x4_div(a, inv));
        j += 4;
    }
}

/// Copies `n` floats (a multiple of 4) from src into `rows` rows of dst, `rs` floats apart.
pub unsafe fn fill_rows(src: *const f32, n: usize, dst: *mut f32, rs: usize, rows: usize) {
    for r in 0..rows {
        let mut i = 0;
        while i < n {
            st(dst.add(r * rs + i), ld(src.add(i)));
            i += 4;
        }
    }
}

/// Nearest 2x of [h][w][c] (c a multiple of 4) for output rows [lo, hi).
pub unsafe fn upsample_nearest2x(inp: *const f32, _h: usize, w: usize, c: usize, out: *mut f32, lo: usize, hi: usize) {
    for y in lo..hi {
        let s = inp.add((y / 2) * w * c);
        let d = out.add(y * w * 2 * c);
        for x in 0..w {
            let mut cb = 0;
            while cb < c {
                let v = ld(s.add(x * c + cb));
                st(d.add(2 * x * c + cb), v);
                st(d.add((2 * x + 1) * c + cb), v);
                cb += 4;
            }
        }
    }
}

/// Linear resize weights the way onnxruntime computes them for half_pixel.
#[inline(always)]
fn lin(o: usize, scale: f32, len: usize) -> (usize, usize, f32, f32) {
    let mut x = (o as f32 + 0.5) / scale - 0.5;
    if x < 0.0 {
        x = 0.0;
    }
    if x > (len - 1) as f32 {
        x = (len - 1) as f32;
    }
    let x1 = (x as usize).min(len - 1);
    let x2 = (x1 + 1).min(len - 1);
    let (mut d1, mut d2) = ((x - x1 as f32).abs(), (x - x2 as f32).abs());
    if x1 == x2 {
        d1 = 0.5;
        d2 = 0.5;
    }
    (x1, x2, d1, d2)
}

/// Bilinear 2x (half_pixel) of [h][w][c] into channels [off, off+c) of a [2h][2w][cs] buffer.
pub unsafe fn resize_bilinear2x_into(inp: *const f32, h: usize, w: usize, c: usize, out: *mut f32, cs: usize, off: usize, lo: usize, hi: usize) {
    // Column taps are the same for every row; w is at most 64 here.
    let mut cols = [(0usize, 0usize, 0.0f32, 0.0f32); 128];
    for ox in 0..w * 2 {
        cols[ox] = lin(ox, 2.0, w);
    }
    for oy in lo..hi {
        let (y1, y2, dy1, dy2) = lin(oy, 2.0, h);
        for ox in 0..w * 2 {
            let (x1, x2, dx1, dx2) = cols[ox];
            let w11 = f32x4_splat(dx2 * dy2);
            let w21 = f32x4_splat(dx1 * dy2);
            let w12 = f32x4_splat(dx2 * dy1);
            let w22 = f32x4_splat(dx1 * dy1);
            let p11 = inp.add((y1 * w + x1) * c);
            let p21 = inp.add((y1 * w + x2) * c);
            let p12 = inp.add((y2 * w + x1) * c);
            let p22 = inp.add((y2 * w + x2) * c);
            let d = out.add((oy * w * 2 + ox) * cs + off);
            let mut cb = 0;
            while cb < c {
                let v = madd(
                    w22,
                    ld(p22.add(cb)),
                    madd(
                        w12,
                        ld(p12.add(cb)),
                        madd(w21, ld(p21.add(cb)), f32x4_mul(w11, ld(p11.add(cb)))),
                    ),
                );
                st(d.add(cb), v);
                cb += 4;
            }
        }
    }
}

/// For 24 channels: ym[y][c] = mean_x f[y][x][c], xm[x][c] = mean_y f[y][x][c]
/// and g[c] = mean over all pixels, in one pass. The six channel groups are
/// summed side by side; every sum still runs in pixel order.
pub unsafe fn reduce_marginals24(f: *const f32, h: usize, w: usize, ym: *mut f32, xm: *mut f32, g: *mut f32) {
    const C: usize = 24;
    let zero = f32x4_splat(0.0);
    for i in 0..w * C / 4 {
        st(xm.add(4 * i), zero);
    }
    let mut ga = [zero; C / 4];
    for y in 0..h {
        let mut a = [zero; C / 4];
        for x in 0..w {
            let px = f.add((y * w + x) * C);
            let xp = xm.add(x * C);
            for j in 0..C / 4 {
                let v = ld(px.add(4 * j));
                a[j] = f32x4_add(a[j], v);
                ga[j] = f32x4_add(ga[j], v);
                st(xp.add(4 * j), f32x4_add(ld(xp.add(4 * j)), v));
            }
        }
        for j in 0..C / 4 {
            st(ym.add(y * C + 4 * j), f32x4_div(a[j], f32x4_splat(w as f32)));
        }
    }
    let hv = f32x4_splat(h as f32);
    for i in 0..w * C / 4 {
        st(xm.add(4 * i), f32x4_div(ld(xm.add(4 * i)), hv));
    }
    for j in 0..C / 4 {
        st(g.add(4 * j), f32x4_div(ga[j], f32x4_splat((h * w) as f32)));
    }
}

/// Linear 4x (half_pixel) along the length of [len][c].
pub unsafe fn resize_len4x(inp: *const f32, len: usize, c: usize, out: *mut f32) {
    for o in 0..len * 4 {
        let (x1, x2, d1, d2) = lin(o, 4.0, len);
        let (a, b) = (f32x4_splat(d2), f32x4_splat(d1));
        let mut cb = 0;
        while cb < c {
            let v = f32x4_add(f32x4_mul(a, ld(inp.add(x1 * c + cb))), f32x4_mul(b, ld(inp.add(x2 * c + cb))));
            st(out.add(o * c + cb), v);
            cb += 4;
        }
    }
}

