//! Prepares the Ghostnote ghost (`assets/logo.png`) for both the OS window or
//! taskbar icon and the emblem texture in the UI.

use egui::{ColorImage, Context, IconData, TextureHandle, TextureOptions};
use image::imageops::FilterType;
use image::RgbaImage;

static LOGO_PNG: &[u8] = include_bytes!("../assets/logo.png");

/// The logo resized to a `side` x `side` square, keeping its transparency.
fn logo_at(side: u32) -> Option<RgbaImage> {
    let mut logo = image::load_from_memory(LOGO_PNG).ok()?.to_rgba8();

    // Transparent pixels carry no colour of their own. Give them the colour of the
    // ghost, or resizing blends the edges with black and leaves a dark fringe.
    let fill = logo.pixels().find(|p| p[3] == 255).map(|p| [p[0], p[1], p[2]])?;
    for px in logo.pixels_mut().filter(|p| p[3] == 0) {
        px.0[..3].copy_from_slice(&fill);
    }
    Some(image::imageops::resize(&logo, side, side, FilterType::Lanczos3))
}

/// The 64x64 RGBA OS window and taskbar icon.
pub fn load_window_icon() -> Option<IconData> {
    Some(IconData {
        rgba: logo_at(64)?.into_raw(),
        width: 64,
        height: 64,
    })
}

/// A `TextureHandle` of the ghost for the DAW header bar.
pub fn load_emblem_texture(ctx: &Context) -> Option<TextureHandle> {
    let logo = logo_at(96)?;
    let color_img = ColorImage::from_rgba_unmultiplied([96, 96], logo.as_raw());
    Some(ctx.load_texture("ghostnote_emblem", color_img, TextureOptions::LINEAR))
}
