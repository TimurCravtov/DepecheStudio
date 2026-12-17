# Ghostnote

A cross-platform (Windows, Linux, macOS) digital audio workstation written in Rust, featuring an FL Studio-inspired Channel Rack step sequencer, an interactive Piano Roll, a real-time CPAL audio engine, and **DSPF** — an open-source C-ABI dynamic plugin format.

## Features

- **Channel Rack (Step Sequencer)**: 16-step and 32-step beat grids with 4-beat grouping, mute/solo, per-channel volume & pan, audition triggers, and 4 switchable patterns.
- **Piano Roll**: Interactive vertical piano keyboard (clickable for live pitch preview), snap quantization (`1/4`, `1/8`, `1/16`, `1/32`), click/drag note creation, move, right-edge resize, right-click delete, live playhead, and a velocity lane.
- **Built-in Instruments**: Procedural analog-style **Kick**, **Snare**, **Metal Hi-Hat**, **Studio Clap**, and an 8-voice polyphonic **SubSynth** (Saw/Square/Triangle/Sine, resonant SVF low-pass filter, detune, ADSR).
- **DSPF Open-Source Plugin Format**: Load third-party instruments compiled as `.dll` / `.so` / `.dylib` / `.dspf` dynamic libraries from the `plugins/` folder. See [`docs/DSPF_SPEC.md`](docs/DSPF_SPEC.md).
- **Save & Load**: Serialize projects to human-readable `.dsp` JSON files.

## Workspace Layout

| Crate | Purpose |
| --- | --- |
| `crates/dspf-api` | Stable C-ABI (`#[repr(C)]`) plugin spec + safe Rust SDK & `export_dspf_plugin!` macro |
| `crates/dspf-host` | Dynamic library loader (`libloading`) and unified plugin registry |
| `crates/plugins-builtin` | Built-in drum & synth instruments implemented against `dspf-api` |
| `crates/engine` | Real-time `cpal` audio engine, lock-free `rtrb` command queue, sequencer, and project model |
| `crates/app` | `eframe`/`egui` desktop DAW interface |
| `crates/example-plugin` | External `cdylib` DSPF plugin (`FM Bell`) proving dynamic loading end-to-end |

## Quick Start

```bash
# Run Ghostnote
cargo run --release
```

Press **Space** to play the built-in starter beat and bassline.

### Loading the Example External Plugin

```bash
# Build the external FM Bell plugin
cargo build --release -p dspf-fm-bell

# Windows (PowerShell)
New-Item -ItemType Directory -Force plugins | Out-Null
Copy-Item target\release\dspf_fm_bell.dll plugins\

# Linux
mkdir -p plugins && cp target/release/libdspf_fm_bell.so plugins/

# macOS
mkdir -p plugins && cp target/release/libdspf_fm_bell.dylib plugins/
```

Then click **Rescan plugins/ Folder** in the right-hand Plugin Inspector and add **FM Bell [DSPF]** from **+ Add Instrument Channel**.

## License

Dual-licensed under MIT or Apache-2.0.
