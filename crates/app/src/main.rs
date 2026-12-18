//! Depeche Studio — Cross-platform Rust DAW combining Ableton Live's flat docked
//! architecture (Browser + Device Chain + Transport) with FL Studio's rapid
//! Channel Rack & Piano Roll workflow.

mod channel_rack;
mod icon;
mod piano_roll;
mod theme;
mod widgets;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use dspf_host::{ParamInfo, PluginRegistry};
use eframe::egui;
use egui::{Color32, CornerRadius, CursorIcon, Rect, Sense, Stroke, StrokeKind, TextureHandle, pos2, vec2};
use engine::{AudioChannelInit, AudioEngine, Channel, EngineCommand, Project, SCOPE_LEN};

use channel_rack::{ChannelRackAction, ChannelRackState};
use piano_roll::{PianoRollAction, PianoRollState};
use widgets::TransportGlyph;

fn main() -> eframe::Result {
    env_logger::init();

    let mut viewport = egui::ViewportBuilder::default()
        .with_title("Depeche Studio")
        .with_inner_size([1400.0, 880.0])
        .with_min_inner_size([1040.0, 660.0]);

    if let Some(icon_data) = icon::load_window_icon() {
        viewport = viewport.with_icon(std::sync::Arc::new(icon_data));
    }

    let native_options = eframe::NativeOptions {
        viewport,
        ..Default::default()
    };

    eframe::run_native(
        "Depeche Studio",
        native_options,
        Box::new(|cc| {
            theme::apply_studio_theme(&cc.egui_ctx);
            let emblem = icon::load_emblem_texture(&cc.egui_ctx);
            Ok(Box::new(DepecheApp::new(emblem)))
        }),
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ViewMode {
    Split,
    RackOnly,
    RollOnly,
}

struct DepecheApp {
    project: Project,
    /// The `.gnote` file the project lives in, once it has one.
    document: Option<ghostnote_project::Document>,
    registry: PluginRegistry,
    engine: AudioEngine,
    emblem_tex: Option<TextureHandle>,
    selected_channel_id: u32,
    rack_state: ChannelRackState,
    piano_roll: PianoRollState,
    param_cache: HashMap<String, Vec<ParamInfo>>,
    plugins_dir: PathBuf,
    status_message: String,

    // Layout state
    show_browser: bool,
    view_mode: ViewMode,
    rack_split_height: f32,

    // Live metering & oscilloscope
    peak_l_smooth: f32,
    peak_r_smooth: f32,
    channel_peaks_smooth: Vec<f32>,
    scope_buf: [f32; SCOPE_LEN],

    // Computer QWERTY -> MIDI keyboard
    qwerty_midi_enabled: bool,
    qwerty_base_octave: i8, // default 3 -> Z=C3, Q=C4
    held_qwerty_notes: HashSet<u8>,
}

impl DepecheApp {
    fn new(emblem_tex: Option<TextureHandle>) -> Self {
        let mut registry = PluginRegistry::new();
        plugins_builtin::register_builtins(&mut registry);

        let plugins_dir = resolve_plugins_dir();
        let _ = std::fs::create_dir_all(&plugins_dir);
        let scan_results = registry.scan_directory(&plugins_dir);
        let external_loaded = scan_results.iter().filter(|r| r.is_ok()).count();

        let project = Project::starter();
        let selected_channel_id = project
            .channels
            .iter()
            .find(|c| c.name.contains("Bass"))
            .or_else(|| project.channels.first())
            .map(|c| c.id)
            .unwrap_or(1);

        let engine = AudioEngine::start(
            project.active_pattern().clone(),
            project.bpm,
            project.master_volume,
        );

        let num_ch = project.channels.len();
        let mut app = Self {
            project,
            document: None,
            registry,
            engine,
            emblem_tex,
            selected_channel_id,
            rack_state: ChannelRackState::default(),
            piano_roll: PianoRollState::default(),
            param_cache: HashMap::new(),
            plugins_dir,
            status_message: if external_loaded > 0 {
                format!("Ready · {external_loaded} external DSPF plugin(s) loaded · Space: Play/Stop · Z-M / Q-I: Play notes")
            } else {
                "Ready · Space: Play/Stop · Z-M / Q-I: Play notes".into()
            },
            show_browser: true,
            view_mode: ViewMode::Split,
            rack_split_height: 245.0,
            peak_l_smooth: 0.0,
            peak_r_smooth: 0.0,
            channel_peaks_smooth: vec![0.0; num_ch],
            scope_buf: [0.0; SCOPE_LEN],
            qwerty_midi_enabled: true,
            qwerty_base_octave: 3,
            held_qwerty_notes: HashSet::new(),
        };

        app.sync_all_channels_to_engine();
        app.engine
            .send(EngineCommand::SetSwing(app.project.swing));
        app.engine
            .send(EngineCommand::SetMetronome(app.project.metronome));
        app
    }

    fn instantiate_for_channel(&mut self, ch: &Channel) -> Option<AudioChannelInit> {
        let sr = self.engine.sample_rate;
        match self.registry.instantiate(&ch.plugin_id, sr) {
            Ok(mut inst) => {
                let params = inst.params().to_vec();
                self.param_cache.insert(ch.plugin_id.clone(), params);
                for &(pid, val) in &ch.param_values {
                    inst.set_param(pid, val);
                }
                Some(AudioChannelInit {
                    channel_id: ch.id,
                    plugin: inst,
                    volume: ch.volume,
                    pan: ch.pan,
                    muted: ch.muted,
                    solo: ch.solo,
                    mixer_track: ch.mixer_track,
                })
            }
            Err(err) => {
                self.status_message = format!("Plugin error ({}): {err}", ch.plugin_id);
                None
            }
        }
    }

    fn sync_all_channels_to_engine(&mut self) {
        let channels = self.project.channels.clone();
        let mut inits = Vec::new();
        for ch in &channels {
            if let Some(init) = self.instantiate_for_channel(ch) {
                inits.push(init);
            }
        }
        self.channel_peaks_smooth.resize(channels.len(), 0.0);
        self.engine.send(EngineCommand::ReplaceAllChannels(inits));
        self.engine
            .send(EngineCommand::UpdatePattern(self.project.active_pattern().clone()));
    }

    fn add_instrument_channel(&mut self, plugin_id: String) {
        let plugin_name = self
            .registry
            .find(&plugin_id)
            .map(|p| p.metadata.name.clone())
            .unwrap_or_else(|| "Instrument".into());
        let id = self.project.alloc_channel_id();
        let color =
            theme::CHANNEL_PALETTE[self.project.channels.len() % theme::CHANNEL_PALETTE.len()];
        let ch = Channel {
            id,
            name: plugin_name.clone(),
            plugin_id,
            color,
            volume: 0.82,
            pan: 0.0,
            muted: false,
            solo: false,
            param_values: Vec::new(),
            mixer_track: self.project.free_mixer_track(),
            sample_path: None,
            plugin_path: None,
        };
        if let Some(init) = self.instantiate_for_channel(&ch) {
            self.engine.send(EngineCommand::AddChannel(init));
            self.project.channels.push(ch);
            self.channel_peaks_smooth.push(0.0);
            for pat in &mut self.project.patterns {
                pat.ensure_track(id);
            }
            self.selected_channel_id = id;
            self.engine
                .send(EngineCommand::UpdatePattern(self.project.active_pattern().clone()));
            self.status_message = format!("Added channel '{plugin_name}'");
        }
    }

    fn clone_channel(&mut self, source_id: u32) {
        let Some(src) = self
            .project
            .channels
            .iter()
            .find(|c| c.id == source_id)
            .cloned()
        else {
            return;
        };
        let new_id = self.project.alloc_channel_id();
        let mut cloned = src.clone();
        cloned.id = new_id;
        cloned.name = format!("{} (2)", src.name);
        if let Some(init) = self.instantiate_for_channel(&cloned) {
            self.engine.send(EngineCommand::AddChannel(init));
            self.project.channels.push(cloned);
            self.channel_peaks_smooth.push(0.0);
            for pat in &mut self.project.patterns {
                if let Some(src_track) = pat.track(source_id).cloned() {
                    let mut new_track = src_track;
                    new_track.channel_id = new_id;
                    pat.tracks.push(new_track);
                } else {
                    pat.ensure_track(new_id);
                }
            }
            self.selected_channel_id = new_id;
            self.engine
                .send(EngineCommand::UpdatePattern(self.project.active_pattern().clone()));
        }
    }

    fn clone_active_pattern(&mut self) {
        if self.project.patterns.len() >= 8 {
            self.status_message = "Maximum of 8 patterns reached".into();
            return;
        }
        let mut cloned = self.project.active_pattern().clone();
        let new_idx = self.project.patterns.len();
        cloned.name = format!("Pattern {}", new_idx + 1);
        self.project.patterns.push(cloned);
        self.project.active_pattern = new_idx;
        self.engine
            .send(EngineCommand::UpdatePattern(self.project.active_pattern().clone()));
        self.status_message = format!("Cloned into Pattern {}", new_idx + 1);
    }

    fn rescan_plugins(&mut self) {
        let results = self.registry.scan_directory(&self.plugins_dir);
        let ok_count = results.iter().filter(|r| r.is_ok()).count();
        let err_count = results.iter().filter(|r| r.is_err()).count();
        self.status_message = if err_count > 0 {
            format!("Scanned plugins/: {ok_count} loaded, {err_count} failed")
        } else {
            format!("Scanned plugins/: {ok_count} external DSPF plugin(s) ready")
        };
    }

    fn save_project_dialog(&mut self) {
        let result = if let Some(doc) = &self.document {
            doc.save(&mut self.project).map(|_| doc.path().to_path_buf())
        } else {
            let Some(path) = rfd::FileDialog::new()
                .add_filter("Ghostnote project", &["gnote"])
                .set_file_name(format!("{}.gnote", self.project.name))
                .save_file()
            else {
                return;
            };
            ghostnote_project::Document::create(&path, &mut self.project, "First version").map(|(doc, _)| {
                self.document = Some(doc);
                path
            })
        };
        self.status_message = match result {
            Ok(path) => format!("Saved {}", path.display()),
            Err(err) => format!("Save failed: {err}"),
        };
    }

    fn load_project_dialog(&mut self) {
        if let Some(path) = rfd::FileDialog::new()
            .add_filter("Ghostnote project", &["gnote"])
            .pick_file()
        {
            match ghostnote_project::Document::open(&path) {
                Ok((doc, proj, _)) => {
                        self.document = Some(doc);
                        self.project = proj;
                        self.selected_channel_id = self
                            .project
                            .channels
                            .first()
                            .map(|c| c.id)
                            .unwrap_or(1);
                        self.engine.send(EngineCommand::Stop);
                        self.engine.send(EngineCommand::SetBpm(self.project.bpm));
                        self.engine
                            .send(EngineCommand::SetSwing(self.project.swing));
                        self.engine
                            .send(EngineCommand::SetMasterVolume(self.project.master_volume));
                        self.engine
                            .send(EngineCommand::SetMetronome(self.project.metronome));
                        self.sync_all_channels_to_engine();
                        self.status_message = format!("Opened {}", path.display());
                }
                Err(err) => self.status_message = format!("Open failed: {err}"),
            }
        }
    }

    fn handle_qwerty_midi(&mut self, ctx: &egui::Context) {
        if !self.qwerty_midi_enabled || ctx.wants_keyboard_input() {
            if !self.held_qwerty_notes.is_empty() {
                let notes: Vec<u8> = self.held_qwerty_notes.drain().collect();
                for n in notes {
                    self.engine.send(EngineCommand::PreviewNoteOff {
                        channel_id: self.selected_channel_id,
                        note: n,
                    });
                }
            }
            return;
        }

        // Octave shift with `[` and `]`
        ctx.input(|i| {
            if i.key_pressed(egui::Key::OpenBracket) {
                self.qwerty_base_octave = (self.qwerty_base_octave - 1).clamp(1, 6);
            }
            if i.key_pressed(egui::Key::CloseBracket) {
                self.qwerty_base_octave = (self.qwerty_base_octave + 1).clamp(1, 6);
            }
        });

        const KEY_MAP: &[(egui::Key, i8)] = &[
            // Lower octave (Z..M -> C..B)
            (egui::Key::Z, 0),
            (egui::Key::S, 1),
            (egui::Key::X, 2),
            (egui::Key::D, 3),
            (egui::Key::C, 4),
            (egui::Key::V, 5),
            (egui::Key::G, 6),
            (egui::Key::B, 7),
            (egui::Key::H, 8),
            (egui::Key::N, 9),
            (egui::Key::J, 10),
            (egui::Key::M, 11),
            // Upper octave (Q..I -> C+12..C+24)
            (egui::Key::Q, 12),
            (egui::Key::Num2, 13),
            (egui::Key::W, 14),
            (egui::Key::Num3, 15),
            (egui::Key::E, 16),
            (egui::Key::R, 17),
            (egui::Key::Num5, 18),
            (egui::Key::T, 19),
            (egui::Key::Num6, 20),
            (egui::Key::Y, 21),
            (egui::Key::Num7, 22),
            (egui::Key::U, 23),
            (egui::Key::I, 24),
        ];

        let base_midi = ((self.qwerty_base_octave as i16 + 1) * 12).clamp(12, 96);
        let mut currently_down = HashSet::new();

        ctx.input(|i| {
            if i.modifiers.ctrl || i.modifiers.command || i.modifiers.alt {
                return;
            }
            for &(key, offset) in KEY_MAP {
                if i.key_down(key) {
                    let note = (base_midi + offset as i16).clamp(0, 127) as u8;
                    currently_down.insert(note);
                }
            }
        });

        // Trigger newly pressed notes
        for &note in &currently_down {
            if self.held_qwerty_notes.insert(note) {
                self.engine.send(EngineCommand::PreviewNoteOn {
                    channel_id: self.selected_channel_id,
                    note,
                    velocity: 0.88,
                });
            }
        }

        // Release lifted notes
        let released: Vec<u8> = self
            .held_qwerty_notes
            .iter()
            .copied()
            .filter(|n| !currently_down.contains(n))
            .collect();
        for note in released {
            self.held_qwerty_notes.remove(&note);
            self.engine.send(EngineCommand::PreviewNoteOff {
                channel_id: self.selected_channel_id,
                note,
            });
        }
    }

    fn handle_channel_rack_actions(&mut self, actions: Vec<ChannelRackAction>) {
        let mut pattern_dirty = false;
        for action in actions {
            match action {
                ChannelRackAction::SelectChannel(id) => {
                    self.selected_channel_id = id;
                }
                ChannelRackAction::PatternEdited => {
                    pattern_dirty = true;
                }
                ChannelRackAction::SetPatternSteps(len) => {
                    self.project.active_pattern_mut().set_num_steps(len);
                    pattern_dirty = true;
                }
                ChannelRackAction::UpdateMix {
                    channel_id,
                    volume,
                    pan,
                    muted,
                    solo,
                } => {
                    self.engine.send(EngineCommand::SetChannelMix {
                        channel_id,
                        volume,
                        pan,
                        muted,
                        solo,
                    });
                }
                ChannelRackAction::PreviewChannel(id) => {
                    self.engine.send(EngineCommand::PreviewNoteOn {
                        channel_id: id,
                        note: 60,
                        velocity: 0.9,
                    });
                }
                ChannelRackAction::CloneChannel(id) => {
                    self.clone_channel(id);
                }
                ChannelRackAction::RemoveChannel(id) => {
                    if self.project.channels.len() > 1 {
                        if let Some(pos) = self.project.channels.iter().position(|c| c.id == id) {
                            self.project.channels.remove(pos);
                            if pos < self.channel_peaks_smooth.len() {
                                self.channel_peaks_smooth.remove(pos);
                            }
                        }
                        for pat in &mut self.project.patterns {
                            pat.tracks.retain(|t| t.channel_id != id);
                        }
                        self.engine.send(EngineCommand::RemoveChannel(id));
                        if self.selected_channel_id == id {
                            self.selected_channel_id = self.project.channels[0].id;
                        }
                        pattern_dirty = true;
                    }
                }
                ChannelRackAction::AddChannel(plugin_id) => {
                    self.add_instrument_channel(plugin_id);
                }
            }
        }
        if pattern_dirty {
            self.engine
                .send(EngineCommand::UpdatePattern(self.project.active_pattern().clone()));
        }
    }

    fn show_top_bar(&mut self, ctx: &egui::Context, playhead_step: f32, is_playing: bool) {
        egui::TopBottomPanel::top("ableton_top_bar")
            .exact_height(42.0)
            .frame(
                egui::Frame::new()
                    .fill(theme::BG_HEADER)
                    .inner_margin(egui::Margin::symmetric(8, 6))
                    .stroke(Stroke::new(2.0_f32, theme::GROUT)),
            )
            .show(ctx, |ui| {
                ui.horizontal_centered(|ui| {
                    ui.spacing_mut().item_spacing.x = 5.0;

                    // Ghost emblem + Studio Name
                    if let Some(tex) = &self.emblem_tex {
                        let (logo_rect, _) = ui.allocate_exact_size(vec2(22.0, 22.0), Sense::hover());
                        ui.painter().image(
                            tex.id(),
                            logo_rect,
                            Rect::from_min_max(pos2(0.0, 0.0), pos2(1.0, 1.0)),
                            Color32::WHITE,
                        );
                    }
                    ui.label(
                        egui::RichText::new("DEPECHE")
                            .monospace()
                            .size(12.5)
                            .strong()
                            .color(theme::CREAM),
                    );

                    ui.add_space(4.0);

                    // Browser toggle (Ableton left triangle toggle)
                    if widgets::flat_button(
                        ui,
                        if self.show_browser { "▾ BRW" } else { "▸ BRW" },
                        self.show_browser,
                        theme::AMBER,
                        theme::GROUT,
                        vec2(46.0, 22.0),
                    )
                    .on_hover_text("Toggle Instrument & Pattern Browser (Tab)")
                    .clicked()
                    {
                        self.show_browser = !self.show_browser;
                    }

                    if widgets::flat_button(
                        ui,
                        "OPEN",
                        false,
                        theme::AMBER,
                        theme::GROUT,
                        vec2(42.0, 22.0),
                    )
                    .clicked()
                    {
                        self.load_project_dialog();
                    }
                    if widgets::flat_button(
                        ui,
                        "SAVE",
                        false,
                        theme::AMBER,
                        theme::GROUT,
                        vec2(42.0, 22.0),
                    )
                    .clicked()
                    {
                        self.save_project_dialog();
                    }

                    ui.add_space(8.0);

                    // Ableton-style Tempo, Swing & Position Value Boxes
                    let bpm_str = format!("{:6.2} BPM", self.project.bpm);
                    if widgets::value_box(
                        ui,
                        &mut self.project.bpm,
                        40.0,
                        240.0,
                        122.0,
                        0.25,
                        &bpm_str,
                        vec2(82.0, 22.0),
                        "Tempo BPM (drag vertically, Shift for fine, double-click for 122.00)",
                    )
                    .changed()
                    {
                        self.engine.send(EngineCommand::SetBpm(self.project.bpm));
                    }

                    let mut swing_pct = self.project.swing * 100.0;
                    let swg_str = format!("SWG {:2.0}%", swing_pct);
                    if widgets::value_box(
                        ui,
                        &mut swing_pct,
                        0.0,
                        45.0,
                        0.0,
                        0.4,
                        &swg_str,
                        vec2(62.0, 22.0),
                        "16th-Note Swing (double-click to reset)",
                    )
                    .changed()
                    {
                        self.project.swing = swing_pct / 100.0;
                        self.engine.send(EngineCommand::SetSwing(self.project.swing));
                    }

                    ui.add_space(4.0);

                    // Transport Controls: Play, Stop, Metronome
                    if widgets::transport_button(
                        ui,
                        TransportGlyph::Play,
                        is_playing,
                        theme::PLAY_GREEN,
                        vec2(28.0, 22.0),
                        "Play / Pause (Space)",
                    )
                    .clicked()
                    {
                        self.engine.send(EngineCommand::SetPlaying(!is_playing));
                    }

                    if widgets::transport_button(
                        ui,
                        TransportGlyph::Stop,
                        false,
                        theme::AMBER,
                        vec2(26.0, 22.0),
                        "Stop and return to 1.1.1",
                    )
                    .clicked()
                    {
                        self.engine.send(EngineCommand::Stop);
                    }

                    if widgets::transport_button(
                        ui,
                        TransportGlyph::Metronome,
                        self.project.metronome,
                        theme::AMBER,
                        vec2(30.0, 22.0),
                        "Metronome Click",
                    )
                    .clicked()
                    {
                        self.project.metronome = !self.project.metronome;
                        self.engine
                            .send(EngineCommand::SetMetronome(self.project.metronome));
                    }

                    // Bar . Beat . Sixteenth counter box
                    let step_int = playhead_step.floor() as usize;
                    let bar = step_int / 16 + 1;
                    let beat = (step_int % 16) / 4 + 1;
                    let sixteenth = (step_int % 4) + 1;
                    let (pos_rect, _) = ui.allocate_exact_size(vec2(68.0, 22.0), Sense::hover());
                    ui.painter().rect(
                        pos_rect,
                        CornerRadius::same(2),
                        theme::BG_WELL,
                        Stroke::new(1.0_f32, theme::BORDER_DARK),
                        StrokeKind::Inside,
                    );
                    ui.painter().text(
                        pos_rect.center(),
                        egui::Align2::CENTER_CENTER,
                        format!("{bar:02}.{beat}.{sixteenth}"),
                        egui::FontId::monospace(12.0),
                        if is_playing {
                            theme::PLAY_GREEN
                        } else {
                            theme::CREAM
                        },
                    );

                    ui.add_space(8.0);

                    // Pattern Selector Strip + Clone Pattern button
                    ui.label(
                        egui::RichText::new("PAT")
                            .monospace()
                            .size(10.0)
                            .color(theme::TEXT_SUB),
                    );
                    for idx in 0..self.project.patterns.len() {
                        let active = self.project.active_pattern == idx;
                        if widgets::flat_button(
                            ui,
                            &format!("{}", idx + 1),
                            active,
                            theme::AMBER,
                            theme::GROUT,
                            vec2(22.0, 22.0),
                        )
                        .clicked()
                            && !active
                        {
                            self.project.active_pattern = idx;
                            self.engine.send(EngineCommand::UpdatePattern(
                                self.project.active_pattern().clone(),
                            ));
                        }
                    }
                    if widgets::flat_button(
                        ui,
                        "+",
                        false,
                        theme::AMBER,
                        theme::GROUT,
                        vec2(22.0, 22.0),
                    )
                    .on_hover_text("Duplicate current pattern into a new variation")
                    .clicked()
                    {
                        self.clone_active_pattern();
                    }

                    // Right-side View Switcher, QWERTY MIDI toggle, and Master Output
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        ui.spacing_mut().item_spacing.x = 5.0;

                        widgets::master_meter(
                            ui,
                            self.peak_l_smooth,
                            self.peak_r_smooth,
                            86.0,
                            22.0,
                        );

                        let master_tip = format!(
                            "Master Output: {:.0}% (double-click for 85%)",
                            self.project.master_volume * 100.0
                        );
                        if widgets::macro_knob(
                            ui,
                            &mut self.project.master_volume,
                            0.0,
                            1.25,
                            0.85,
                            22.0,
                            theme::PLAY_GREEN,
                            false,
                            &master_tip,
                        )
                        .changed()
                        {
                            self.engine
                                .send(EngineCommand::SetMasterVolume(self.project.master_volume));
                        }

                        ui.add_space(6.0);

                        // Ableton-style Computer MIDI Keyboard toggle
                        let key_lbl = format!("KEY C{}", self.qwerty_base_octave);
                        if widgets::flat_button(
                            ui,
                            &key_lbl,
                            self.qwerty_midi_enabled,
                            theme::AMBER,
                            theme::GROUT,
                            vec2(54.0, 22.0),
                        )
                        .on_hover_text(
                            "Computer MIDI Keyboard (Z..M = lower octave, Q..I = upper octave, [ / ] = shift octave)",
                        )
                        .clicked()
                        {
                            self.qwerty_midi_enabled = !self.qwerty_midi_enabled;
                        }

                        ui.add_space(4.0);

                        // Workspace Layout View Switcher
                        for (mode, lbl) in [
                            (ViewMode::RollOnly, "ROLL"),
                            (ViewMode::RackOnly, "RACK"),
                            (ViewMode::Split, "SPLIT"),
                        ] {
                            if widgets::flat_button(
                                ui,
                                lbl,
                                self.view_mode == mode,
                                theme::BG_HOVER,
                                theme::AMBER,
                                vec2(42.0, 22.0),
                            )
                            .clicked()
                            {
                                self.view_mode = mode;
                            }
                        }
                    });
                });
            });
    }

    fn show_left_browser(&mut self, ctx: &egui::Context) {
        if !self.show_browser {
            return;
        }

        egui::SidePanel::left("ableton_browser")
            .exact_width(204.0)
            .resizable(false)
            .frame(
                egui::Frame::new()
                    .fill(theme::BG_PANEL)
                    .inner_margin(egui::Margin::ZERO)
                    .stroke(Stroke::new(2.0_f32, theme::GROUT)),
            )
            .show(ctx, |ui| {
                // Header
                egui::Frame::new()
                    .fill(theme::BG_HEADER)
                    .inner_margin(egui::Margin::symmetric(8, 5))
                    .stroke(Stroke::new(1.0_f32, theme::BORDER_DARK))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.label(
                            egui::RichText::new("BROWSER")
                                .monospace()
                                .size(10.5)
                                .strong()
                                .color(theme::TEXT_MAIN),
                        );
                    });

                let mut plugin_to_add: Option<String> = None;

                egui::ScrollArea::vertical()
                    .id_salt("browser_scroll")
                    .show(ui, |ui| {
                        egui::Frame::new()
                            .inner_margin(egui::Margin::same(8))
                            .show(ui, |ui| {
                                ui.spacing_mut().item_spacing.y = 3.0;

                                // 1. Built-in Instruments
                                ui.label(
                                    egui::RichText::new("INSTRUMENTS")
                                        .monospace()
                                        .size(9.5)
                                        .strong()
                                        .color(theme::TEXT_DIM),
                                );
                                let builtins: Vec<_> = self
                                    .registry
                                    .list()
                                    .iter()
                                    .filter(|p| !p.is_external)
                                    .map(|p| (p.metadata.id.clone(), p.metadata.name.clone()))
                                    .collect();

                                for (id, name) in builtins {
                                    if browser_item_row(ui, &name, "+") {
                                        plugin_to_add = Some(id);
                                    }
                                }

                                ui.add_space(10.0);

                                // 2. External DSPF Plugins
                                ui.horizontal(|ui| {
                                    ui.label(
                                        egui::RichText::new("PLUGINS (DSPF)")
                                            .monospace()
                                            .size(9.5)
                                            .strong()
                                            .color(theme::AMBER),
                                    );
                                    ui.with_layout(
                                        egui::Layout::right_to_left(egui::Align::Center),
                                        |ui| {
                                            if widgets::flat_button(
                                                ui,
                                                "SCAN",
                                                false,
                                                theme::AMBER,
                                                theme::GROUT,
                                                vec2(38.0, 16.0),
                                            )
                                            .on_hover_text("Rescan plugins/ folder for .dll / .so / .dylib")
                                            .clicked()
                                            {
                                                self.rescan_plugins();
                                            }
                                        },
                                    );
                                });

                                let externals: Vec<_> = self
                                    .registry
                                    .list()
                                    .iter()
                                    .filter(|p| p.is_external)
                                    .map(|p| (p.metadata.id.clone(), p.metadata.name.clone()))
                                    .collect();

                                if externals.is_empty() {
                                    ui.label(
                                        egui::RichText::new("Drop .dll/.so/.dylib into plugins/")
                                            .size(10.0)
                                            .color(theme::TEXT_DIM),
                                    );
                                } else {
                                    for (id, name) in externals {
                                        if browser_item_row(ui, &name, "+") {
                                            plugin_to_add = Some(id);
                                        }
                                    }
                                }

                                ui.add_space(10.0);

                                // 3. Patterns list
                                ui.horizontal(|ui| {
                                    ui.label(
                                        egui::RichText::new("PATTERNS")
                                            .monospace()
                                            .size(9.5)
                                            .strong()
                                            .color(theme::TEXT_DIM),
                                    );
                                    ui.with_layout(
                                        egui::Layout::right_to_left(egui::Align::Center),
                                        |ui| {
                                            if widgets::flat_button(
                                                ui,
                                                "CLONE",
                                                false,
                                                theme::AMBER,
                                                theme::GROUT,
                                                vec2(44.0, 16.0),
                                            )
                                            .clicked()
                                            {
                                                self.clone_active_pattern();
                                            }
                                        },
                                    );
                                });

                                let mut switch_pat = None;
                                for (idx, pat) in self.project.patterns.iter().enumerate() {
                                    let active = idx == self.project.active_pattern;
                                    let total_events: usize = pat
                                        .tracks
                                        .iter()
                                        .map(|t| {
                                            t.notes.len()
                                                + t.steps.iter().filter(|s| s.active).count()
                                        })
                                        .sum();
                                    let tag = format!("{total_events}");
                                    let (rect, resp) = ui.allocate_exact_size(
                                        vec2(ui.available_width(), 21.0),
                                        Sense::click(),
                                    );
                                    let fill = if active {
                                        theme::BG_HOVER
                                    } else if resp.hovered() {
                                        theme::BG_CONTROL
                                    } else {
                                        theme::BG_WELL
                                    };
                                    ui.painter().rect(
                                        rect,
                                        CornerRadius::same(2),
                                        fill,
                                        Stroke::new(
                                            1.0_f32,
                                            if active {
                                                theme::AMBER
                                            } else {
                                                theme::BORDER_DARK
                                            },
                                        ),
                                        StrokeKind::Inside,
                                    );
                                    ui.painter().text(
                                        pos2(rect.left() + 6.0, rect.center().y),
                                        egui::Align2::LEFT_CENTER,
                                        &pat.name,
                                        egui::FontId::proportional(11.0),
                                        if active {
                                            theme::AMBER
                                        } else {
                                            theme::TEXT_MAIN
                                        },
                                    );
                                    ui.painter().text(
                                        pos2(rect.right() - 6.0, rect.center().y),
                                        egui::Align2::RIGHT_CENTER,
                                        tag,
                                        egui::FontId::monospace(9.5),
                                        theme::TEXT_DIM,
                                    );
                                    if resp.clicked() && !active {
                                        switch_pat = Some(idx);
                                    }
                                }
                                if let Some(idx) = switch_pat {
                                    self.project.active_pattern = idx;
                                    self.engine.send(EngineCommand::UpdatePattern(
                                        self.project.active_pattern().clone(),
                                    ));
                                }
                            });
                    });

                if let Some(pid) = plugin_to_add {
                    self.add_instrument_channel(pid);
                }
            });
    }

    fn show_bottom_device_chain(&mut self, ctx: &egui::Context) {
        // Footer micro status bar (19px)
        egui::TopBottomPanel::bottom("micro_status_footer")
            .exact_height(20.0)
            .frame(
                egui::Frame::new()
                    .fill(theme::GROUT)
                    .inner_margin(egui::Margin::symmetric(8, 2)),
            )
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    ui.label(
                        egui::RichText::new(&self.status_message)
                            .monospace()
                            .size(9.5)
                            .color(theme::TEXT_SUB),
                    );
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        ui.label(
                            egui::RichText::new(format!(
                                "{} · {} Hz · DSPF ABI v{}",
                                self.engine.device_name,
                                self.engine.telemetry().sample_rate(),
                                dspf_api::DSPF_ABI_VERSION
                            ))
                            .monospace()
                            .size(9.5)
                            .color(theme::TEXT_DIM),
                        );
                    });
                });
            });

        // Ableton Live-style Docked Bottom Device View Strip (118px)
        egui::TopBottomPanel::bottom("ableton_device_chain")
            .exact_height(118.0)
            .frame(
                egui::Frame::new()
                    .fill(theme::BG_PANEL)
                    .inner_margin(egui::Margin::same(6))
                    .stroke(Stroke::new(2.0_f32, theme::GROUT)),
            )
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    ui.spacing_mut().item_spacing.x = 6.0;
                    let strip_h = ui.available_height();

                    let selected_idx = self
                        .project
                        .channels
                        .iter()
                        .position(|c| c.id == self.selected_channel_id);

                    if let Some(idx) = selected_idx {
                        let ch = &mut self.project.channels[idx];
                        let ch_id = ch.id;
                        let plugin_id = ch.plugin_id.clone();
                        let ch_color = Color32::from_rgb(ch.color[0], ch.color[1], ch.color[2]);

                        // 1. Left Device Title Block
                        egui::Frame::new()
                            .fill(theme::BG_HEADER)
                            .inner_margin(egui::Margin::same(8))
                            .stroke(Stroke::new(1.0_f32, theme::BORDER_DARK))
                            .show(ui, |ui| {
                                let sz = vec2(178.0, (strip_h - 16.0).max(40.0));
                                ui.set_min_size(sz);
                                ui.set_max_size(sz);
                                ui.vertical(|ui| {
                                    ui.horizontal(|ui| {
                                        let (bar, _) =
                                            ui.allocate_exact_size(vec2(8.0, 14.0), Sense::hover());
                                        ui.painter()
                                            .rect_filled(bar, CornerRadius::ZERO, ch_color);
                                        ui.add(
                                            egui::TextEdit::singleline(&mut ch.name)
                                                .desired_width(145.0)
                                                .font(egui::FontId::proportional(12.5)),
                                        );
                                    });

                                    ui.add_space(4.0);
                                    if let Some(reg) = self.registry.find(&plugin_id) {
                                        ui.label(
                                            egui::RichText::new(&reg.metadata.name)
                                                .monospace()
                                                .size(11.0)
                                                .strong()
                                                .color(theme::CREAM),
                                        );
                                        let kind_str = if reg.is_external {
                                            format!("DSPF EXT · v{}", reg.metadata.version)
                                        } else {
                                            format!("BUILT-IN · v{}", reg.metadata.version)
                                        };
                                        ui.label(
                                            egui::RichText::new(kind_str)
                                                .monospace()
                                                .size(9.5)
                                                .color(if reg.is_external {
                                                    theme::AMBER
                                                } else {
                                                    theme::TEXT_DIM
                                                }),
                                        );
                                        ui.label(
                                            egui::RichText::new(&reg.metadata.vendor)
                                                .size(10.0)
                                                .color(theme::TEXT_SUB),
                                        );
                                    }
                                });
                            });

                        // 2. Horizontal Precision Macro Dial Bank (Ableton Device Parameters)
                        let right_scope_reserve = 206.0;
                        let bank_w = (ui.available_width() - right_scope_reserve).max(200.0);

                        egui::Frame::new()
                            .fill(theme::BG_HEADER)
                            .inner_margin(egui::Margin::symmetric(10, 6))
                            .stroke(Stroke::new(1.0_f32, theme::BORDER_DARK))
                            .show(ui, |ui| {
                                let sz = vec2((bank_w - 20.0).max(120.0), (strip_h - 12.0).max(40.0));
                                ui.set_min_size(sz);
                                ui.set_max_size(sz);
                                if let Some(params) = self.param_cache.get(&plugin_id).cloned() {
                                    egui::ScrollArea::horizontal()
                                        .id_salt("device_macro_hscroll")
                                        .show(ui, |ui| {
                                            ui.horizontal(|ui| {
                                                ui.spacing_mut().item_spacing.x = 10.0;
                                                for p in &params {
                                                    let mut val = ch
                                                        .get_param_value(p.id)
                                                        .unwrap_or(p.default_value);

                                                    ui.allocate_ui(vec2(72.0, strip_h - 16.0), |ui| {
                                                        ui.vertical_centered(|ui| {
                                                            ui.spacing_mut().item_spacing.y = 2.0;
                                                            ui.label(
                                                                egui::RichText::new(
                                                                    p.name.to_uppercase(),
                                                                )
                                                                .monospace()
                                                                .size(9.5)
                                                                .color(theme::TEXT_SUB),
                                                            );

                                                            let tip = format!(
                                                                "{}: {:.2} {} (Shift=fine, double-click=reset)",
                                                                p.name, val, p.unit
                                                            );
                                                            if widgets::macro_knob(
                                                                ui,
                                                                &mut val,
                                                                p.min,
                                                                p.max,
                                                                p.default_value,
                                                                44.0,
                                                                ch_color,
                                                                false,
                                                                &tip,
                                                            )
                                                            .changed()
                                                            {
                                                                ch.set_param_value(p.id, val);
                                                                self.engine.send(
                                                                    EngineCommand::SetChannelParam {
                                                                        channel_id: ch_id,
                                                                        param_id: p.id,
                                                                        value: val,
                                                                    },
                                                                );
                                                            }

                                                            let val_txt = if (p.max - p.min) <= 10.0
                                                            {
                                                                format!("{val:.1} {}", p.unit)
                                                            } else {
                                                                format!("{val:.0} {}", p.unit)
                                                            };
                                                            ui.label(
                                                                egui::RichText::new(val_txt.trim())
                                                                    .monospace()
                                                                    .size(10.0)
                                                                    .color(theme::CREAM),
                                                            );
                                                        });
                                                    });
                                                }
                                            });
                                        });
                                }
                            });
                    }

                    // 3. Far-Right Live Audio Oscilloscope
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        egui::Frame::new()
                            .fill(theme::BG_HEADER)
                            .inner_margin(egui::Margin::same(6))
                            .stroke(Stroke::new(1.0_f32, theme::BORDER_DARK))
                            .show(ui, |ui| {
                                ui.vertical(|ui| {
                                    ui.label(
                                        egui::RichText::new("MASTER SCOPE")
                                            .monospace()
                                            .size(9.0)
                                            .color(theme::TEXT_DIM),
                                    );
                                    widgets::waveform_scope(
                                        ui,
                                        &self.scope_buf,
                                        vec2(178.0, (strip_h - 30.0).max(48.0)),
                                    );
                                });
                            });
                    });
                });
            });
    }
}

impl eframe::App for DepecheApp {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        let telem = self.engine.telemetry();
        let is_playing = telem.is_playing();
        let playhead_step = telem.playhead_step();
        let (peak_l, peak_r) = telem.peaks();
        telem.read_scope(&mut self.scope_buf);

        self.peak_l_smooth = peak_l.max(self.peak_l_smooth * 0.85);
        self.peak_r_smooth = peak_r.max(self.peak_r_smooth * 0.85);

        if self.channel_peaks_smooth.len() != self.project.channels.len() {
            self.channel_peaks_smooth
                .resize(self.project.channels.len(), 0.0);
        }
        let mut any_meter_hot = self.peak_l_smooth > 0.004 || self.peak_r_smooth > 0.004;
        for (i, ch) in self.project.channels.iter().enumerate() {
            let raw = telem.channel_peak(ch.id);
            let sm = raw.max(self.channel_peaks_smooth[i] * 0.82);
            self.channel_peaks_smooth[i] = sm;
            if sm > 0.004 {
                any_meter_hot = true;
            }
        }

        // Global shortcuts (when not typing in a text field)
        if !ctx.wants_keyboard_input() {
            if ctx.input(|i| i.key_pressed(egui::Key::Space)) {
                self.engine.send(EngineCommand::SetPlaying(!is_playing));
            }
            if ctx.input(|i| i.key_pressed(egui::Key::Tab)) {
                self.show_browser = !self.show_browser;
            }
        }

        self.handle_qwerty_midi(ctx);

        if is_playing || any_meter_hot || !self.held_qwerty_notes.is_empty() {
            ctx.request_repaint();
        }

        self.show_top_bar(ctx, playhead_step, is_playing);
        self.show_bottom_device_chain(ctx);
        self.show_left_browser(ctx);

        // Central Edge-to-Edge Docked Workspace (Channel Rack + Draggable Grout Divider + Piano Roll)
        egui::CentralPanel::default()
            .frame(
                egui::Frame::new()
                    .fill(theme::BG_PANEL)
                    .inner_margin(egui::Margin::ZERO),
            )
            .show(ctx, |ui| {
                ui.spacing_mut().item_spacing.y = 0.0;

                let available_plugins: Vec<(String, String, bool)> = self
                    .registry
                    .list()
                    .iter()
                    .map(|p| (p.metadata.id.clone(), p.metadata.name.clone(), p.is_external))
                    .collect();

                let total_h = ui.available_height();
                let active_pat_idx = self
                    .project
                    .active_pattern
                    .min(self.project.patterns.len().saturating_sub(1));

                match self.view_mode {
                    ViewMode::RackOnly => {
                        let actions = self.rack_state.show(
                            ui,
                            &mut self.project.channels,
                            &mut self.project.patterns[active_pat_idx],
                            &mut self.project.next_note_id,
                            self.selected_channel_id,
                            playhead_step,
                            is_playing,
                            &self.channel_peaks_smooth,
                            &available_plugins,
                        );
                        self.handle_channel_rack_actions(actions);
                    }
                    ViewMode::RollOnly => {
                        self.render_piano_roll_pane(ui, active_pat_idx, playhead_step, is_playing);
                    }
                    ViewMode::Split => {
                        let rack_h = self
                            .rack_split_height
                            .clamp(125.0, (total_h - 170.0).max(130.0));

                        ui.allocate_ui(vec2(ui.available_width(), rack_h), |ui| {
                            ui.set_max_height(rack_h);
                            let actions = self.rack_state.show(
                                ui,
                                &mut self.project.channels,
                                &mut self.project.patterns[active_pat_idx],
                                &mut self.project.next_note_id,
                                self.selected_channel_id,
                                playhead_step,
                                is_playing,
                                &self.channel_peaks_smooth,
                                &available_plugins,
                            );
                            self.handle_channel_rack_actions(actions);
                        });

                        // 5px Draggable Grout Splitter Bar between Channel Rack and Piano Roll
                        let (split_rect, split_resp) = ui.allocate_exact_size(
                            vec2(ui.available_width(), 5.0),
                            Sense::drag(),
                        );
                        ui.painter().rect_filled(
                            split_rect,
                            CornerRadius::ZERO,
                            if split_resp.hovered() || split_resp.dragged() {
                                theme::AMBER
                            } else {
                                theme::GROUT
                            },
                        );
                        if split_resp.hovered() || split_resp.dragged() {
                            ctx.set_cursor_icon(CursorIcon::ResizeVertical);
                        }
                        if split_resp.dragged() {
                            self.rack_split_height = (self.rack_split_height
                                + split_resp.drag_delta().y)
                                .clamp(125.0, (total_h - 170.0).max(130.0));
                        }

                        self.render_piano_roll_pane(ui, active_pat_idx, playhead_step, is_playing);
                    }
                }
            });
    }
}

impl DepecheApp {
    fn render_piano_roll_pane(
        &mut self,
        ui: &mut egui::Ui,
        active_pat_idx: usize,
        playhead_step: f32,
        is_playing: bool,
    ) {
        let Some(selected_ch) = self
            .project
            .channels
            .iter()
            .find(|c| c.id == self.selected_channel_id)
            .cloned()
        else {
            return;
        };

        let held_notes: Vec<u8> = self.held_qwerty_notes.iter().copied().collect();
        let all_channels = self.project.channels.clone();

        let pr_actions = self.piano_roll.show(
            ui,
            &all_channels,
            &selected_ch,
            &mut self.project.patterns[active_pat_idx],
            &mut self.project.next_note_id,
            playhead_step,
            is_playing,
            &held_notes,
        );

        let mut pat_dirty = false;
        for act in pr_actions {
            match act {
                PianoRollAction::PatternChanged => pat_dirty = true,
                PianoRollAction::SelectChannel(id) => self.selected_channel_id = id,
                PianoRollAction::PreviewNoteOn(note) => {
                    self.engine.send(EngineCommand::PreviewNoteOn {
                        channel_id: selected_ch.id,
                        note,
                        velocity: 0.85,
                    });
                }
                PianoRollAction::PreviewNoteOff(note) => {
                    self.engine.send(EngineCommand::PreviewNoteOff {
                        channel_id: selected_ch.id,
                        note,
                    });
                }
            }
        }
        if pat_dirty {
            self.engine
                .send(EngineCommand::UpdatePattern(self.project.active_pattern().clone()));
        }
    }
}

/// Crisp Ableton Browser row item: single-click or click `+` adds the instrument.
fn browser_item_row(ui: &mut egui::Ui, label: &str, right_tag: &str) -> bool {
    let (rect, resp) = ui.allocate_exact_size(vec2(ui.available_width(), 21.0), Sense::click());
    let p = ui.painter();
    let fill = if resp.hovered() {
        theme::BG_HOVER
    } else {
        theme::BG_WELL
    };
    p.rect(
        rect,
        CornerRadius::same(2),
        fill,
        Stroke::new(1.0_f32, theme::BORDER_DARK),
        StrokeKind::Inside,
    );
    p.text(
        pos2(rect.left() + 7.0, rect.center().y),
        egui::Align2::LEFT_CENTER,
        label,
        egui::FontId::proportional(11.5),
        if resp.hovered() {
            theme::CREAM
        } else {
            theme::TEXT_MAIN
        },
    );
    p.text(
        pos2(rect.right() - 7.0, rect.center().y),
        egui::Align2::RIGHT_CENTER,
        right_tag,
        egui::FontId::monospace(11.0),
        if resp.hovered() {
            theme::AMBER
        } else {
            theme::TEXT_DIM
        },
    );
    resp.on_hover_text("Click to add to Channel Rack").clicked()
}

fn resolve_plugins_dir() -> PathBuf {
    if let Ok(cwd) = std::env::current_dir() {
        let local = cwd.join("plugins");
        if local.exists() {
            return local;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            return parent.join("plugins");
        }
    }
    PathBuf::from("plugins")
}
