// Forward pass of DocCornerNet LEAN (MobileNetV2 style backbone, small FPN,
// SimCC head) on 224x224 NHWC f32 tensors with wasm simd128.
//
// The weights come from tools/convert.py, which folds batch norm into the convs
// and writes layers.rs (offsets and shapes) plus the weight blob that JS copies
// to the pointer init() returns. Every layer is split by output rows and run
// through par(): with one thread (or in the single thread builds) the closure
// runs inline, in the threaded build the rows are shared with worker threads
// on the same memory (see par.rs).
#![allow(clippy::missing_safety_doc, static_mut_refs)]
#![cfg_attr(target_feature = "atomics", feature(stdarch_wasm_atomic_wait))]

mod kernels;
mod layers;
mod par;

use kernels::*;
use layers::{LAYERS, WEIGHT_FLOATS};
use par::{par, THREADS};

/// Inverted residual blocks at this resolution or above run fused (see
/// Net::fused); smaller ones run layer by layer.
const FUSE_MIN: usize = 28;
/// Size of each scratch tensor: the stem output (112x112x16) is the largest
/// tensor kept whole, since the blocks at 28x28 and above stream their
/// expanded rows instead of storing them.
const BIG: usize = 112 * 112 * 16;
/// Number of per thread scratch slots; set_threads() clamps to it.
const MAXT: usize = if cfg!(target_feature = "atomics") { 8 } else { 1 };
/// Floats in one row of the widest expanded tensor (112x48 = 5376), rounded up.
const ROW: usize = 8192;
/// Per thread ring of three expanded rows used by the fused blocks.
const RING: usize = 3 * ROW;

struct State {
    weights: Vec<f32>,
    input: Vec<f32>,
    rgba: Vec<u8>,
    /// Per channel normalization table: (v / 255 - mean) / std for v in 0..256.
    lut: Vec<f32>,
    from_rgba: bool,
    bufs: [Vec<f32>; 4],
    /// Backbone taps feeding the FPN: stride 4, 8 and 16 expanded tensors.
    t3: Vec<f32>,
    t6: Vec<f32>,
    t13: Vec<f32>,
    zero: Vec<f32>,
    ring: Vec<f32>,
    dwrow: Vec<f32>,
    out: [f32; 9],
}

static mut S: Option<State> = None;

/// Number of f32 values the weight blob must hold.
#[no_mangle]
pub extern "C" fn weights_len() -> u32 {
    WEIGHT_FLOATS as u32
}

/// Allocates all buffers and returns where the caller must copy the weights.
#[no_mangle]
pub extern "C" fn init() -> *mut f32 {
    unsafe {
        S = Some(State {
            weights: vec![0.0; WEIGHT_FLOATS],
            input: vec![0.0; 224 * 224 * 3],
            rgba: vec![0; 224 * 224 * 4],
            // Computed in f64 like the JS preprocessing, so both paths agree.
            lut: (0..768)
                .map(|i| {
                    let (c, v) = (i / 256, (i % 256) as f64);
                    let (m, sd) = [(0.485, 0.229), (0.456, 0.224), (0.406, 0.225)][c];
                    ((v / 255.0 - m) / sd) as f32
                })
                .collect(),
            from_rgba: false,
            bufs: [vec![0.0; BIG], vec![0.0; BIG], vec![0.0; BIG], vec![0.0; BIG]],
            t3: vec![0.0; 56 * 56 * 48],
            t6: vec![0.0; 28 * 28 * 96],
            t13: vec![0.0; 14 * 14 * 192],
            zero: vec![0.0; ROW],
            ring: vec![0.0; RING * MAXT],
            dwrow: vec![0.0; ROW * MAXT],
            out: [0.0; 9],
        });
        S.as_mut().unwrap().weights.as_mut_ptr()
    }
}

/// 224x224x3 f32 NHWC input, already normalized. Use run() after writing.
#[no_mangle]
pub extern "C" fn input_ptr() -> *mut f32 {
    unsafe { S.as_mut().unwrap().input.as_mut_ptr() }
}

/// 224x224 RGBA bytes, as getImageData returns them. Use run_rgba() after writing.
#[no_mangle]
pub extern "C" fn rgba_ptr() -> *mut u8 {
    unsafe { S.as_mut().unwrap().rgba.as_mut_ptr() }
}

/// Runs the network on the RGBA buffer, normalizing it on the way in.
#[no_mangle]
pub extern "C" fn run_rgba() {
    unsafe {
        S.as_mut().unwrap().from_rgba = true;
        run();
        S.as_mut().unwrap().from_rgba = false;
    }
}

/// Nine floats: corners x0, y0 .. x3, y3 in 0..1 (top left, top right,
/// bottom right, bottom left), then the document score logit.
#[no_mangle]
pub extern "C" fn output_ptr() -> *const f32 {
    unsafe { S.as_ref().unwrap().out.as_ptr() }
}

/// Rows per chunk: about `per` chunks per thread, at least `min`, a multiple
/// of `mult`. When `per` chunks per thread would be smaller than `min`, fewer
/// chunks per thread are tried first, so the chunk count stays a multiple of
/// the thread count where possible instead of leaving one thread a second
/// round on its own.
#[inline(always)]
fn grain(n: usize, per: usize, min: usize, mult: usize) -> usize {
    let t = unsafe { THREADS };
    let mut j = per;
    loop {
        let g = (n + t * j - 1) / (t * j);
        let g = (g + mult - 1) / mult * mult;
        if g >= min {
            return g;
        }
        if j == 1 {
            return (min + mult - 1) / mult * mult;
        }
        j -= 1;
    }
}

/// Pointers shared by every layer; Copy so the parallel closures can capture it.
#[derive(Clone, Copy)]
struct Net {
    w: *const f32,
    zero: *const f32,
    ring: *mut f32,
    dwrow: *mut f32,
}

impl Net {
    /// Weight and bias pointers of layer i.
    #[inline(always)]
    fn lw(&self, i: usize) -> (*const f32, *const f32) {
        let l = LAYERS[i];
        unsafe { (self.w.add(l.0), self.w.add(l.1)) }
    }

    /// 1x1 conv over m pixels, split by rows.
    unsafe fn pw(&self, i: usize, inp: *const f32, m: usize, out: *mut f32, act: u32, res: *const f32) {
        let l = LAYERS[i];
        let (w, b) = self.lw(i);
        let (k, n) = (l.2, l.3);
        par(m, grain(m, 3, 8, 4), &move |lo: usize, hi: usize, _t: usize| {
            let r = if res.is_null() { res } else { res.add(lo * n) };
            gemm(inp.add(lo * k), hi - lo, k, k, w, b, n, out.add(lo * n), n, act, r);
        });
    }

    /// Depthwise 3x3 over an h x wd tensor, split by output rows.
    unsafe fn dw(&self, i: usize, inp: *const f32, h: usize, wd: usize, stride: usize, out: *mut f32, act: u32) {
        let l = LAYERS[i];
        let (w, b) = self.lw(i);
        let zero = self.zero;
        let ho = if stride == 1 { h } else { h / 2 };
        par(ho, grain(ho, 2, 1, 1), &move |lo: usize, hi: usize, _t: usize| {
            depthwise(inp, h, wd, l.3, stride, w, b, out, act, zero, lo, hi);
        });
    }

    /// Row streamed inverted residual block: optional 1x1 expand with relu6,
    /// depthwise 3x3, 1x1 projection, optional residual. Split into bands of
    /// output rows. Each band expands the input rows it needs into its own
    /// ring of three rows (or into `tap` when the expanded tensor is needed
    /// later by the FPN), so neighbouring bands recompute one or two rows.
    unsafe fn fused(
        &self, expand: Option<usize>, dwl: usize, pwl: usize, inp: *const f32, h: usize, w: usize,
        stride: usize, act_dw: u32, act_pw: u32, res: *const f32, out: *mut f32, tap: *mut f32,
    ) {
        self.fused_ld(expand, dwl, pwl, inp, h, w, stride, act_dw, act_pw, res, out, LAYERS[pwl].3, tap)
    }

    /// fused() writing output pixels `ldo` floats apart (and reading the
    /// residual the same way), e.g. into the first channels of a concat.
    unsafe fn fused_ld(
        &self, expand: Option<usize>, dwl: usize, pwl: usize, inp: *const f32, h: usize, w: usize,
        stride: usize, act_dw: u32, act_pw: u32, res: *const f32, out: *mut f32, ldo: usize, tap: *mut f32,
    ) {
        let cexp = LAYERS[dwl].3;
        let cout = LAYERS[pwl].3;
        let rs = w * cexp;
        let ho = if stride == 1 { h } else { h / 2 };
        let wo = if stride == 1 { w } else { w / 2 };
        let (dw_w, dw_b) = self.lw(dwl);
        let (pw_w, pw_b) = self.lw(pwl);
        let ew = expand.map(|el| (self.lw(el), LAYERS[el].2));
        let me = *self;
        let min = if expand.is_some() { if stride == 1 { 6 } else { 3 } } else { 1 };
        par(ho, grain(ho, 2, min, 1), &move |lo: usize, hi: usize, t: usize| {
            let ring = me.ring.add(t * RING);
            let dwrow = me.dwrow.add(t * ROW);
            let mut done: isize = -1;
            let pad = if stride == 1 { 1isize } else { 0 };
            for oy in lo..hi {
                let mut rp = [me.zero; 3];
                for ky in 0..3 {
                    let iy = (oy * stride + ky) as isize - pad;
                    if iy < 0 || iy >= h as isize {
                        continue;
                    }
                    let iy = iy as usize;
                    rp[ky] = match ew {
                        None => inp.add(iy * rs),
                        Some(((ewp, ebp), cin)) => {
                            // A band writes only the tap rows it owns; the boundary row it
                            // shares with the next band goes to its own ring, so two
                            // threads never write the same tap row.
                            let own = iy >= lo * stride && iy < hi * stride;
                            let dst = if tap.is_null() || !own { ring.add((iy % 3) * rs) } else { tap.add(iy * rs) };
                            if iy as isize > done {
                                gemm(inp.add(iy * w * cin), w, cin, cin, ewp, ebp, cexp, dst, cexp, ACT_RELU6, core::ptr::null());
                                done = iy as isize;
                            }
                            dst
                        }
                    };
                }
                dw_row(rp, w, cexp, stride, dw_w, dw_b, dwrow, act_dw);
                let r = if res.is_null() { res } else { res.add(oy * wo * ldo) };
                gemm(dwrow, wo, cexp, cexp, pw_w, pw_b, cout, out.add(oy * wo * ldo), ldo, act_pw, r);
            }
        });
    }
}

/// Runs the network on the f32 input buffer and writes the nine outputs.
#[no_mangle]
pub extern "C" fn run() {
    unsafe {
        let s = S.as_mut().unwrap();
        let [b0, b1, b2, b3] = &mut s.bufs;
        let (mut x, e, d, mut y) = (b0.as_mut_ptr(), b1.as_mut_ptr(), b2.as_mut_ptr(), b3.as_mut_ptr());
        let t3 = s.t3.as_mut_ptr();
        let t6 = s.t6.as_mut_ptr();
        let t13 = s.t13.as_mut_ptr();
        let c = Net { w: s.weights.as_ptr(), zero: s.zero.as_ptr(), ring: s.ring.as_mut_ptr(), dwrow: s.dwrow.as_mut_ptr() };

        // Stem: normalize/pad each band's input rows into its per-thread L1 ring
        // and run the 3x3 stride 2 conv in one parallel job (no 607 KB padded buffer).
        {
            let (w, b) = c.lw(0);
            let src = s.input.as_ptr();
            let (rgba, lut, from_rgba) = (s.rgba.as_ptr(), s.lut.as_ptr(), s.from_rgba);
            let xo = x;
            let me = c;
            par(112, grain(112, 3, 2, 1), &move |lo: usize, hi: usize, t: usize| {
                const RS: usize = 225 * 3;
                let ring = me.ring.add(t * RING);
                let mut done: isize = -1;
                for oy in lo..hi {
                    let mut rp = [me.zero; 3];
                    for ky in 0..3 {
                        let iy = oy * 2 + ky;
                        if iy >= 224 {
                            continue;
                        }
                        let dst = ring.add((iy % 3) * RS);
                        if iy as isize > done {
                            if from_rgba {
                                let sr = rgba.add(iy * 896);
                                for xx in 0..224 {
                                    let (p, q) = (sr.add(xx * 4), dst.add(xx * 3));
                                    *q = *lut.add(*p as usize);
                                    *q.add(1) = *lut.add(256 + *p.add(1) as usize);
                                    *q.add(2) = *lut.add(512 + *p.add(2) as usize);
                                }
                            } else {
                                core::ptr::copy_nonoverlapping(src.add(iy * 672), dst, 672);
                            }
                            *dst.add(672) = 0.0;
                            *dst.add(673) = 0.0;
                            *dst.add(674) = 0.0;
                            done = iy as isize;
                        }
                        rp[ky] = dst;
                    }
                    conv3x3_s2_c3_row(rp, w, b, xo.add(oy * 112 * 16));
                }
            });
        }
        c.fused(None, 1, 2, x, 112, 112, 1, ACT_RELU6, ACT_NONE, core::ptr::null(), y, core::ptr::null_mut());
        core::mem::swap(&mut x, &mut y);

        // Inverted residual blocks: (expand layer, input size, stride, residual, FPN tap).
        let blocks: [(usize, usize, usize, bool, *mut f32); 16] = [
            (3, 112, 2, false, core::ptr::null_mut()),
            (6, 56, 1, true, core::ptr::null_mut()),
            (9, 56, 2, false, t3),
            (12, 28, 1, true, core::ptr::null_mut()),
            (15, 28, 1, true, core::ptr::null_mut()),
            (18, 28, 2, false, t6),
            (21, 14, 1, true, core::ptr::null_mut()),
            (24, 14, 1, true, core::ptr::null_mut()),
            (27, 14, 1, true, core::ptr::null_mut()),
            (30, 14, 1, false, core::ptr::null_mut()),
            (33, 14, 1, true, core::ptr::null_mut()),
            (36, 14, 1, true, core::ptr::null_mut()),
            (39, 14, 2, false, t13),
            (42, 7, 1, true, core::ptr::null_mut()),
            (45, 7, 1, true, core::ptr::null_mut()),
            (48, 7, 1, false, core::ptr::null_mut()),
        ];
        for &(li, hw, stride, residual, tap) in blocks.iter() {
            if hw >= FUSE_MIN {
                let res = if residual { x as *const f32 } else { core::ptr::null() };
                c.fused(Some(li), li + 1, li + 2, x, hw, hw, stride, ACT_RELU6, ACT_NONE, res, y, tap);
                core::mem::swap(&mut x, &mut y);
                continue;
            }
            let ebuf = if tap.is_null() { e } else { tap };
            c.pw(li, x, hw * hw, ebuf, ACT_RELU6, core::ptr::null());
            c.dw(li + 1, ebuf, hw, hw, stride, d, ACT_RELU6);
            let ho = hw / stride;
            c.pw(li + 2, d, ho * ho, y, ACT_NONE, if residual { x } else { core::ptr::null() });
            core::mem::swap(&mut x, &mut y);
        }

        // Score branch: 1x1 to 1280 with relu6 (split by output channel panels), GAP, fc.
        {
            let (w, b) = c.lw(51);
            let xi = x as *const f32;
            // 1280 columns are 160 panels of 8; a band of panels is a column range of W.
            let g = y;
            par(160, grain(160, 2, 8, 1), &move |lo: usize, hi: usize, _t: usize| {
                gemm(xi, 49, 112, 112, w.add(lo * 8 * 112), b.add(lo * 8), (hi - lo) * 8, e.add(lo * 8), 1280, ACT_RELU6, core::ptr::null());
                // Global average pool of the same columns while they are in cache.
                col_mean(e.add(lo * 8), 49, 1280, (hi - lo) * 8, g.add(lo * 8));
            });
            let (w, b) = c.lw(52);
            let mut acc = *b;
            for i in 0..1280 {
                acc += *g.add(i) * *w.add(i);
            }
            s.out[8] = acc;
        }

        // FPN: stride 16 tap up to stride 8, then up to stride 4.
        let p4 = x;
        c.pw(53, t13, 196, p4, ACT_NONE, core::ptr::null());
        let up = y;
        par(28, grain(28, 1, 4, 1), &move |lo: usize, hi: usize, _t: usize| upsample_nearest2x(p4, 14, 14, 24, up, lo, hi));
        let p3add = d;
        c.pw(54, t6, 784, p3add, ACT_NONE, up);
        let p3 = x;
        c.fused(None, 55, 56, p3add, 28, 28, 1, ACT_NONE, ACT_SWISH, core::ptr::null(), p3, core::ptr::null_mut());
        let up3 = y;
        let cat = e;
        let p3c = p3 as *const f32;
        par(56, grain(56, 2, 4, 1), &move |lo: usize, hi: usize, _t: usize| {
            upsample_nearest2x(p3c, 28, 28, 24, up3, lo, hi);
            resize_bilinear2x_into(p3c, 28, 28, 24, cat, 48, 24, lo, hi);
        });
        let p2add = d;
        c.pw(57, t3, 3136, p2add, ACT_NONE, up3);
        // p2 goes straight into the first 24 channels of the concat.
        c.fused_ld(None, 58, 59, p2add, 56, 56, 1, ACT_NONE, ACT_SWISH, core::ptr::null(), cat, 48, core::ptr::null_mut());
        c.fused(None, 60, 61, cat, 56, 56, 1, ACT_NONE, ACT_SWISH, core::ptr::null(), x, core::ptr::null_mut());
        let f = y;
        c.fused(None, 62, 63, x, 56, 56, 1, ACT_NONE, ACT_SWISH, core::ptr::null(), f, core::ptr::null_mut());

        // SimCC head: row and column marginals of the 56x56x24 features, plus a global vector.
        let ym = d;
        let xm = d.add(2048);
        let g24 = d.add(4096);
        reduce_marginals24(f, 56, 56, ym, xm, g24);
        let gvec = d.add(4224);
        {
            let (w, b) = c.lw(68);
            for o in 0..32 {
                let mut acc = *b.add(o);
                for i in 0..24 {
                    acc += *g24.add(i) * *w.add(i * 32 + o);
                }
                *gvec.add(o) = if acc > 0.0 { acc } else { 0.0 };
            }
        }
        let bins = c.lw(70).0;
        // Both axes run the same head; each gets its own scratch carved from d.
        let gv = gvec as *const f32;
        let outp = s.out.as_mut_ptr();
        let ax = |axis: usize| {
            let base = d.add(8192 + axis * 65536);
            // r [228][24], h1 [226][64], cat2 [224][64], logits [224][4]
            (base, base.add(8192), base.add(24576), base.add(40960))
        };
        for axis in 0..2 {
            let (r, h1, cat2, _) = ax(axis);
            let src = if axis == 0 { xm } else { ym };
            for i in 0..2 * 24 {
                *r.add(i) = 0.0;
                *r.add(226 * 24 + i) = 0.0;
            }
            resize_len4x(src, 56, 24, r.add(2 * 24));
            for i in 0..64 {
                *h1.add(i) = 0.0;
                *h1.add(225 * 64 + i) = 0.0;
            }
            fill_rows(gv, 32, cat2.add(32), 64, 224);
        }
        // Items 0..2*bands: axis = item / bands, band = item % bands (bands never cross axes).
        let g = grain(224, 2, 16, 4);
        let bands = (224 + g - 1) / g;
        par(2 * bands, 1, &move |lo: usize, hi: usize, _t: usize| {
            for it in lo..hi {
                let (axis, r0) = (it / bands, (it % bands) * g);
                let r1 = if r0 + g < 224 { r0 + g } else { 224 };
                let (r, h1, _, _) = ax(axis);
                let (w, b) = c.lw(if axis == 0 { 66 } else { 64 });
                gemm(r.add(r0 * 24), r1 - r0, 5 * 24, 24, w, b, 64, h1.add(64 + r0 * 64), 64, ACT_RELU, core::ptr::null());
            }
        });
        par(2 * bands, 1, &move |lo: usize, hi: usize, _t: usize| {
            for it in lo..hi {
                let (axis, r0) = (it / bands, (it % bands) * g);
                let r1 = if r0 + g < 224 { r0 + g } else { 224 };
                let (_, h1, cat2, logits) = ax(axis);
                let (w, b) = c.lw(if axis == 0 { 67 } else { 65 });
                gemm(h1.add(r0 * 64), r1 - r0, 3 * 64, 64, w, b, 32, cat2.add(r0 * 64), 64, ACT_RELU, core::ptr::null());
                // These rows of cat2 are complete now: per corner logits over the bins.
                let (w, b) = c.lw(if axis == 0 { 71 } else { 69 });
                pointwise(cat2.add(r0 * 64), r1 - r0, 64, w, b, 4, logits.add(r0 * 4), ACT_NONE, core::ptr::null());
            }
        });
        // Softmax expectation of the bin centers, one item per axis and corner.
        par(8, 1, &move |lo: usize, hi: usize, _t: usize| {
            for it in lo..hi {
                let (axis, k) = (it / 4, it % 4);
                let logits = ax(axis).3;
                {
                    let mut mx = f32::NEG_INFINITY;
                    for l in 0..224 {
                        mx = mx.max(*logits.add(l * 4 + k));
                    }
                    let mut sum = 0.0f32;
                    let mut dot = 0.0f32;
                    for l in 0..224 {
                        let e = (*logits.add(l * 4 + k) - mx).exp();
                        sum += e;
                        dot += e * *bins.add(l);
                    }
                    *outp.add(k * 2 + axis) = (dot / sum).clamp(0.0, 1.0);
                }
            }
        });
    }
}
