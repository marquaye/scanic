use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
use std::arch::wasm32::*;

// Pixel states during hysteresis.
const WEAK: u8 = 1; // low <= magnitude < high
const STRONG: u8 = 2; // magnitude >= high, not yet expanded
const EDGE: u8 = 3; // part of the final edge map

/// Classifies one row of interior pixels: STRONG, WEAK or 0.
fn classify_row(mags: &[f32], out: &mut [u8], low: f32, high: f32) {
    #[cfg(target_arch = "wasm32")]
    let start = unsafe { classify_row_simd(mags, out, low, high) };
    #[cfg(not(target_arch = "wasm32"))]
    let start = 0;

    for x in start..mags.len() {
        let mag = mags[x];
        out[x] = if mag >= high { STRONG } else if mag >= low { WEAK } else { 0 };
    }
}

/// `classify_row` for sixteen pixels per step. Returns the first x it did not
/// handle. The f32 comparisons are the scalar ones.
#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn classify_row_simd(mags: &[f32], out: &mut [u8], low: f32, high: f32) -> usize {
    let (low, high) = (f32x4_splat(low), f32x4_splat(high));
    let src = mags.as_ptr();
    let mut x = 0;
    while x + 16 <= mags.len() {
        let v0 = v128_load(src.add(x) as *const v128);
        let v1 = v128_load(src.add(x + 4) as *const v128);
        let v2 = v128_load(src.add(x + 8) as *const v128);
        let v3 = v128_load(src.add(x + 12) as *const v128);
        // Comparison lanes are all ones or all zeros, so narrowing them to
        // bytes keeps exactly that.
        let strong = i8x16_narrow_i16x8(
            i16x8_narrow_i32x4(f32x4_ge(v0, high), f32x4_ge(v1, high)),
            i16x8_narrow_i32x4(f32x4_ge(v2, high), f32x4_ge(v3, high)),
        );
        let weak = i8x16_narrow_i16x8(
            i16x8_narrow_i32x4(f32x4_ge(v0, low), f32x4_ge(v1, low)),
            i16x8_narrow_i32x4(f32x4_ge(v2, low), f32x4_ge(v3, low)),
        );
        let state = v128_bitselect(u8x16_splat(STRONG), v128_and(weak, u8x16_splat(WEAK)), strong);
        v128_store(out.as_mut_ptr().add(x) as *mut v128, state);
        x += 16;
    }
    x
}

/// The smallest u16 magnitude m with m >= t, or None when no u16 passes.
/// For an integer m, m >= t holds exactly when m >= ceil(t), so comparing u16
/// magnitudes with this answers every comparison the f32 path makes the same
/// way.
fn u16_threshold(t: f32) -> Option<u16> {
    if t.is_nan() || t > u16::MAX as f32 {
        None
    } else if t <= 0.0 {
        Some(0)
    } else {
        Some(t.ceil() as u16)
    }
}

/// `classify_row` for integer magnitudes, with thresholds from `u16_threshold`.
fn classify_row_u16(mags: &[u16], out: &mut [u8], low: Option<u16>, high: Option<u16>) {
    #[cfg(target_arch = "wasm32")]
    let start = unsafe { classify_row_u16_simd(mags, out, low, high) };
    #[cfg(not(target_arch = "wasm32"))]
    let start = 0;

    for x in start..mags.len() {
        let mag = mags[x];
        out[x] = if high.is_some_and(|h| mag >= h) {
            STRONG
        } else if low.is_some_and(|l| mag >= l) {
            WEAK
        } else {
            0
        };
    }
}

#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn classify_row_u16_simd(mags: &[u16], out: &mut [u8], low: Option<u16>, high: Option<u16>) -> usize {
    let src = mags.as_ptr();
    let dst = out.as_mut_ptr();
    let strong_state = u8x16_splat(STRONG);
    let weak_state = u8x16_splat(WEAK);
    let zero = i8x16_splat(0);
    let high_v = match high {
        Some(t) => Some(u16x8_splat(t)),
        None => None,
    };
    let low_v = match low {
        Some(t) => Some(u16x8_splat(t)),
        None => None,
    };
    let mut x = 0;
    while x + 16 <= mags.len() {
        let v0 = v128_load(src.add(x) as *const v128);
        let v1 = v128_load(src.add(x + 8) as *const v128);
        let strong = match high_v {
            Some(t) => i8x16_narrow_i16x8(u16x8_ge(v0, t), u16x8_ge(v1, t)),
            None => zero,
        };
        let weak = match low_v {
            Some(t) => i8x16_narrow_i16x8(u16x8_ge(v0, t), u16x8_ge(v1, t)),
            None => zero,
        };
        let state = v128_bitselect(strong_state, v128_and(weak, weak_state), strong);
        v128_store(dst.add(x) as *mut v128, state);
        x += 16;
    }
    x
}

/// The suppressed gradient magnitude of a frame. With the L1 norm it holds
/// integers (at most 2040), kept as u16; the L2 norm needs f32.
enum Suppressed {
    L1(Vec<u16>),
    L2(Vec<f32>),
}

/// Turns the EDGE state into 255 and everything else into 0, in place.
fn edge_states_to_binary(map: &mut [u8]) {
    #[cfg(target_arch = "wasm32")]
    let start = unsafe { edge_states_to_binary_simd(map) };
    #[cfg(not(target_arch = "wasm32"))]
    let start = 0;

    for v in &mut map[start..] {
        *v = if *v == EDGE { 255 } else { 0 };
    }
}

#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn edge_states_to_binary_simd(map: &mut [u8]) -> usize {
    let p = map.as_mut_ptr();
    let mut i = 0;
    while i + 16 <= map.len() {
        let v = v128_load(p.add(i) as *const v128);
        v128_store(p.add(i) as *mut v128, i8x16_eq(v, u8x16_splat(EDGE)));
        i += 16;
    }
    i
}

/// Double thresholding and hysteresis into caller-owned buffers: the result is
/// 255 for every pixel with magnitude >= high, plus every pixel with
/// magnitude >= low that is 8-connected to one through such pixels, and 0
/// elsewhere. Only interior pixels can be edges; the one-pixel border is
/// always 0.
fn hysteresis_thresholding_into(
    suppressed: &Suppressed,
    width: usize,
    height: usize,
    low_threshold: f32,
    high_threshold: f32,
    map: &mut Vec<u8>,
    stack: &mut Vec<u32>,
) {
    let size = width * height;
    map.resize(size, 0);
    if width < 3 || height < 3 {
        map.fill(0);
        return; // no interior pixels
    }

    // Zero the 1-pixel border; interior pixels are all overwritten below.
    map[..width].fill(0);
    map[size - width..].fill(0);
    let (low_u16, high_u16) = (u16_threshold(low_threshold), u16_threshold(high_threshold));
    for y in 1..height - 1 {
        let row = y * width;
        map[row] = 0;
        map[row + width - 1] = 0;
        let interior = row + 1..row + width - 1;
        match suppressed {
            Suppressed::L2(mags) => classify_row(
                &mags[interior.clone()],
                &mut map[interior],
                low_threshold,
                high_threshold,
            ),
            Suppressed::L1(mags) => classify_row_u16(&mags[interior.clone()], &mut map[interior], low_u16, high_u16),
        }
    }

    // Grow each strong pixel into the weak pixels connected to it. Every pixel
    // is marked EDGE before it is pushed, so each one is expanded once. Only
    // interior pixels are ever WEAK or STRONG, and the border stays 0, so the
    // eight neighbours of a pushed pixel are always inside the image.
    // The result is the same whatever order the strong pixels are expanded in,
    // so the scan may skip ahead sixteen pixels at a time.
    stack.clear();
    #[allow(unused_mut)] // only the wasm32 loop advances it
    let (mut start, end) = (width, size - width);
    #[cfg(target_arch = "wasm32")]
    while start + 16 <= end {
        let mut bits = unsafe { strong_bits(map, start) };
        while bits != 0 {
            let p = start + bits.trailing_zeros() as usize;
            bits &= bits - 1;
            // An earlier expansion may have taken it already.
            if map[p] == STRONG {
                expand_strong(map, width, p, stack);
            }
        }
        start += 16;
    }
    for p in start..end {
        if map[p] == STRONG {
            expand_strong(map, width, p, stack);
        }
    }

    edge_states_to_binary(map);
}

fn hysteresis_thresholding(
    suppressed: &Suppressed,
    width: usize,
    height: usize,
    low_threshold: f32,
    high_threshold: f32,
) -> Vec<u8> {
    let mut map = Vec::new();
    let mut stack = Vec::new();
    hysteresis_thresholding_into(suppressed, width, height, low_threshold, high_threshold, &mut map, &mut stack);
    map
}

/// Bit i is set when map[at + i] is STRONG.
#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn strong_bits(map: &[u8], at: usize) -> u32 {
    debug_assert!(at + 16 <= map.len());
    let v = v128_load(map.as_ptr().add(at) as *const v128);
    u8x16_bitmask(i8x16_eq(v, u8x16_splat(STRONG))) as u32
}

/// Marks the strong pixel `start` and every weak or strong pixel 8-connected
/// to it EDGE. Every pixel is marked before it is pushed, so each one is
/// expanded once. Only interior pixels are ever WEAK or STRONG, and the border
/// stays 0, so the eight neighbours of a pushed pixel are inside the map.
fn expand_strong(map: &mut [u8], width: usize, start: usize, stack: &mut Vec<u32>) {
    let w = width as isize;
    let neighbours = [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1];
    map[start] = EDGE;
    stack.push(start as u32);
    while let Some(p) = stack.pop() {
        for offset in neighbours {
            let n = (p as isize + offset) as usize;
            debug_assert!(n < map.len());
            // SAFETY: see above, `p` is an interior pixel.
            let state = unsafe { map.get_unchecked_mut(n) };
            if *state == WEAK || *state == STRONG {
                *state = EDGE;
                stack.push(n as u32);
            }
        }
    }
}

/// Blur, gradients and non-maximum suppression: the part of Canny that depends
/// only on the frame, not on the thresholds or the dilation.
fn suppressed_magnitude(
    grayscale: &[u8],
    width: usize,
    height: usize,
    kernel_size: usize,
    sigma: f32,
    l2_gradient: bool,
) -> Suppressed {
    let blurred = crate::blur(grayscale, width, height, kernel_size, sigma);
    if l2_gradient {
        let (dx, dy) = crate::gradient_calculation::calculate_gradients_split(&blurred, width, height);
        Suppressed::L2(crate::non_maximum_suppression::non_maximum_suppression(&dx, &dy, width, height, true))
    } else {
        Suppressed::L1(crate::non_maximum_suppression::suppressed_l1(&blurred, width, height))
    }
}

/// The thresholds hysteresis compares the suppressed magnitude with.
///
/// With L2 the stored magnitude is sqrt(gx^2 + gy^2), but the thresholds are
/// squared, so a pixel passes only when its magnitude reaches the square of
/// the threshold. That mismatch is kept on purpose: it is what the JS pipeline
/// has always done, and the step by step and WASM paths must give the same
/// edges. The public API never enables L2, so detection does not reach it.
fn final_thresholds(low_threshold: f32, high_threshold: f32, l2_gradient: bool) -> (f32, f32) {
    if l2_gradient {
        (low_threshold * low_threshold, high_threshold * high_threshold)
    } else {
        (low_threshold, high_threshold)
    }
}

/// Hysteresis and optional dilation on an already suppressed magnitude.
#[allow(clippy::too_many_arguments)]
fn edges_from_suppressed(
    suppressed: &Suppressed,
    width: usize,
    height: usize,
    low_threshold: f32,
    high_threshold: f32,
    l2_gradient: bool,
    apply_dilation: bool,
    dilation_kernel_size: usize,
) -> Vec<u8> {
    let (low, high) = final_thresholds(low_threshold, high_threshold, l2_gradient);
    let canny_edges = hysteresis_thresholding(suppressed, width, height, low, high);

    if apply_dilation {
        crate::dilation::dilate(&canny_edges, width, height, dilation_kernel_size)
    } else {
        canny_edges
    }
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn canny_edge_detector_full(
    grayscale: &[u8],
    width: usize,
    height: usize,
    low_threshold: f32,
    high_threshold: f32,
    kernel_size: usize,
    sigma: f32,
    l2_gradient: bool,
    apply_dilation: bool,
    dilation_kernel_size: usize,
) -> Vec<u8> {
    let suppressed = suppressed_magnitude(grayscale, width, height, kernel_size, sigma, l2_gradient);
    edges_from_suppressed(
        &suppressed,
        width,
        height,
        low_threshold,
        high_threshold,
        l2_gradient,
        apply_dilation,
        dilation_kernel_size,
    )
}

/// One frame prepared for several Canny passes.
///
/// The detection cascade runs up to four passes over the same frame that differ
/// only in thresholds and dilation. Blur, gradients and non-maximum suppression
/// are most of the cost of a pass and give the same result every time, so this
/// computes them once and keeps the suppressed magnitude in WASM memory, where
/// each `compute_edges` call reads it without a copy. Its edges are exactly
/// what `canny_edge_detector_full` returns for the same arguments.
///
/// Passes that share thresholds and differ only in dilation (the cascade's
/// default, connect-edges and no-dilation passes) also share the hysteresis
/// result: the frame keeps the last one and reuses it when the thresholds
/// match bit for bit.
///
/// The frame also keeps the grayscale it was built from, for the adaptive
/// threshold histogram, and the edges of the last `compute_edges` call, which
/// `contours` traces in place. That saves copying the grayscale and every
/// pass's edge map into WASM memory a second time.
///
/// The JS owner must call `free()` when done, or the buffer stays allocated
/// until the garbage collector finalizes the wrapper.
/// Which buffer holds the current pass's edges after `compute_edges`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ActiveEdges {
    None,
    /// `self.hysteresis` directly (no-dilation pass, avoids cloning 480 KB).
    Hysteresis,
    /// `self.last_edges` (dilated output).
    Dilated,
}

#[wasm_bindgen]
pub struct CannyFrame {
    grayscale: Vec<u8>,
    suppressed: Suppressed,
    last_edges: Vec<u8>,
    active_edges: ActiveEdges,
    width: usize,
    height: usize,
    l2_gradient: bool,
    /// Bits of the final (low, high) thresholds of `hysteresis`, if computed.
    hysteresis_key: Option<(u32, u32)>,
    hysteresis: Vec<u8>,
    // Reusable scratch buffers across cascade passes.
    hyst_stack: Vec<u32>,
    dilation_temp: Vec<u8>,
    contour_state: Vec<u8>,
    contour_turns: Vec<u32>,
    contour_kept: Vec<i32>,
}

#[wasm_bindgen]
impl CannyFrame {
    #[wasm_bindgen(constructor)]
    pub fn new(
        grayscale: Vec<u8>,
        width: usize,
        height: usize,
        kernel_size: usize,
        sigma: f32,
        l2_gradient: bool,
    ) -> CannyFrame {
        CannyFrame {
            suppressed: suppressed_magnitude(&grayscale, width, height, kernel_size, sigma, l2_gradient),
            grayscale,
            last_edges: Vec::new(),
            active_edges: ActiveEdges::None,
            width,
            height,
            l2_gradient,
            hysteresis_key: None,
            hysteresis: Vec::new(),
            hyst_stack: Vec::new(),
            dilation_temp: Vec::new(),
            contour_state: Vec::new(),
            contour_turns: Vec::with_capacity(1024),
            contour_kept: Vec::with_capacity(1024),
        }
    }

    /// Builds a frame straight from RGBA bytes, converting to grayscale inside
    /// WASM so the grayscale buffer never crosses into JS and back.
    pub fn from_rgba(
        rgba: &[u8],
        width: usize,
        height: usize,
        kernel_size: usize,
        sigma: f32,
        l2_gradient: bool,
    ) -> CannyFrame {
        let grayscale = crate::grayscale::rgba_to_grayscale(rgba);
        CannyFrame::new(grayscale, width, height, kernel_size, sigma, l2_gradient)
    }

    /// Computes hysteresis (cached per threshold pair) and optional dilation,
    /// keeping the result inside the frame for `contours` and `take_edges`.
    pub fn compute_edges(
        &mut self,
        low_threshold: f32,
        high_threshold: f32,
        apply_dilation: bool,
        dilation_kernel_size: usize,
    ) {
        let (low, high) = final_thresholds(low_threshold, high_threshold, self.l2_gradient);
        let key = Some((low.to_bits(), high.to_bits()));
        if self.hysteresis_key != key {
            hysteresis_thresholding_into(
                &self.suppressed,
                self.width,
                self.height,
                low,
                high,
                &mut self.hysteresis,
                &mut self.hyst_stack,
            );
            self.hysteresis_key = key;
        }

        if apply_dilation {
            crate::dilation::dilate_into(
                &self.hysteresis,
                self.width,
                self.height,
                dilation_kernel_size,
                &mut self.dilation_temp,
                &mut self.last_edges,
            );
            self.active_edges = ActiveEdges::Dilated;
        } else {
            self.active_edges = ActiveEdges::Hysteresis;
        }
    }

    /// `find_contours` on the edges of the last `compute_edges` call. Before the
    /// first `compute_edges` call, or after `take_edges`, there are no edges to
    /// trace, and the result is the encoding of no contours.
    pub fn contours(&mut self, min_points: usize, min_area: f64) -> Vec<i32> {
        let edges = match self.active_edges {
            ActiveEdges::None => return vec![0],
            ActiveEdges::Hysteresis => &self.hysteresis,
            ActiveEdges::Dilated => &self.last_edges,
        };
        if edges.len() != self.width * self.height {
            return vec![0];
        }
        crate::contours::find_contours_with_scratch(
            edges,
            self.width,
            self.height,
            min_points,
            min_area,
            &mut self.contour_state,
            &mut self.contour_turns,
            &mut self.contour_kept,
        )
    }

    /// Hands the edges of the last `compute_edges` call to the caller.
    pub fn take_edges(&mut self) -> Vec<u8> {
        let active = self.active_edges;
        self.active_edges = ActiveEdges::None;
        match active {
            ActiveEdges::None => Vec::new(),
            ActiveEdges::Hysteresis => self.hysteresis.clone(),
            ActiveEdges::Dilated => self.last_edges.clone(),
        }
    }

    /// `gradient_magnitude_histogram` of the frame's grayscale.
    pub fn gradient_histogram(&self) -> Vec<u32> {
        crate::gradient_calculation::gradient_magnitude_histogram(&self.grayscale, self.width, self.height)
    }
}
