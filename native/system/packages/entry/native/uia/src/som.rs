//! In-place BGRA masking and the sparse Set-of-Mark rasterizer; pure pixel code with no Windows dependency.

use crate::capture::CaptureRegion;

/// Mask and timestamp-bar fill color `#0B0D11` as opaque BGRA bytes.
pub const DARK_BGRA: [u8; 4] = [0x11, 0x0D, 0x0B, 0xFF];
/// Opaque white as BGRA bytes, used for badge borders, digits, and header labels.
pub const WHITE_BGRA: [u8; 4] = [0xFF, 0xFF, 0xFF, 0xFF];
/// Height of the dark timestamp header drawn above each ROI strip tile.
pub const TIMESTAMP_BAR_HEIGHT: u32 = 14;
/// Height of every badge pill.
pub const BADGE_HEIGHT: u32 = 12;
/// Longest label a badge renders; longer labels are cut to this many characters.
pub const BADGE_MAX_LABEL_CHARS: usize = 4;
/// Badge count accepted when the caller does not configure a tighter cap.
pub const DEFAULT_MAX_BADGES: u32 = 40;
/// Upper bound for a caller-configured badge cap (matches `capture::MAX_OVERLAYS`).
pub const MAX_BADGES_LIMIT: u32 = 256;

/// Accent palette of the badges; both contrast with the dark mask and typical window chrome.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum SomTheme {
    /// Klein Blue `#002FA7`.
    #[default]
    Day,
    /// Mecha Red `#E62E2D`.
    Night,
}

impl SomTheme {
    /// Maps the documented option vocabulary; any other text is not a theme.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "day" => Some(Self::Day),
            "night" => Some(Self::Night),
            _ => None,
        }
    }

    /// Accent fill of this theme as opaque BGRA bytes.
    pub fn accent(self) -> [u8; 4] {
        match self {
            Self::Day => [0xA7, 0x2F, 0x00, 0xFF],
            Self::Night => [0x2D, 0x2E, 0xE6, 0xFF],
        }
    }
}

/// One numbered mark anchored to a window-relative target rectangle.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SomBadge {
    pub rect: CaptureRegion,
    pub label: String,
}

/// Classic 5x7 bitmap rows for digits, uppercase letters, and tag punctuation; lowercase maps to uppercase.
pub(crate) const GLYPHS: [(char, [u8; 7]); 43] = [
    ('0', [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E]),
    ('1', [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E]),
    ('2', [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F]),
    ('3', [0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E]),
    ('4', [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02]),
    ('5', [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E]),
    ('6', [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E]),
    ('7', [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08]),
    ('8', [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E]),
    ('9', [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C]),
    ('A', [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11]),
    ('B', [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E]),
    ('C', [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E]),
    ('D', [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C]),
    ('E', [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F]),
    ('F', [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10]),
    ('G', [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F]),
    ('H', [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11]),
    ('I', [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E]),
    ('J', [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C]),
    ('K', [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11]),
    ('L', [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F]),
    ('M', [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11]),
    ('N', [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11]),
    ('O', [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E]),
    ('P', [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10]),
    ('Q', [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D]),
    ('R', [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11]),
    ('S', [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E]),
    ('T', [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04]),
    ('U', [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E]),
    ('V', [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04]),
    ('W', [0x11, 0x11, 0x11, 0x15, 0x15, 0x15, 0x0A]),
    ('X', [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11]),
    ('Y', [0x11, 0x11, 0x11, 0x0A, 0x04, 0x04, 0x04]),
    ('Z', [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F]),
    ('+', [0x00, 0x04, 0x04, 0x1F, 0x04, 0x04, 0x00]),
    ('-', [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00]),
    ('.', [0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C]),
    (':', [0x00, 0x0C, 0x0C, 0x00, 0x0C, 0x0C, 0x00]),
    ('%', [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03]),
    ('/', [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10]),
    (' ', [0x00; 7]),
];

const GLYPH_WIDTH: u32 = 5;
const GLYPH_HEIGHT: u32 = 7;
/// Horizontal advance between glyph origins: five glyph columns plus one spacing column.
const GLYPH_ADVANCE: u32 = 6;
/// Border plus inner padding on each horizontal side of a pill.
const BADGE_PADDING: u32 = 3;

pub(crate) fn glyph(character: char) -> [u8; 7] {
    let upper = character.to_ascii_uppercase();
    GLYPHS
        .iter()
        .find(|(known, _)| *known == upper)
        .map_or([0; 7], |(_, rows)| *rows)
}

/// Width of the pill that renders `label`: two padded sides plus one advance per character minus the last spacing.
pub fn badge_width(label: &str) -> u32 {
    let chars = label.chars().take(BADGE_MAX_LABEL_CHARS).count() as u32;
    chars * GLYPH_ADVANCE + 2 * BADGE_PADDING - 1
}

fn put(pixels: &mut [u8], width: u32, height: u32, x: i64, y: i64, color: [u8; 4]) {
    if x < 0 || y < 0 || x >= width as i64 || y >= height as i64 {
        return;
    }
    let offset = (y as usize * width as usize + x as usize) * 4;
    if let Some(pixel) = pixels.get_mut(offset..offset + 4) {
        pixel.copy_from_slice(&color);
    }
}

fn fill_rect(
    pixels: &mut [u8],
    width: u32,
    height: u32,
    left: i64,
    top: i64,
    rect_width: u32,
    rect_height: u32,
    color: [u8; 4],
) {
    // Clamp before looping so an oversized rectangle costs only the visible pixels.
    let x0 = left.clamp(0, width as i64);
    let y0 = top.clamp(0, height as i64);
    let x1 = left.saturating_add(i64::from(rect_width)).clamp(0, width as i64);
    let y1 = top.saturating_add(i64::from(rect_height)).clamp(0, height as i64);
    for y in y0..y1 {
        let start = (y * width as i64 + x0) as usize * 4;
        let end = (y * width as i64 + x1) as usize * 4;
        if let Some(row) = pixels.get_mut(start..end) {
            for pixel in row.chunks_exact_mut(4) {
                pixel.copy_from_slice(&color);
            }
        }
    }
}

/// Paints every mask rectangle in solid `#0B0D11`, clamped to the frame; rectangles outside the frame paint nothing.
pub fn apply_bgra_masks(pixels: &mut [u8], width: u32, height: u32, rects: &[CaptureRegion]) {
    for rect in rects {
        fill_rect(
            pixels,
            width,
            height,
            i64::from(rect.left),
            i64::from(rect.top),
            rect.width,
            rect.height,
            DARK_BGRA,
        );
    }
}

fn draw_text(pixels: &mut [u8], width: u32, height: u32, x: i64, y: i64, text: &str, color: [u8; 4]) {
    for (index, character) in text.chars().take(BADGE_MAX_LABEL_CHARS).enumerate() {
        let rows = glyph(character);
        let origin_x = x + index as i64 * GLYPH_ADVANCE as i64;
        for (row, bits) in rows.iter().enumerate() {
            for column in 0..GLYPH_WIDTH {
                if bits >> (GLYPH_WIDTH - 1 - column) & 1 == 1 {
                    put(
                        pixels,
                        width,
                        height,
                        origin_x + column as i64,
                        y + row as i64,
                        color,
                    );
                }
            }
        }
    }
}

/// Fills the top `14px` of the buffer with the dark header and draws `label` in white at the left edge.
pub fn draw_timestamp_bar(pixels: &mut [u8], width: u32, height: u32, label: &str) {
    let bar = height.min(TIMESTAMP_BAR_HEIGHT);
    fill_rect(pixels, width, height, 0, 0, width, bar, DARK_BGRA);
    draw_text(
        pixels,
        width,
        height,
        4,
        ((TIMESTAMP_BAR_HEIGHT - GLYPH_HEIGHT) / 2) as i64,
        label,
        WHITE_BGRA,
    );
}

#[derive(Clone, Copy)]
struct Placed {
    left: i64,
    top: i64,
    right: i64,
    bottom: i64,
}

impl Placed {
    fn intersects(self, other: Self) -> bool {
        self.left < other.right && other.left < self.right && self.top < other.bottom && other.top < self.bottom
    }
}

/// Draws numbered pills at the corners of their target rectangles and returns how many were placed.
///
/// Each pill is `12px` tall with a white 1px border, the theme accent fill, and white bold digits. Pills anchor at
/// the top-left corner of their target and try the other three corners when that position would overlap an earlier
/// pill; a target with no free corner receives no pill. At most `max_badges` pills are drawn.
pub fn draw_sparse_som(
    pixels: &mut [u8],
    width: u32,
    height: u32,
    badges: &[SomBadge],
    theme: SomTheme,
    max_badges: u32,
) -> u32 {
    let mut placed: Vec<Placed> = Vec::new();
    let limit = max_badges.min(MAX_BADGES_LIMIT);
    let mut drawn = 0;
    for badge in badges.iter().take(limit as usize) {
        let pill_width = badge_width(&badge.label);
        if width < pill_width || height < BADGE_HEIGHT {
            continue;
        }
        let right = i64::from(badge.rect.left) + i64::from(badge.rect.width);
        let bottom = i64::from(badge.rect.top) + i64::from(badge.rect.height);
        let clamp_x = |x: i64| x.clamp(0, (width - pill_width) as i64);
        let clamp_y = |y: i64| y.clamp(0, (height - BADGE_HEIGHT) as i64);
        let candidates = [
            (clamp_x(i64::from(badge.rect.left)), clamp_y(i64::from(badge.rect.top))),
            (clamp_x(right - i64::from(pill_width)), clamp_y(i64::from(badge.rect.top))),
            (clamp_x(i64::from(badge.rect.left)), clamp_y(bottom - i64::from(BADGE_HEIGHT))),
            (clamp_x(right - i64::from(pill_width)), clamp_y(bottom - i64::from(BADGE_HEIGHT))),
        ];
        let candidate = candidates
            .iter()
            .map(|(left, top)| Placed {
                left: *left,
                top: *top,
                right: *left + i64::from(pill_width),
                bottom: *top + i64::from(BADGE_HEIGHT),
            })
            .find(|pill| !placed.iter().any(|other| pill.intersects(*other)));
        let Some(pill) = candidate else {
            continue;
        };
        fill_rect(
            pixels,
            width,
            height,
            pill.left,
            pill.top,
            pill_width,
            BADGE_HEIGHT,
            WHITE_BGRA,
        );
        fill_rect(
            pixels,
            width,
            height,
            pill.left + 1,
            pill.top + 1,
            pill_width - 2,
            BADGE_HEIGHT - 2,
            theme.accent(),
        );
        draw_text(
            pixels,
            width,
            height,
            pill.left + 1 + (BADGE_PADDING as i64),
            pill.top + 1 + ((BADGE_HEIGHT - 2 - GLYPH_HEIGHT) / 2) as i64,
            &badge.label,
            WHITE_BGRA,
        );
        placed.push(pill);
        drawn += 1;
    }
    drawn
}
