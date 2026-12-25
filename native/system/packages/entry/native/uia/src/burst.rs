//! Tile-diff dedup, 64-bit dHash, cross-segment seam alignment, and the zero-offset composite layout.
//!
//! Every function here is deterministic pixel arithmetic over plain BGRA buffers so the fusion rules are unit tested
//! without a graphics stack.

use crate::capture::CaptureRegion;
use crate::som::{
    DARK_BGRA, SomBadge, SomTheme, TIMESTAMP_BAR_HEIGHT, draw_sparse_som, draw_timestamp_bar,
};

/// Tile edge used by [`BurstConfig::default`].
pub const DEFAULT_TILE_SIZE: u32 = 32;
/// Per-tile luminance MAD at or above which a tile counts as dirty.
pub const DEFAULT_MAD_THRESHOLD: u8 = 6;
/// Dirty percentage below which a frame is treated as sensor or compositor noise.
pub const DEFAULT_MIN_DIRTY_RATIO: f32 = 0.2;
/// Keyframes closer than this are coalesced into the latest settled frame.
pub const DEFAULT_MIN_KEYFRAME_GAP_MS: u64 = 60;
/// Retained keyframe cap; F0, high-entropy transients, and Fn survive the cap.
pub const DEFAULT_MAX_KEYFRAMES: usize = 8;
/// dHash Hamming distance at or below which F0 continues the previous segment.
pub const DEFAULT_MAX_ALIGNED_HAMMING: u32 = 10;
/// Dark gap and divider width between composite parts.
pub const DIVIDER: u32 = 2;

/// One BGRA frame stamped with milliseconds since the start of the observation.
#[derive(Clone, Debug)]
pub struct BurstFrame {
    pub timestamp_ms: u64,
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

/// Recombinant integer luminance (Rec. 601) of one BGRA pixel.
#[inline]
pub fn luminance(bgra: &[u8]) -> u8 {
    let blue = u32::from(bgra[0]);
    let green = u32::from(bgra[1]);
    let red = u32::from(bgra[2]);
    ((77 * red + 150 * green + 29 * blue) >> 8) as u8
}

fn average_luminance(bgra: &[u8], width: u32, x0: u32, y0: u32, x1: u32, y1: u32) -> u32 {
    let mut sum = 0u64;
    let mut count = 0u64;
    for y in y0..y1 {
        for x in x0..x1 {
            let offset = ((y * width + x) * 4) as usize;
            if let Some(pixel) = bgra.get(offset..offset + 4) {
                sum += u64::from(luminance(pixel));
                count += 1;
            }
        }
    }
    if count == 0 {
        0
    } else {
        (sum / count) as u32
    }
}

/// 9x8 downsampled horizontal-gradient difference hash; an empty frame hashes to zero.
pub fn compute_dhash64(bgra: &[u8], width: u32, height: u32) -> u64 {
    const CELLS_X: u32 = 9;
    const CELLS_Y: u32 = 8;
    if width == 0 || height == 0 {
        return 0;
    }
    let mut cells = [[0u32; CELLS_X as usize]; CELLS_Y as usize];
    for (cy, row) in cells.iter_mut().enumerate() {
        let y0 = (cy as u64 * height as u64 / CELLS_Y as u64) as u32;
        let y1 = ((cy as u64 + 1) * height as u64 / CELLS_Y as u64) as u32;
        for (cx, cell) in row.iter_mut().enumerate() {
            let x0 = (cx as u64 * width as u64 / CELLS_X as u64) as u32;
            let x1 = ((cx as u64 + 1) * width as u64 / CELLS_X as u64) as u32;
            *cell = average_luminance(bgra, width, x0, y0, x1.max(x0 + 1), y1.max(y0 + 1));
        }
    }
    let mut hash = 0u64;
    for row in cells {
        for cx in 0..CELLS_X as usize - 1 {
            hash <<= 1;
            if row[cx] > row[cx + 1] {
                hash |= 1;
            }
        }
    }
    hash
}

/// Number of differing bits between two hashes.
pub fn hamming_distance(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

/// Lowercase 16-character hex form of a hash, the `endHash` wire format.
pub fn hash_hex(hash: u64) -> String {
    format!("{hash:016x}")
}

/// Per-tile luminance comparison of two equally sized frames.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TileDiffResult {
    /// Pixel rectangles covering every connected group of dirty tiles.
    pub dirty_boxes: Vec<CaptureRegion>,
    /// Dirty tiles as a percentage of all tiles, `0.0..=100.0`.
    pub dirty_pct: f32,
    pub dirty_tiles: u32,
    pub total_tiles: u32,
    pub tiles_x: u32,
    pub tiles_y: u32,
    /// Row-major tile grid; `true` marks a dirty tile.
    pub dirty_mask: Vec<bool>,
}

fn tile_edges(size: u32, tile: u32) -> usize {
    if size == 0 {
        0
    } else {
        (size as usize).div_ceil(tile.max(1) as usize)
    }
}

/// Marks tiles whose luminance MAD reaches `mad_threshold` and merges them into bounding boxes.
///
/// `tile_size` of zero is treated as one. Edge tiles keep only the remaining pixels.
pub fn tile_diff(
    prev: &[u8],
    curr: &[u8],
    width: u32,
    height: u32,
    tile_size: u32,
    mad_threshold: u8,
) -> TileDiffResult {
    let tile = tile_size.max(1);
    let tiles_x = tile_edges(width, tile);
    let tiles_y = tile_edges(height, tile);
    let mut mask = vec![false; tiles_x * tiles_y];
    for ty in 0..tiles_y {
        for tx in 0..tiles_x {
            let x0 = tx as u32 * tile;
            let y0 = ty as u32 * tile;
            let x1 = (x0 + tile).min(width);
            let y1 = (y0 + tile).min(height);
            let mut sum = 0u64;
            let mut count = 0u64;
            for y in y0..y1 {
                for x in x0..x1 {
                    let offset = ((y * width + x) * 4) as usize;
                    let (Some(before), Some(after)) = (prev.get(offset..offset + 4), curr.get(offset..offset + 4))
                    else {
                        continue;
                    };
                    sum += u64::from(luminance(before).abs_diff(luminance(after)));
                    count += 1;
                }
            }
            if count > 0 && (sum / count) >= u64::from(mad_threshold) {
                mask[ty * tiles_x + tx] = true;
            }
        }
    }
    mask_to_result(mask, tiles_x, tiles_y, tile, width, height)
}

fn mask_to_result(
    mask: Vec<bool>,
    tiles_x: usize,
    tiles_y: usize,
    tile: u32,
    width: u32,
    height: u32,
) -> TileDiffResult {
    let dirty_tiles = mask.iter().filter(|dirty| **dirty).count() as u32;
    let total_tiles = (tiles_x * tiles_y) as u32;
    let mut visited = vec![false; mask.len()];
    let mut dirty_boxes = Vec::new();
    for (index, dirty) in mask.iter().enumerate() {
        if !*dirty || visited[index] {
            continue;
        }
        // Flood fill one 4-connected dirty group and record its bounding tile rectangle.
        let mut stack = vec![index];
        visited[index] = true;
        let (mut min_x, mut min_y) = (usize::MAX, usize::MAX);
        let (mut max_x, mut max_y) = (0usize, 0usize);
        while let Some(current) = stack.pop() {
            let (cx, cy) = (current % tiles_x, current / tiles_x);
            min_x = min_x.min(cx);
            min_y = min_y.min(cy);
            max_x = max_x.max(cx);
            max_y = max_y.max(cy);
            for (nx, ny) in [(cx.wrapping_sub(1), cy), (cx + 1, cy), (cx, cy.wrapping_sub(1)), (cx, cy + 1)] {
                if nx < tiles_x && ny < tiles_y {
                    let next = ny * tiles_x + nx;
                    if mask[next] && !visited[next] {
                        visited[next] = true;
                        stack.push(next);
                    }
                }
            }
        }
        let left = min_x as u32 * tile;
        let top = min_y as u32 * tile;
        let right = ((max_x as u32 + 1) * tile).min(width);
        let bottom = ((max_y as u32 + 1) * tile).min(height);
        dirty_boxes.push(CaptureRegion {
            left,
            top,
            width: right.saturating_sub(left),
            height: bottom.saturating_sub(top),
        });
    }
    dirty_boxes.sort_by_key(|region| (region.top, region.left, region.width, region.height));
    TileDiffResult {
        dirty_boxes,
        dirty_pct: if total_tiles == 0 {
            0.0
        } else {
            dirty_tiles as f32 * 100.0 / total_tiles as f32
        },
        dirty_tiles,
        total_tiles,
        tiles_x: tiles_x as u32,
        tiles_y: tiles_y as u32,
        dirty_mask: mask,
    }
}

/// Bounding rectangle of every dirty box.
pub fn union_region(boxes: &[CaptureRegion]) -> Option<CaptureRegion> {
    let mut union: Option<CaptureRegion> = None;
    for region in boxes {
        union = Some(match union {
            None => region.clone(),
            Some(current) => {
                let left = current.left.min(region.left);
                let top = current.top.min(region.top);
                let right = (current.left + current.width).max(region.left + region.width);
                let bottom = (current.top + current.height).max(region.top + region.height);
                CaptureRegion {
                    left,
                    top,
                    width: right - left,
                    height: bottom - top,
                }
            }
        });
    }
    union
}

/// Shannon entropy of the luminance histogram; a flat frame scores zero and detail scores higher.
pub fn luminance_entropy(bgra: &[u8], width: u32, height: u32) -> f32 {
    let mut histogram = [0u64; 256];
    let mut count = 0u64;
    for pixel in bgra.chunks_exact(4).take(width as usize * height as usize) {
        histogram[luminance(pixel) as usize] += 1;
        count += 1;
    }
    if count == 0 {
        return 0.0;
    }
    let mut entropy = 0.0f32;
    for bucket in histogram {
        if bucket > 0 {
            let probability = bucket as f32 / count as f32;
            entropy -= probability * probability.log2();
        }
    }
    entropy
}

/// How the first frame of this burst relates to the previous segment's final frame.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SeamContinuity {
    /// No previous segment was supplied.
    Initial,
    /// F0 matches the previous end hash and is redundant with the caller's anchor.
    Aligned,
    /// F0 differs from the previous end hash; it is kept as a bridge frame.
    ExternalDriftDetected,
}

impl SeamContinuity {
    /// Wire name of the continuity value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Initial => "initial",
            Self::Aligned => "aligned",
            Self::ExternalDriftDetected => "external_drift_detected",
        }
    }
}

/// Tunables of the accumulator; every value is explicit so tests pin the behavior.
#[derive(Clone, Debug, PartialEq)]
pub struct BurstConfig {
    pub tile_size: u32,
    pub mad_threshold: u8,
    pub min_dirty_ratio: f32,
    pub min_keyframe_gap_ms: u64,
    pub max_keyframes: usize,
    pub max_aligned_hamming: u32,
    /// dHash of the previous segment's final frame.
    pub prev_end_hash: Option<u64>,
}

impl Default for BurstConfig {
    fn default() -> Self {
        Self {
            tile_size: DEFAULT_TILE_SIZE,
            mad_threshold: DEFAULT_MAD_THRESHOLD,
            min_dirty_ratio: DEFAULT_MIN_DIRTY_RATIO,
            min_keyframe_gap_ms: DEFAULT_MIN_KEYFRAME_GAP_MS,
            max_keyframes: DEFAULT_MAX_KEYFRAMES,
            max_aligned_hamming: DEFAULT_MAX_ALIGNED_HAMMING,
            prev_end_hash: None,
        }
    }
}

/// A retained frame with the hashes and scores used by the fusion rules.
#[derive(Clone, Debug)]
pub struct Keyframe {
    pub timestamp_ms: u64,
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
    pub dhash: u64,
    pub entropy: f32,
}

/// Result of pushing one frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FrameOutcome {
    /// Dirty percentage against the last retained keyframe.
    pub dirty_pct: f32,
    /// The frame exceeded the noise filter.
    pub meaningful: bool,
    /// The frame is now retained as a keyframe.
    pub retained: bool,
}

/// Final deterministic state of a burst.
#[derive(Clone, Debug)]
pub struct BurstSummary {
    pub seam: SeamContinuity,
    pub end_hash: u64,
    /// Percentage of tiles dirty at any point of the burst.
    pub dirty_pct: f32,
    pub dirty_boxes: Vec<CaptureRegion>,
    /// Retained frames in capture order; the settled final frame is last.
    pub keyframes: Vec<Keyframe>,
    pub frames_seen: u32,
    pub keyframes_deduped: u32,
    pub observed_ms: u64,
}

/// Pure state machine driven by `(timestamp_ms, BGRA frame)` pairs.
#[derive(Clone, Debug)]
pub struct BurstAccumulator {
    config: BurstConfig,
    keyframes: Vec<Keyframe>,
    union_mask: Vec<bool>,
    tiles_x: u32,
    tiles_y: u32,
    seam: SeamContinuity,
    frames_seen: u32,
    keyframes_deduped: u32,
    started_ms: Option<u64>,
    last_ms: Option<u64>,
}

impl BurstAccumulator {
    /// Creates an empty accumulator; the seam is decided by the first frame.
    pub fn new(config: BurstConfig) -> Self {
        Self {
            config,
            keyframes: Vec::new(),
            union_mask: Vec::new(),
            tiles_x: 0,
            tiles_y: 0,
            seam: SeamContinuity::Initial,
            frames_seen: 0,
            keyframes_deduped: 0,
            started_ms: None,
            last_ms: None,
        }
    }

    fn keyframe(frame: &BurstFrame) -> Keyframe {
        Keyframe {
            timestamp_ms: frame.timestamp_ms,
            width: frame.width,
            height: frame.height,
            pixels: frame.pixels.clone(),
            dhash: compute_dhash64(&frame.pixels, frame.width, frame.height),
            entropy: luminance_entropy(&frame.pixels, frame.width, frame.height),
        }
    }

    /// Folds one frame into the burst. Frames of a different size than F0 are ignored as noise.
    pub fn push(&mut self, frame: BurstFrame) -> FrameOutcome {
        self.frames_seen += 1;
        self.last_ms = Some(frame.timestamp_ms);
        let Some(first) = self.keyframes.first() else {
            let keyframe = Self::keyframe(&frame);
            self.seam = match self.config.prev_end_hash {
                None => SeamContinuity::Initial,
                Some(previous) if hamming_distance(keyframe.dhash, previous) <= self.config.max_aligned_hamming => {
                    SeamContinuity::Aligned
                }
                Some(_) => SeamContinuity::ExternalDriftDetected,
            };
            let probe = tile_diff(&[], &frame.pixels, frame.width, frame.height, self.config.tile_size, self.config.mad_threshold);
            self.tiles_x = probe.tiles_x;
            self.tiles_y = probe.tiles_y;
            self.union_mask = vec![false; self.tiles_x as usize * self.tiles_y as usize];
            self.started_ms = Some(frame.timestamp_ms);
            self.keyframes.push(keyframe);
            return FrameOutcome {
                dirty_pct: 0.0,
                meaningful: true,
                retained: true,
            };
        };
        if frame.width != first.width || frame.height != first.height {
            self.keyframes_deduped += 1;
            return FrameOutcome {
                dirty_pct: 0.0,
                meaningful: false,
                retained: false,
            };
        }
        let reference = self.keyframes.last().expect("F0 is always retained");
        let diff = tile_diff(
            &reference.pixels,
            &frame.pixels,
            frame.width,
            frame.height,
            self.config.tile_size,
            self.config.mad_threshold,
        );
        if diff.dirty_pct < self.config.min_dirty_ratio {
            self.keyframes_deduped += 1;
            return FrameOutcome {
                dirty_pct: diff.dirty_pct,
                meaningful: false,
                retained: false,
            };
        }
        for (union, dirty) in self.union_mask.iter_mut().zip(&diff.dirty_mask) {
            *union |= *dirty;
        }
        let within_gap = frame
            .timestamp_ms
            .saturating_sub(reference.timestamp_ms)
            < self.config.min_keyframe_gap_ms;
        if within_gap && self.keyframes.len() > 1 {
            // Jitter: the newest frame inside the gap is the settled one for that slot.
            self.keyframes.pop();
            self.keyframes_deduped += 1;
        }
        self.keyframes.push(Self::keyframe(&frame));
        while self.keyframes.len() > self.config.max_keyframes.max(2) {
            let victim = self
                .keyframes
                .iter()
                .enumerate()
                .skip(1)
                .take(self.keyframes.len() - 2)
                .min_by(|(_, a), (_, b)| a.entropy.total_cmp(&b.entropy))
                .map(|(index, _)| index)
                .unwrap_or(1);
            self.keyframes.remove(victim);
            self.keyframes_deduped += 1;
        }
        FrameOutcome {
            dirty_pct: diff.dirty_pct,
            meaningful: true,
            retained: true,
        }
    }

    /// Whether any frame has been folded in.
    pub fn is_empty(&self) -> bool {
        self.keyframes.is_empty()
    }

    /// Extends the observed window to `timestamp_ms`, so a burst that ends in silence still reports its duration.
    pub fn observe_until(&mut self, timestamp_ms: u64) {
        self.last_ms = Some(self.last_ms.map_or(timestamp_ms, |last| last.max(timestamp_ms)));
    }

    /// Freezes the union dirty mask and retained keyframes into a summary.
    pub fn finish(self) -> BurstSummary {
        let end_hash = self.keyframes.last().map_or(0, |keyframe| keyframe.dhash);
        let union = mask_to_result(
            self.union_mask,
            self.tiles_x as usize,
            self.tiles_y as usize,
            self.config.tile_size,
            self.keyframes.first().map_or(0, |keyframe| keyframe.width),
            self.keyframes.first().map_or(0, |keyframe| keyframe.height),
        );
        BurstSummary {
            seam: self.seam,
            end_hash,
            dirty_pct: union.dirty_pct,
            dirty_boxes: union.dirty_boxes,
            keyframes: self.keyframes,
            frames_seen: self.frames_seen,
            keyframes_deduped: self.keyframes_deduped,
            observed_ms: self.last_ms.unwrap_or(0).saturating_sub(self.started_ms.unwrap_or(0)),
        }
    }
}

/// Composite layout chosen from the burst summary.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BurstLayout {
    /// Nothing changed and F0 continues the previous segment; no image is produced.
    Static,
    /// Only the ROI crops of the changed keyframes, at native scale.
    RoiStripOnly,
    /// The settled final frame with the ROI strip below a divider.
    AnchorWithRoiStrip,
    /// The settled final frame with downscaled transition thumbnails below a divider.
    AnchorWithTransitionStrip,
}

impl BurstLayout {
    /// Wire name of the layout.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Static => "static",
            Self::RoiStripOnly => "roi_strip_only",
            Self::AnchorWithRoiStrip => "anchor_with_roi_strip",
            Self::AnchorWithTransitionStrip => "anchor_with_transition_strip",
        }
    }
}

/// Budgets and marks applied to a composite.
pub struct ComposeOptions<'a> {
    pub max_dimension: u32,
    pub max_image_pixels: u32,
    pub badges: &'a [SomBadge],
    pub theme: SomTheme,
    pub max_badges: u32,
    /// The caller still holds the anchor image of the previous segment.
    pub has_previous_anchor: bool,
}

/// A composed BGRA image plus the anchor's unscaled size.
#[derive(Clone, Debug)]
pub struct CompositeImage {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
    pub layout: BurstLayout,
    pub anchor_width: u32,
    pub anchor_height: u32,
}

/// Selects the layout without producing pixels; `Static` is reported as `None` by [`compose_burst_image`].
pub fn select_layout(summary: &BurstSummary, has_previous_anchor: bool) -> BurstLayout {
    let pct = summary.dirty_pct;
    if pct == 0.0 && summary.seam != SeamContinuity::ExternalDriftDetected {
        BurstLayout::Static
    } else if pct > 0.0 && pct <= 15.0 && summary.seam == SeamContinuity::Aligned && has_previous_anchor {
        BurstLayout::RoiStripOnly
    } else if pct <= 55.0 || !has_previous_anchor || summary.seam != SeamContinuity::Aligned {
        BurstLayout::AnchorWithRoiStrip
    } else {
        BurstLayout::AnchorWithTransitionStrip
    }
}

/// Copies the clamped `region` out of a BGRA frame.
pub fn crop_bgra(src: &[u8], src_width: u32, src_height: u32, region: &CaptureRegion) -> (Vec<u8>, u32, u32) {
    let left = region.left.min(src_width);
    let top = region.top.min(src_height);
    let right = region.left.saturating_add(region.width).min(src_width);
    let bottom = region.top.saturating_add(region.height).min(src_height);
    let (width, height) = (right.saturating_sub(left), bottom.saturating_sub(top));
    let mut out = Vec::new();
    if width > 0 && height > 0 {
        out.resize(width as usize * height as usize * 4, 0);
        for y in 0..height {
            let source = ((top + y) * src_width + left) as usize * 4;
            let target = y as usize * width as usize * 4;
            let length = width as usize * 4;
            if let Some(row) = src.get(source..source + length) {
                out[target..target + length].copy_from_slice(row);
            }
        }
    }
    (out, width, height)
}

/// Box-filter downscale by an integer factor; a factor of one or an empty frame copies the input.
pub fn downscale_bgra(src: &[u8], src_width: u32, src_height: u32, factor: u32) -> (Vec<u8>, u32, u32) {
    let factor = factor.max(1);
    let width = src_width / factor;
    let height = src_height / factor;
    let mut out = vec![0u8; width as usize * height as usize * 4];
    for y in 0..height {
        for x in 0..width {
            let mut sums = [0u64; 4];
            let mut count = 0u64;
            for dy in 0..factor {
                for dx in 0..factor {
                    let offset = (((y * factor + dy) * src_width + x * factor + dx) * 4) as usize;
                    if let Some(pixel) = src.get(offset..offset + 4) {
                        for (sum, value) in sums.iter_mut().zip(pixel) {
                            *sum += u64::from(*value);
                        }
                        count += 1;
                    }
                }
            }
            let target = (y * width + x) as usize * 4;
            for (index, sum) in sums.iter().enumerate() {
                out[target + index] = if count == 0 { 0 } else { (sum / count) as u8 };
            }
        }
    }
    (out, width, height)
}

fn blit(dst: &mut [u8], dst_width: u32, dst_height: u32, x: u32, y: u32, src: &[u8], src_width: u32, src_height: u32) {
    for row in 0..src_height {
        let target_y = y + row;
        if target_y >= dst_height {
            break;
        }
        let source = (row * src_width) as usize * 4;
        let length = src_width as usize * 4;
        let Some(bytes) = src.get(source..source + length) else {
            break;
        };
        let target = (target_y * dst_width + x) as usize * 4;
        if let Some(slot) = dst.get_mut(target..target + length) {
            slot.copy_from_slice(bytes);
        }
    }
}

fn tile_for(keyframe: &Keyframe, region: Option<&CaptureRegion>, label_offset_ms: u64, scale: u32) -> (Vec<u8>, u32, u32) {
    let (crop, crop_width, crop_height) = match region {
        Some(region) => crop_bgra(&keyframe.pixels, keyframe.width, keyframe.height, region),
        None => (keyframe.pixels.clone(), keyframe.width, keyframe.height),
    };
    let (crop, crop_width, crop_height) = downscale_bgra(&crop, crop_width, crop_height, scale);
    let height = crop_height + TIMESTAMP_BAR_HEIGHT;
    let mut tile = vec![0u8; crop_width as usize * height as usize * 4];
    draw_timestamp_bar(&mut tile, crop_width, height, &format!("+{}ms", keyframe.timestamp_ms - label_offset_ms));
    blit(&mut tile, crop_width, height, 0, TIMESTAMP_BAR_HEIGHT, &crop, crop_width, crop_height);
    (tile, crop_width, height)
}

fn strip_dimensions(tiles: &[(Vec<u8>, u32, u32)]) -> (u32, u32) {
    let width = tiles.iter().map(|(_, w, _)| *w).sum::<u32>() + DIVIDER * tiles.len().saturating_sub(1) as u32;
    let height = tiles.iter().map(|(_, _, h)| *h).max().unwrap_or(0);
    (width, height)
}

fn render_strip(dst: &mut [u8], dst_width: u32, dst_height: u32, y: u32, tiles: &[(Vec<u8>, u32, u32)]) {
    let mut x = 0;
    for (pixels, width, height) in tiles {
        blit(dst, dst_width, dst_height, x, y, pixels, *width, *height);
        x += width + DIVIDER;
    }
}

/// Builds the composite image for `summary`; `None` means the window was static and no bytes are needed.
///
/// The settled final frame always starts at `(0, 0)` at native scale. Strip tiles keep native scale while the
/// composite fits `max_dimension` and `max_image_pixels`; otherwise only the strip is downscaled by an integer
/// factor, and the final frame alone is returned when no strip scale fits.
pub fn compose_burst_image(summary: &BurstSummary, options: &ComposeOptions<'_>) -> Option<CompositeImage> {
    let layout = select_layout(summary, options.has_previous_anchor);
    if layout == BurstLayout::Static {
        return None;
    }
    let Some(final_frame) = summary.keyframes.last() else {
        return None;
    };
    let region = union_region(&summary.dirty_boxes);
    let transition = layout == BurstLayout::AnchorWithTransitionStrip;
    let strip_frames: Vec<&Keyframe> = match layout {
        BurstLayout::RoiStripOnly => summary.keyframes.iter().skip(1).collect(),
        BurstLayout::AnchorWithTransitionStrip => {
            summary.keyframes.iter().take(summary.keyframes.len().saturating_sub(1)).collect()
        }
        _ => summary
            .keyframes
            .iter()
            .skip(if summary.seam == SeamContinuity::Aligned { 1 } else { 0 })
            .collect(),
    };
    let strip_frames: Vec<&Keyframe> = if transition || region.is_some() {
        strip_frames
    } else {
        Vec::new()
    };
    let anchor_only = |badges: bool| {
        let mut pixels = final_frame.pixels.clone();
        if badges {
            draw_sparse_som(&mut pixels, final_frame.width, final_frame.height, options.badges, options.theme, options.max_badges);
        }
        CompositeImage {
            width: final_frame.width,
            height: final_frame.height,
            pixels,
            layout,
            anchor_width: final_frame.width,
            anchor_height: final_frame.height,
        }
    };
    if strip_frames.is_empty() {
        return Some(anchor_only(true));
    }
    let start_ms = summary.keyframes.first().map_or(0, |keyframe| keyframe.timestamp_ms);
    let crop = if transition { None } else { region.as_ref() };
    let anchor_height = if layout == BurstLayout::RoiStripOnly {
        0
    } else {
        final_frame.height + DIVIDER
    };
    let anchor_width = if layout == BurstLayout::RoiStripOnly { 0 } else { final_frame.width };
    let mut scale = 1u32;
    loop {
        let tiles: Vec<(Vec<u8>, u32, u32)> = strip_frames
            .iter()
            .map(|keyframe| tile_for(keyframe, crop, start_ms, scale))
            .collect();
        let (strip_width, strip_height) = strip_dimensions(&tiles);
        let width = anchor_width.max(strip_width);
        let height = anchor_height + strip_height;
        let fits = width <= options.max_dimension
            && height <= options.max_dimension
            && u64::from(width) * u64::from(height) <= u64::from(options.max_image_pixels);
        if fits {
            // Gaps and any unused row width stay opaque dark instead of transparent black.
            let mut pixels: Vec<u8> = DARK_BGRA.iter().copied().cycle().take(width as usize * height as usize * 4).collect();
            if layout != BurstLayout::RoiStripOnly {
                let anchor = anchor_only(true);
                blit(&mut pixels, width, height, 0, 0, &anchor.pixels, anchor_width, final_frame.height);
            }
            render_strip(&mut pixels, width, height, anchor_height, &tiles);
            return Some(CompositeImage {
                width,
                height,
                pixels,
                layout,
                anchor_width: final_frame.width,
                anchor_height: final_frame.height,
            });
        }
        if transition {
            // Thumbnails shrink with the frame until the row fits; nothing is cropped.
            let next = scale + 1;
            if final_frame.width / next == 0 || final_frame.height / next == 0 {
                return Some(anchor_only(true));
            }
            scale = next;
        } else if region.as_ref().is_none_or(|region| region.width / scale <= 1) {
            return Some(anchor_only(true));
        } else {
            scale += 1;
        }
    }
}
