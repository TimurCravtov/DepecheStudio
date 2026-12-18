//! Flat neutral studio gray palette & sharp architectural styling
//! inspired by Ableton Live's docked layout and FL Studio's tactile step readability.

use egui::{Color32, CornerRadius, Stroke, Style, Visuals};

// Pure neutral studio grays (zero blue/purple AI tint)
pub const GROUT: Color32 = Color32::from_rgb(15, 15, 15);
pub const BG_WELL: Color32 = Color32::from_rgb(23, 23, 23);
pub const BG_PANEL: Color32 = Color32::from_rgb(38, 38, 38);
pub const BG_HEADER: Color32 = Color32::from_rgb(47, 47, 47);
pub const BG_CONTROL: Color32 = Color32::from_rgb(56, 56, 56);
pub const BG_HOVER: Color32 = Color32::from_rgb(68, 68, 68);

pub const BORDER_DARK: Color32 = Color32::from_rgb(20, 20, 20);
pub const BORDER_MID: Color32 = Color32::from_rgb(62, 62, 62);
pub const BORDER_LIGHT: Color32 = Color32::from_rgb(88, 88, 88);

// Typography & signature cream white
pub const CREAM: Color32 = Color32::from_rgb(244, 240, 232);
pub const TEXT_MAIN: Color32 = Color32::from_rgb(226, 224, 220);
pub const TEXT_SUB: Color32 = Color32::from_rgb(162, 160, 156);
pub const TEXT_DIM: Color32 = Color32::from_rgb(112, 110, 106);

// Functional hardware accents
pub const AMBER: Color32 = Color32::from_rgb(242, 162, 44);
pub const PLAY_GREEN: Color32 = Color32::from_rgb(102, 204, 88);
pub const MUTE_RED: Color32 = Color32::from_rgb(214, 78, 68);
pub const CYAN_ACCENT: Color32 = Color32::from_rgb(94, 184, 212);

// FL-inspired 4-beat step button two-tone groups (distinct zinc & warm taupe)
pub const STEP_GROUP_A: Color32 = Color32::from_rgb(68, 71, 74);
pub const STEP_GROUP_B: Color32 = Color32::from_rgb(81, 72, 69);

// Ableton clip-style flat earthy channel colors
pub const CHANNEL_PALETTE: [[u8; 3]; 8] = [
    [224, 106, 78], // terracotta
    [232, 166, 62], // amber ochre
    [104, 184, 146], // studio sage
    [186, 124, 158], // dusty rose
    [98, 168, 212], // slate cyan
    [158, 188, 84], // moss green
    [214, 134, 82], // copper
    [148, 142, 198], // muted lavender
];

pub fn apply_studio_theme(ctx: &egui::Context) {
    let mut style = Style::default();
    let mut v = Visuals::dark();

    v.panel_fill = BG_PANEL;
    v.window_fill = BG_HEADER;
    v.extreme_bg_color = BG_WELL;
    v.faint_bg_color = BG_CONTROL;
    v.code_bg_color = BG_WELL;

    v.window_stroke = Stroke::new(1.0_f32, BORDER_DARK);
    v.window_corner_radius = CornerRadius::same(2);
    v.menu_corner_radius = CornerRadius::same(2);

    v.widgets.noninteractive.bg_fill = BG_PANEL;
    v.widgets.noninteractive.weak_bg_fill = BG_PANEL;
    v.widgets.noninteractive.bg_stroke = Stroke::new(1.0_f32, BORDER_DARK);
    v.widgets.noninteractive.fg_stroke = Stroke::new(1.0_f32, TEXT_MAIN);
    v.widgets.noninteractive.corner_radius = CornerRadius::same(2);

    v.widgets.inactive.bg_fill = BG_CONTROL;
    v.widgets.inactive.weak_bg_fill = BG_CONTROL;
    v.widgets.inactive.bg_stroke = Stroke::new(1.0_f32, BORDER_DARK);
    v.widgets.inactive.fg_stroke = Stroke::new(1.0_f32, TEXT_MAIN);
    v.widgets.inactive.corner_radius = CornerRadius::same(2);

    v.widgets.hovered.bg_fill = BG_HOVER;
    v.widgets.hovered.weak_bg_fill = BG_HOVER;
    v.widgets.hovered.bg_stroke = Stroke::new(1.0_f32, BORDER_LIGHT);
    v.widgets.hovered.fg_stroke = Stroke::new(1.0_f32, CREAM);
    v.widgets.hovered.corner_radius = CornerRadius::same(2);

    v.widgets.active.bg_fill = AMBER;
    v.widgets.active.weak_bg_fill = AMBER;
    v.widgets.active.bg_stroke = Stroke::new(1.0_f32, BORDER_DARK);
    v.widgets.active.fg_stroke = Stroke::new(1.0_f32, GROUT);
    v.widgets.active.corner_radius = CornerRadius::same(2);

    v.selection.bg_fill = Color32::from_rgba_unmultiplied(242, 162, 44, 70);
    v.selection.stroke = Stroke::new(1.0_f32, AMBER);

    style.visuals = v;
    style.spacing.item_spacing = egui::vec2(4.0, 4.0);
    style.spacing.button_padding = egui::vec2(7.0, 3.0);
    style.spacing.scroll.bar_width = 7.0;
    style.spacing.scroll.floating = false;

    ctx.set_style(style);
}
