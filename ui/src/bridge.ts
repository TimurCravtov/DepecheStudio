import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { DEPECHE_EQ_ID, MIXER_INSERTS, SAMPLER_ID, patternLoopSteps } from "./types";

const MOCK_DEVICE = "Browser Preview (WebAudio)";
import type {
  ArrangementClip,
  AudioOutputs,
  BrowserNode,
  ExportOptions,
  InitialState,
  MixerInsert,
  PianoNote,
  PluginDescriptor,
  Project,
  RescanResult,
  Telemetry,
} from "./types";


export interface PluginKey {
  channel_id: number;
  code: string;
  down: boolean;
  repeat: boolean;
}

export const isTauri =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

// ---------------------------------------------------------------------------
// WebAudio sample preview + waveform peaks (works in both Tauri and Browser preview)
// ---------------------------------------------------------------------------
let previewAudioCtx: AudioContext | null = null;
let activeSampleSource: AudioBufferSourceNode | null = null;

function ensureAudioCtx(): AudioContext {
  if (!previewAudioCtx) {
    previewAudioCtx = new AudioContext();
  }
  if (previewAudioCtx.state === "suspended") {
    void previewAudioCtx.resume();
  }
  return previewAudioCtx;
}

/** Min/max envelope of a sound, normalized to -1..1, ready to draw. */
export interface WavePeaks {
  min: Float32Array;
  max: Float32Array;
  duration: number;
}

const PEAK_BUCKETS = 256;

function computePeaks(buf: AudioBuffer, buckets = PEAK_BUCKETS): WavePeaks {
  const min = new Float32Array(buckets);
  const max = new Float32Array(buckets);
  const channels = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  const len = buf.length;
  let absMax = 0;
  for (let b = 0; b < buckets; b++) {
    const from = Math.floor((b / buckets) * len);
    const to = Math.max(from + 1, Math.floor(((b + 1) / buckets) * len));
    let lo = 0;
    let hi = 0;
    for (const data of channels) {
      for (let i = from; i < to && i < len; i++) {
        const v = data[i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    min[b] = lo;
    max[b] = hi;
    absMax = Math.max(absMax, -lo, hi);
  }
  if (absMax > 1e-4) {
    const k = 1 / absMax;
    for (let b = 0; b < buckets; b++) {
      min[b] *= k;
      max[b] *= k;
    }
  }
  return { min, max, duration: buf.duration };
}

// Decoded files are kept in a small LRU so audition after selection is instant.
const decodedCache = new Map<string, Promise<AudioBuffer>>();
const DECODED_CACHE_LIMIT = 24;

function decodeSampleFile(filePath: string): Promise<AudioBuffer> {
  const hit = decodedCache.get(filePath);
  if (hit) {
    decodedCache.delete(filePath);
    decodedCache.set(filePath, hit);
    return hit;
  }
  const job = (async () => {
    const b64 = await invoke<string>("read_audio_file_base64", { path: filePath });
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return ensureAudioCtx().decodeAudioData(bytes.buffer);
  })();
  job.catch(() => decodedCache.delete(filePath));
  decodedCache.set(filePath, job);
  while (decodedCache.size > DECODED_CACHE_LIMIT) {
    const oldest = decodedCache.keys().next().value;
    if (oldest === undefined) break;
    decodedCache.delete(oldest);
  }
  return job;
}

// Peak extraction runs a few at a time so a big sample folder doesn't flood IPC.
const peakCache = new Map<string, Promise<WavePeaks>>();
const PEAK_CONCURRENCY = 3;
let peakJobsRunning = 0;
const peakQueue: (() => void)[] = [];

function schedulePeakJob<T>(job: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      peakJobsRunning++;
      job()
        .then(resolve, reject)
        .finally(() => {
          peakJobsRunning--;
          peakQueue.shift()?.();
        });
    };
    if (peakJobsRunning < PEAK_CONCURRENCY) run();
    else peakQueue.push(run);
  });
}

function cachedPeaks(key: string, make: () => Promise<WavePeaks>): Promise<WavePeaks> {
  const hit = peakCache.get(key);
  if (hit) return hit;
  const job = schedulePeakJob(make);
  job.catch(() => peakCache.delete(key));
  peakCache.set(key, job);
  return job;
}

/** Real waveform of an audio file on disk. */
export function getSamplePeaks(filePath: string): Promise<WavePeaks> {
  if (!isTauri) {
    // No filesystem in browser preview: show the synth stand-in we audition instead.
    return getSynthPeaks(filePath);
  }
  return cachedPeaks(`file:${filePath}`, async () => computePeaks(await decodeSampleFile(filePath)));
}

/** Waveform of a built-in preview sound, rendered offline through the same voice we audition. */
export function getSynthPeaks(kindOrName: string, midi = 60): Promise<WavePeaks> {
  return cachedPeaks(`synth:${kindOrName.toLowerCase()}:${midi}`, async () => {
    const sampleRate = 22050;
    const ctx = new OfflineAudioContext(1, Math.ceil(sampleRate * 0.4), sampleRate);
    const length = playSynthVoice(ctx, kindOrName, midi);
    const rendered = await ctx.startRendering();
    // Trim the silent tail so the shape fills the preview.
    const trimmed = new AudioBuffer({
      length: Math.min(rendered.length, Math.ceil(length * sampleRate)),
      numberOfChannels: 1,
      sampleRate,
    });
    trimmed.copyToChannel(rendered.getChannelData(0).subarray(0, trimmed.length), 0);
    return computePeaks(trimmed);
  });
}

export interface PreviewHandle {
  /** Seconds of audio that will play. */
  duration: number;
  /** AudioContext time the sound started at. */
  startedAt: number;
  context: AudioContext;
}

export async function auditionLocalSample(filePath: string): Promise<PreviewHandle> {
  if (!isTauri) {
    return auditionSynthPreview(filePath);
  }
  const decoded = await decodeSampleFile(filePath);
  const ctx = ensureAudioCtx();
  if (activeSampleSource) {
    try {
      activeSampleSource.stop();
    } catch {
      // ignore
    }
  }
  const src = ctx.createBufferSource();
  src.buffer = decoded;
  const gain = ctx.createGain();
  gain.gain.value = 0.85;
  src.connect(gain);
  gain.connect(ctx.destination);
  const startedAt = ctx.currentTime;
  src.start(startedAt);
  activeSampleSource = src;
  return { duration: decoded.duration, startedAt, context: ctx };
}

/**
 * Builds one preview voice on any audio context and returns its length in seconds.
 * Shared by live audition and offline waveform rendering so both match.
 */
function playSynthVoice(ctx: BaseAudioContext, kindOrName: string, midi: number): number {
  const now = ctx.currentTime;
  const lower = kindOrName.toLowerCase();

  if (lower.includes("kick")) {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.frequency.setValueAtTime(160, now);
    osc.frequency.exponentialRampToValueAtTime(46, now + 0.12);
    g.gain.setValueAtTime(0.65, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
    osc.connect(g).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.3);
    return 0.3;
  }

  if (lower.includes("hat") || lower.includes("clap") || lower.includes("snare")) {
    const dur = lower.includes("hat") ? 0.08 : 0.18;
    const len = Math.floor(ctx.sampleRate * dur);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (len * 0.28));
    }
    const noise = ctx.createBufferSource();
    noise.buffer = buf;
    const filter = ctx.createBiquadFilter();
    filter.type = lower.includes("hat") ? "highpass" : "bandpass";
    filter.frequency.value = Math.min(lower.includes("hat") ? 7200 : 1800, ctx.sampleRate * 0.45);
    const g = ctx.createGain();
    g.gain.value = 0.45;
    noise.connect(filter).connect(g).connect(ctx.destination);
    noise.start(now);
    return dur;
  }

  const freq = 440 * Math.pow(2, (midi - 69) / 12);
  const osc = ctx.createOscillator();
  const filter = ctx.createBiquadFilter();
  const g = ctx.createGain();
  osc.type = lower.includes("lead") ? "square" : "sawtooth";
  osc.frequency.setValueAtTime(freq, now);
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(2400, now);
  filter.frequency.exponentialRampToValueAtTime(520, now + 0.25);
  g.gain.setValueAtTime(0.25, now);
  g.gain.exponentialRampToValueAtTime(0.001, now + 0.32);
  osc.connect(filter).connect(g).connect(ctx.destination);
  osc.start(now);
  osc.stop(now + 0.35);
  return 0.35;
}

export function auditionSynthPreview(kindOrName: string, midi = 60): PreviewHandle {
  const ctx = ensureAudioCtx();
  const startedAt = ctx.currentTime;
  const duration = playSynthVoice(ctx, kindOrName, midi);
  return { duration, startedAt, context: ctx };
}

// ---------------------------------------------------------------------------
// Browser-only mock backend (so `npm run dev` previews the full DAW in Chrome)
// ---------------------------------------------------------------------------
const MOCK_PLUGINS: PluginDescriptor[] = [
  {
    id: "org.depeche.kick",
    name: "Analog Kick",
    vendor: "Ghostnote",
    version: "0.1.0",
    category: "Instrument",
    format: "builtin",
    is_external: false,
    loadable: true,
    path: null,
    params: [
      { id: 0, name: "Pitch", unit: "Hz", min: 30, max: 110, default_value: 48 },
      { id: 1, name: "Sweep", unit: "Hz", min: 40, max: 400, default_value: 175 },
      { id: 2, name: "Decay", unit: "ms", min: 60, max: 800, default_value: 260 },
      { id: 3, name: "Drive", unit: "%", min: 0, max: 100, default_value: 28 },
    ],
  },
  {
    id: "org.depeche.snare",
    name: "Studio Snare",
    vendor: "Ghostnote",
    version: "0.1.0",
    category: "Instrument",
    format: "builtin",
    is_external: false,
    loadable: true,
    path: null,
    params: [
      { id: 0, name: "Tone", unit: "Hz", min: 110, max: 320, default_value: 185 },
      { id: 1, name: "Snappy", unit: "%", min: 0, max: 100, default_value: 75 },
      { id: 2, name: "Decay", unit: "ms", min: 50, max: 450, default_value: 165 },
      { id: 3, name: "Drive", unit: "%", min: 0, max: 100, default_value: 22 },
    ],
  },
  {
    id: "org.depeche.hihat",
    name: "Metal Hi-Hat",
    vendor: "Ghostnote",
    version: "0.1.0",
    category: "Instrument",
    format: "builtin",
    is_external: false,
    loadable: true,
    path: null,
    params: [
      { id: 0, name: "Decay", unit: "ms", min: 15, max: 450, default_value: 48 },
      { id: 1, name: "Brightness", unit: "%", min: 0, max: 100, default_value: 72 },
      { id: 2, name: "Metal", unit: "%", min: 0, max: 100, default_value: 48 },
    ],
  },
  {
    id: "org.depeche.clap",
    name: "Studio Clap",
    vendor: "Ghostnote",
    version: "0.1.0",
    category: "Instrument",
    format: "builtin",
    is_external: false,
    loadable: true,
    path: null,
    params: [
      { id: 0, name: "Decay", unit: "ms", min: 40, max: 450, default_value: 175 },
      { id: 1, name: "Spread", unit: "ms", min: 3, max: 35, default_value: 10 },
      { id: 2, name: "Tone", unit: "%", min: 0, max: 100, default_value: 58 },
    ],
  },
  {
    id: "org.depeche.sub-synth",
    name: "SubSynth",
    vendor: "Ghostnote",
    version: "0.1.0",
    category: "Instrument",
    format: "builtin",
    is_external: false,
    loadable: true,
    path: null,
    params: [
      { id: 0, name: "Wave", unit: "", min: 0, max: 3, default_value: 0 },
      { id: 1, name: "Cutoff", unit: "Hz", min: 80, max: 14000, default_value: 1100 },
      { id: 2, name: "Resonance", unit: "%", min: 0, max: 95, default_value: 34 },
      { id: 3, name: "Detune", unit: "ct", min: 0, max: 35, default_value: 6 },
      { id: 4, name: "Attack", unit: "ms", min: 1, max: 1000, default_value: 4 },
      { id: 5, name: "Decay", unit: "ms", min: 10, max: 1500, default_value: 190 },
      { id: 6, name: "Sustain", unit: "%", min: 0, max: 100, default_value: 45 },
      { id: 7, name: "Release", unit: "ms", min: 10, max: 2000, default_value: 110 },
    ],
  },
  {
    id: "org.depeche.example.fm-bell",
    name: "FM Bell",
    vendor: "Ghostnote Examples",
    version: "0.1.0",
    category: "Instrument",
    format: "dspf",
    is_external: true,
    loadable: true,
    path: "plugins/dspf_fm_bell.dll",
    params: [
      { id: 0, name: "Ratio", unit: "x", min: 0.5, max: 8.0, default_value: 2.0 },
      { id: 1, name: "FM Index", unit: "", min: 0, max: 12, default_value: 3.5 },
      { id: 2, name: "Decay", unit: "ms", min: 50, max: 2000, default_value: 650 },
      { id: 3, name: "Brightness", unit: "%", min: 0, max: 100, default_value: 60 },
    ],
  },
  {
    id: SAMPLER_ID,
    name: "Sampler",
    vendor: "Ghostnote",
    version: "0.1.0",
    category: "Instrument",
    format: "builtin",
    is_external: false,
    loadable: false,
    path: null,
    params: [
      { id: 0, name: "Gain", unit: "dB", min: -24, max: 12, default_value: 0 },
      { id: 1, name: "Root", unit: "note", min: 24, max: 96, default_value: 60 },
      { id: 2, name: "Attack", unit: "ms", min: 0, max: 200, default_value: 1 },
      { id: 3, name: "Release", unit: "ms", min: 5, max: 2000, default_value: 80 },
      { id: 4, name: "One-shot", unit: "", min: 0, max: 1, default_value: 1 },
    ],
  },
  {
    id: DEPECHE_EQ_ID,
    name: "Depeche Equalizer",
    vendor: "Ghostnote",
    version: "1.0.0",
    category: "Effect",
    format: "builtin",
    is_external: false,
    loadable: true,
    path: null,
    params: [
      ...[45, 125, 320, 800, 2000, 5500, 12000].flatMap((f, i) => [
        { id: i * 5 + 0, name: `Band ${i + 1} Freq`, unit: "Hz", min: 20, max: 20000, default_value: f },
        { id: i * 5 + 1, name: `Band ${i + 1} Gain`, unit: "dB", min: -18, max: 18, default_value: 0 },
        { id: i * 5 + 2, name: `Band ${i + 1} Q`, unit: "", min: 0.2, max: 12, default_value: i === 0 || i === 6 ? 0.71 : 1.2 },
        { id: i * 5 + 3, name: `Band ${i + 1} Type`, unit: "", min: 0, max: 7, default_value: i === 0 ? 5 : i === 6 ? 7 : 6 },
        { id: i * 5 + 4, name: `Band ${i + 1} Order`, unit: "", min: 0, max: 3, default_value: 0 },
      ]),
      { id: 35, name: "Main Level", unit: "dB", min: -18, max: 18, default_value: 0 },
    ],
  },
];

/** Mirrors the default synths from `npm run fetch-plugins`. */
const MOCK_DISCOVERED_VST: PluginDescriptor[] = [
  {
    id: "ext.vst3.dexed",
    name: "Dexed",
    vendor: "VST3",
    version: "detected",
    category: "VST Plugin",
    format: "vst3",
    is_external: true,
    loadable: true,
    path: "plugins/vst3/Dexed.vst3",
    params: [],
  },
  {
    id: "ext.vst3.jc303",
    name: "JC303",
    vendor: "VST3",
    version: "detected",
    category: "VST Plugin",
    format: "vst3",
    is_external: true,
    loadable: true,
    path: "plugins/vst3/JC303.vst3",
    params: [],
  },
  {
    id: "ext.vst3.moniquemonosynth",
    name: "Monique Monosynth",
    vendor: "VST3",
    version: "detected",
    category: "VST Plugin",
    format: "vst3",
    is_external: true,
    loadable: true,
    path: "plugins/vst3/MoniqueMonosynth.vst3",
    params: [],
  },
  {
    id: "ext.vst2.string-machine-vst",
    name: "String Machine",
    vendor: "VST2",
    version: "detected",
    category: "VST Plugin",
    format: "vst2",
    is_external: true,
    loadable: true,
    path: "plugins/vst2/string-machine-vst.dll",
    params: [],
  },
  {
    id: "ext.vst3.surge-xt",
    name: "Surge XT",
    vendor: "VST3",
    version: "detected",
    category: "VST Plugin",
    format: "vst3",
    is_external: true,
    loadable: true,
    path: "plugins/vst3/Surge XT.vst3",
    params: [],
  },
];

function makeSteps(activeIndices: number[], velMap?: Record<number, number>): { active: boolean; velocity: number; note: number }[] {
  return Array.from({ length: 16 }, (_, i) => ({
    active: activeIndices.includes(i),
    velocity: velMap?.[i] ?? 0.85,
    note: 60,
  }));
}

/** Mirrors the backend's Project::normalize: inserts exist, old channels get routed 1, 2, 3… */
function normalizeMockProject(p: Project): Project {
  if (!p.mixer || p.mixer.length === 0) {
    p.channels.forEach((c, i) => {
      if (c.mixer_track == null && i < MIXER_INSERTS) c.mixer_track = i + 1;
    });
  }
  p.arrangement = p.arrangement?.length ? p.arrangement : [
    { id: 1, track: 0, bar: 0, pattern: 0, length_bars: 2, muted: false },
    { id: 2, track: 0, bar: 2, pattern: 0, length_bars: 2, muted: false },
    { id: 3, track: 1, bar: 4, pattern: 1, length_bars: 2, muted: false },
  ];
  p.muted_tracks = p.muted_tracks ?? [];
  p.mixer = p.mixer ?? [];
  while (p.mixer.length < MIXER_INSERTS) p.mixer.push({ volume: 1, pan: 0, muted: false, solo: false });
  for (const c of p.channels) {
    if (c.mixer_track === undefined) c.mixer_track = null;
    if (c.mixer_track != null && (c.mixer_track < 1 || c.mixer_track > MIXER_INSERTS)) c.mixer_track = null;
  }
  return p;
}

function freeMixerTrack(p: Project): number | null {
  for (let t = 1; t <= MIXER_INSERTS; t++) {
    if (!p.channels.some((c) => c.mixer_track === t)) return t;
  }
  return null;
}

function makeStarterMockProject(): Project {
  return normalizeMockProject({
    name: "Untitled Beat",
    bpm: 122,
    swing: 0,
    master_volume: 0.85,
    metronome: false,
    active_pattern: 0,
    next_channel_id: 7,
    next_note_id: 20,
    mixer: [],
    arrangement: [],
    muted_tracks: [],
    channels: [
      {
        id: 1,
        name: "Kick",
        plugin_id: "org.depeche.kick",
        color: [198, 93, 71],
        volume: 0.95,
        pan: 0,
        muted: false,
        solo: false,
        mixer_track: null,
        param_values: [[0, 48], [1, 175], [2, 260], [3, 28]],
      },
      {
        id: 2,
        name: "Snare",
        plugin_id: "org.depeche.snare",
        color: [204, 152, 68],
        volume: 0.82,
        pan: 0,
        muted: false,
        solo: false,
        mixer_track: null,
        param_values: [[0, 185], [1, 75], [2, 165], [3, 22]],
      },
      {
        id: 3,
        name: "Closed Hat",
        plugin_id: "org.depeche.hihat",
        color: [122, 162, 142],
        volume: 0.72,
        pan: -0.18,
        muted: false,
        solo: false,
        mixer_track: null,
        param_values: [[0, 48], [1, 72], [2, 48]],
      },
      {
        id: 4,
        name: "Clap",
        plugin_id: "org.depeche.clap",
        color: [176, 126, 152],
        volume: 0.72,
        pan: 0.16,
        muted: false,
        solo: false,
        mixer_track: null,
        param_values: [[0, 175], [1, 10], [2, 58]],
      },
      {
        id: 5,
        name: "Bass Synth",
        plugin_id: "org.depeche.sub-synth",
        color: [98, 144, 186],
        volume: 0.78,
        pan: 0,
        muted: false,
        solo: false,
        mixer_track: null,
        param_values: [
          [0, 0], [1, 1100], [2, 34], [3, 6],
          [4, 4], [5, 190], [6, 45], [7, 110],
        ],
      },
      {
        id: 6,
        name: "Lead Synth",
        plugin_id: "org.depeche.sub-synth",
        color: [145, 168, 92],
        volume: 0.65,
        pan: 0.12,
        muted: false,
        solo: false,
        mixer_track: null,
        param_values: [
          [0, 1], [1, 3600], [2, 18], [3, 10],
          [4, 12], [5, 240], [6, 55], [7, 260],
        ],
      },
    ],
    patterns: [
      {
        name: "Pattern 1",
        num_steps: 16,
        tracks: [
          { channel_id: 1, steps: makeSteps([0, 4, 8, 12]), notes: [] },
          { channel_id: 2, steps: makeSteps([4, 12]), notes: [] },
          { channel_id: 3, steps: makeSteps([0, 2, 4, 6, 8, 10, 12, 14, 15]), notes: [] },
          { channel_id: 4, steps: makeSteps([12]), notes: [] },
          {
            channel_id: 5,
            steps: makeSteps([]),
            notes: [
              { id: 1, pitch: 45, start_step: 0, duration_steps: 1.5, velocity: 0.9 },
              { id: 2, pitch: 45, start_step: 2, duration_steps: 1.0, velocity: 0.78 },
              { id: 3, pitch: 48, start_step: 4, duration_steps: 1.5, velocity: 0.85 },
              { id: 4, pitch: 45, start_step: 6, duration_steps: 1.5, velocity: 0.82 },
              { id: 5, pitch: 41, start_step: 8, duration_steps: 1.5, velocity: 0.9 },
              { id: 6, pitch: 41, start_step: 10, duration_steps: 1.0, velocity: 0.75 },
              { id: 7, pitch: 43, start_step: 12, duration_steps: 1.5, velocity: 0.88 },
              { id: 8, pitch: 45, start_step: 14, duration_steps: 1.5, velocity: 0.82 },
            ],
          },
          {
            channel_id: 6,
            steps: makeSteps([]),
            notes: [
              { id: 9, pitch: 69, start_step: 0, duration_steps: 2.0, velocity: 0.75 },
              { id: 10, pitch: 72, start_step: 3, duration_steps: 1.5, velocity: 0.72 },
              { id: 11, pitch: 76, start_step: 6, duration_steps: 2.0, velocity: 0.8 },
              { id: 12, pitch: 74, start_step: 10, duration_steps: 2.0, velocity: 0.74 },
              { id: 13, pitch: 72, start_step: 13, duration_steps: 2.5, velocity: 0.78 },
            ],
          },
        ],
      },
      { name: "Pattern 2", num_steps: 16, tracks: [] },
      { name: "Pattern 3", num_steps: 16, tracks: [] },
      { name: "Pattern 4", num_steps: 16, tracks: [] },
    ],
  });
}

let mockProject = makeStarterMockProject();
let mockPlaying = false;
let mockSongMode = false;
/** Song length in steps: the end of the last audible clip. */
function mockSongLength(): number {
  return mockProject.arrangement
    .filter((c) => !c.muted && !mockProject.muted_tracks.includes(c.track))
    .reduce((m, c) => Math.max(m, (c.bar + c.length_bars) * 16), 0);
}
let mockPlayhead = 0;
let mockLastStep = -1;

// ---------------------------------------------------------------------------
// Unified DAW Bridge API
// ---------------------------------------------------------------------------
export const dawBridge = {
  async getInitialState(): Promise<InitialState> {
    if (isTauri) {
      return invoke<InitialState>("get_initial_state");
    }
    return {
      project: structuredClone(mockProject),
      plugins: MOCK_PLUGINS,
      discovered_vst: MOCK_DISCOVERED_VST,
      device_name: MOCK_DEVICE,
      sample_rate: 48000,
      plugins_dir: "plugins/",
      sample_trees: [
        {
          name: "Factory Packs (Preview)",
          path: "/factory",
          kind: "folder",
          extension: null,
          children: [
            {
              name: "Drums",
              path: "/factory/drums",
              kind: "folder",
              extension: null,
              children: [
                { name: "808_Kick_Punch.wav", path: "kick", kind: "audio", extension: "wav", children: [] },
                { name: "Tight_Snare_01.wav", path: "snare", kind: "audio", extension: "wav", children: [] },
                { name: "Crispy_Hat_Closed.wav", path: "hat", kind: "audio", extension: "wav", children: [] },
                { name: "Studio_Clap_Wide.wav", path: "clap", kind: "audio", extension: "wav", children: [] },
              ],
            },
            {
              name: "Synths",
              path: "/factory/synths",
              kind: "folder",
              extension: null,
              children: [
                { name: "Analog_Bass_A2.wav", path: "bass", kind: "audio", extension: "wav", children: [] },
                { name: "Pluck_Lead_C5.wav", path: "lead", kind: "audio", extension: "wav", children: [] },
              ],
            },
          ],
        },
      ],
    };
  },

  /** Note keys typed while a plugin's own window has focus (desktop app only). */
  onPluginKey(cb: (key: PluginKey) => void): () => void {
    if (!isTauri) return () => {};
    let unlisten: UnlistenFn | null = null;
    let active = true;
    void listen<PluginKey>("plugin-key", (ev) => {
      if (active) cb(ev.payload);
    }).then((fn) => {
      if (!active) fn();
      else unlisten = fn;
    });
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  },

  subscribeTelemetry(cb: (t: Telemetry) => void): () => void {
    if (isTauri) {
      let unlisten: UnlistenFn | null = null;
      let active = true;
      void listen<Telemetry>("daw-telemetry", (ev) => {
        if (active) cb(ev.payload);
      }).then((fn) => {
        if (!active) fn();
        else unlisten = fn;
      });
      return () => {
        active = false;
        if (unlisten) unlisten();
      };
    }

    // Browser preview loop with lightweight WebAudio playback
    let lastTime = performance.now();
    const timer = window.setInterval(() => {
      const now = performance.now();
      const dt = (now - lastTime) / 1000;
      lastTime = now;
      let pat = mockProject.patterns[mockProject.active_pattern] ?? mockProject.patterns[0];
      let numSteps = patternLoopSteps(pat);
      let localStep: number | null = null;
      if (mockSongMode) {
        numSteps = mockSongLength();
      }

      if (mockPlaying && numSteps > 0) {
        const stepsPerSec = (mockProject.bpm / 60) * 4;
        mockPlayhead = (mockPlayhead + dt * stepsPerSec) % numSteps;
        const curStep = Math.floor(mockPlayhead);
        if (mockSongMode) {
          // The clip under the playhead decides which pattern (and step) sounds.
          const bar = mockPlayhead / 16;
          const clip = mockProject.arrangement.find(
            (c) => !c.muted && !mockProject.muted_tracks.includes(c.track) && bar >= c.bar && bar < c.bar + c.length_bars
          );
          if (clip) {
            pat = mockProject.patterns[clip.pattern];
            localStep = Math.floor((mockPlayhead - clip.bar * 16) % patternLoopSteps(pat));
          }
        } else {
          localStep = curStep;
        }
        if (curStep !== mockLastStep) {
          mockLastStep = curStep;
          for (const ch of mockProject.channels) {
            if (ch.muted || localStep === null || !pat) continue;
            const tr = pat.tracks.find((t) => t.channel_id === ch.id);
            if (tr?.steps[localStep]?.active) {
              auditionSynthPreview(ch.name, tr.steps[localStep].note);
            }
          }
        }
      }

      const phase = now * 0.012;
      const level = mockPlaying ? 0.45 + 0.35 * Math.abs(Math.sin(phase * 1.4)) : 0;
      const scope = Array.from({ length: 128 }, (_, i) =>
        mockPlaying
          ? Math.sin(i * 0.25 + phase) * level * 0.6 + Math.sin(i * 0.52 - phase) * 0.15
          : 0
      );

      const spectrum = Array.from({ length: 64 }, (_, i) => {
        if (!mockPlaying) return 0;
        const f = i / 64;
        const bass = Math.exp(-Math.pow((f - 0.14) * 7, 2)) * level * 0.85;
        const mid = Math.exp(-Math.pow((f - 0.48) * 5, 2)) * level * 0.52;
        const hi = Math.exp(-Math.pow((f - 0.82) * 8, 2)) * level * 0.36;
        return Math.min(1, bass + mid + hi + Math.abs(Math.sin(phase * 0.9 + i * 0.7)) * 0.08 * level);
      });

      cb({
        playhead_step: mockPlayhead,
        is_playing: mockPlaying,
        song_mode: mockSongMode,
        peak_left: level,
        peak_right: level * 0.94,
        sample_rate: 48000,
        device_name: MOCK_DEVICE,
        scope,
        spectrum,
        channel_peaks: mockProject.channels.map((c) => [
          c.id,
          mockPlaying && !c.muted ? level * c.volume * 0.9 : 0,
        ]),
        insert_peaks: mockProject.mixer.map((ins, i) => {
          if (!mockPlaying || ins.muted) return 0;
          const feeding = mockProject.channels.filter((c) => c.mixer_track === i + 1 && !c.muted);
          return feeding.length ? Math.min(1, level * ins.volume * Math.max(...feeding.map((c) => c.volume)) * 0.9) : 0;
        }),
      });
    }, 24);
    return () => window.clearInterval(timer);
  },

  /** Stores the playlist; in song mode the engine plays it. */
  async setArrangement(arrangement: ArrangementClip[], mutedTracks: number[]) {
    if (isTauri) return invoke<void>("set_arrangement", { arrangement, mutedTracks });
    mockProject.arrangement = arrangement;
    mockProject.muted_tracks = mutedTracks;
  },

  async setSongMode(song: boolean) {
    if (isTauri) return invoke<void>("set_song_mode", { song });
    if (song !== mockSongMode) mockPlayhead = 0;
    mockSongMode = song;
  },

  /** Moves the playhead, in steps (a song position in song mode). */
  async setPosition(step: number) {
    if (isTauri) return invoke<void>("set_position", { step });
    const len = mockSongMode ? mockSongLength() : 16;
    mockPlayhead = len > 0 ? Math.max(0, step) % len : 0;
    mockLastStep = -1;
  },

  /** Asks where to save, then renders in the background. Resolves to the path, or null if cancelled. */
  async exportSong(options: ExportOptions): Promise<string | null> {
    if (isTauri) return invoke<string | null>("export_song", { options });
    throw new Error("Export runs in the desktop app (npm run tauri:dev), not the browser preview");
  },

  async cancelExport() {
    if (isTauri) return invoke<void>("cancel_export");
  },

  /** Export progress (0..1), then done or failed. */
  onExportEvents(handlers: {
    progress: (p: number) => void;
    done: (r: { path: string; seconds: number }) => void;
    failed: (error: string) => void;
  }): () => void {
    if (!isTauri) return () => {};
    const stops: UnlistenFn[] = [];
    let active = true;
    const add = <T,>(name: string, cb: (payload: T) => void) =>
      void listen<T>(name, (ev) => {
        if (active) cb(ev.payload);
      }).then((fn) => (active ? stops.push(fn) : fn()));
    add<number>("export-progress", handlers.progress);
    add<{ path: string; seconds: number }>("export-done", handlers.done);
    add<string>("export-failed", handlers.failed);
    return () => {
      active = false;
      stops.forEach((fn) => fn());
    };
  },

  async setPlaying(playing: boolean) {
    if (isTauri) return invoke<void>("set_playing", { playing });
    mockPlaying = playing;
    if (!playing) mockLastStep = -1;
  },

  async stopPlayback() {
    if (isTauri) return invoke<void>("stop_playback");
    mockPlaying = false;
    mockPlayhead = 0;
    mockLastStep = -1;
  },

  async setBpm(bpm: number): Promise<number> {
    if (isTauri) return invoke<number>("set_bpm", { bpm });
    mockProject.bpm = Math.min(260, Math.max(40, bpm));
    return mockProject.bpm;
  },

  async setSwing(swing: number): Promise<number> {
    if (isTauri) return invoke<number>("set_swing", { swing });
    mockProject.swing = Math.min(0.45, Math.max(0, swing));
    return mockProject.swing;
  },

  async setMasterVolume(volume: number): Promise<number> {
    if (isTauri) return invoke<number>("set_master_volume", { volume });
    mockProject.master_volume = Math.min(1.5, Math.max(0, volume));
    return mockProject.master_volume;
  },

  async setMetronome(enabled: boolean): Promise<boolean> {
    if (isTauri) return invoke<boolean>("set_metronome", { enabled });
    mockProject.metronome = enabled;
    return enabled;
  },

  async selectPattern(index: number): Promise<Project> {
    if (isTauri) return invoke<Project>("select_pattern", { index });
    mockProject.active_pattern = index;
    return structuredClone(mockProject);
  },

  async cloneActivePattern(): Promise<Project> {
    if (isTauri) return invoke<Project>("clone_active_pattern");
    const cloned = structuredClone(mockProject.patterns[mockProject.active_pattern]);
    cloned.name = `Pattern ${mockProject.patterns.length + 1}`;
    mockProject.patterns.push(cloned);
    mockProject.active_pattern = mockProject.patterns.length - 1;
    return structuredClone(mockProject);
  },

  async setPatternSteps(numSteps: number): Promise<Project> {
    if (isTauri) return invoke<Project>("set_pattern_steps", { numSteps });
    const pat = mockProject.patterns[mockProject.active_pattern];
    pat.num_steps = numSteps;
    for (const t of pat.tracks) {
      while (t.steps.length < numSteps) t.steps.push({ active: false, velocity: 0.85, note: 60 });
      t.steps.length = numSteps;
    }
    return structuredClone(mockProject);
  },

  async clearActivePattern(): Promise<Project> {
    if (isTauri) return invoke<Project>("clear_active_pattern");
    const pat = mockProject.patterns[mockProject.active_pattern];
    for (const t of pat.tracks) {
      t.steps.forEach((s) => (s.active = false));
      t.notes = [];
    }
    return structuredClone(mockProject);
  },

  async addChannel(pluginId: string, customName?: string): Promise<Project> {
    if (isTauri) return invoke<Project>("add_channel", { pluginId, customName: customName ?? null });
    if (pluginId.startsWith("ext.")) {
      throw new Error("VST plugins load in the desktop app (npm run tauri:dev), not the browser preview");
    }
    const plug = MOCK_PLUGINS.find((p) => p.id === pluginId);
    if (!plug) throw new Error(`Plugin '${pluginId}' requires VST2/VST3 Phase 2 loader.`);
    const id = mockProject.next_channel_id++;
    const colors: [number, number, number][] = [
      [224, 106, 78], [232, 166, 62], [104, 184, 146], [186, 124, 158],
      [98, 168, 212], [158, 188, 84], [214, 134, 82], [148, 142, 198],
    ];
    mockProject.channels.push({
      id,
      name: customName ?? plug.name,
      plugin_id: pluginId,
      color: colors[id % colors.length],
      volume: 0.82,
      pan: 0,
      muted: false,
      solo: false,
      param_values: plug.params.map((p) => [p.id, p.default_value]),
      mixer_track: freeMixerTrack(mockProject),
    });
    for (const p of mockProject.patterns) {
      p.tracks.push({
        channel_id: id,
        steps: Array.from({ length: p.num_steps }, () => ({ active: false, velocity: 0.85, note: 60 })),
        notes: [],
      });
    }
    return structuredClone(mockProject);
  },

  async addSampleChannel(path: string, customName?: string): Promise<Project> {
    if (isTauri) return invoke<Project>("add_sample_channel", { path, customName: customName ?? null });
    const plug = MOCK_PLUGINS.find((p) => p.id === SAMPLER_ID)!;
    const id = mockProject.next_channel_id++;
    const name = customName ?? (path.split(/[\\/]/).pop() ?? "Sample").replace(/\.[^.]+$/, "").replace(/_/g, " ");
    mockProject.channels.push({
      id,
      name,
      plugin_id: SAMPLER_ID,
      color: [148, 142, 198],
      volume: 0.82,
      pan: 0,
      muted: false,
      solo: false,
      param_values: plug.params.map((p) => [p.id, p.default_value]),
      mixer_track: freeMixerTrack(mockProject),
      sample_path: path,
    });
    for (const pat of mockProject.patterns) {
      pat.tracks.push({
        channel_id: id,
        steps: Array.from({ length: pat.num_steps }, () => ({ active: false, velocity: 0.85, note: 60 })),
        notes: [],
      });
    }
    return structuredClone(mockProject);
  },

  async dropSampleToArrangement(
    path: string,
    customName: string | undefined,
    track: number,
    bar: number
  ): Promise<Project> {
    if (isTauri) return invoke<Project>("drop_sample_to_arrangement", { path, customName, track, bar });
    const cleanName = (customName ?? path.split(/[\\/]/).pop() ?? "Sample")
      .replace(/\.[^.]+$/, "")
      .replace(/_/g, " ");
    let ch = mockProject.channels.find((c) => c.sample_path === path);
    if (!ch) {
      await dawBridge.addSampleChannel(path, cleanName);
      ch = mockProject.channels[mockProject.channels.length - 1];
    }
    let patIdx = mockProject.patterns.findIndex((p) => p.name === cleanName);
    if (patIdx < 0) {
      const noteId = mockProject.next_note_id++;
      mockProject.patterns.push({
        name: cleanName,
        num_steps: 16,
        tracks: mockProject.channels.map((c) => ({
          channel_id: c.id,
          steps: Array.from({ length: 16 }, () => ({ active: false, velocity: 0.85, note: 60 })),
          notes: c.id === ch!.id ? [{ id: noteId, pitch: 60, start_step: 0, duration_steps: 4, velocity: 0.9 }] : [],
        })),
      });
      patIdx = mockProject.patterns.length - 1;
    }
    const clipId = Math.max(0, ...mockProject.arrangement.map((c) => c.id)) + 1;
    mockProject.arrangement.push({
      id: clipId,
      track,
      bar: Math.max(0, bar),
      pattern: patIdx,
      length_bars: 1,
      muted: false,
    });
    return structuredClone(mockProject);
  },


  async dropPluginToArrangement(
    pluginId: string,
    customName: string | undefined,
    track: number,
    bar: number
  ): Promise<Project> {
    if (isTauri) return invoke<Project>("drop_plugin_to_arrangement", { pluginId, customName, track, bar });
    const cleanName = customName ?? pluginId;
    let ch = mockProject.channels.find((c) => c.plugin_id === pluginId && c.name === cleanName);
    if (!ch) {
      await dawBridge.addChannel(pluginId, cleanName);
      ch = mockProject.channels[mockProject.channels.length - 1];
    }
    let patIdx = mockProject.patterns.findIndex((p) => p.name === cleanName);
    if (patIdx < 0) {
      const noteId = mockProject.next_note_id++;
      mockProject.patterns.push({
        name: cleanName,
        num_steps: 16,
        tracks: mockProject.channels.map((c) => ({
          channel_id: c.id,
          steps: Array.from({ length: 16 }, () => ({ active: false, velocity: 0.85, note: 60 })),
          notes: c.id === ch!.id ? [{ id: noteId, pitch: 60, start_step: 0, duration_steps: 4, velocity: 0.9 }] : [],
        })),
      });
      patIdx = mockProject.patterns.length - 1;
    }
    const clipId = Math.max(0, ...mockProject.arrangement.map((c) => c.id)) + 1;
    mockProject.arrangement.push({
      id: clipId,
      track,
      bar: Math.max(0, bar),
      pattern: patIdx,
      length_bars: 1,
      muted: false,
    });
    return structuredClone(mockProject);
  },

  async replaceChannelSample(channelId: number, path: string, customName?: string): Promise<Project> {
    if (isTauri) return invoke<Project>("replace_channel_sample", { channelId, path, customName });
    const cleanName = (customName ?? path.split(/[\\/]/).pop() ?? "Sample")
      .replace(/\.[^.]+$/, "")
      .replace(/_/g, " ");
    const ch = mockProject.channels.find((c) => c.id === channelId);
    if (ch) {
      ch.name = cleanName;
      ch.plugin_id = SAMPLER_ID;
      ch.sample_path = path;
      ch.param_values = [];
    }
    return structuredClone(mockProject);
  },

  async replaceChannelPlugin(channelId: number, pluginId: string, customName?: string): Promise<Project> {
    if (isTauri) return invoke<Project>("replace_channel_plugin", { channelId, pluginId, customName });
    const ch = mockProject.channels.find((c) => c.id === channelId);
    if (ch) {
      ch.name = customName ?? pluginId;
      ch.plugin_id = pluginId;
      ch.sample_path = null;
      ch.param_values = [];
    }
    return structuredClone(mockProject);
  },

  /** Copies channels (sound, mix, routing, steps and notes); each copy follows its source. */
  async duplicateChannels(channelIds: number[]): Promise<Project> {
    if (isTauri) return invoke<Project>("duplicate_channels", { channelIds });
    for (const srcId of channelIds) {
      const idx = mockProject.channels.findIndex((c) => c.id === srcId);
      if (idx < 0) continue;
      const src = mockProject.channels[idx];
      const id = mockProject.next_channel_id++;
      const base = src.name.replace(/ \d+$/, "");
      let n = 2;
      while (mockProject.channels.some((c) => c.name === `${base} ${n}`)) n++;
      mockProject.channels.splice(idx + 1, 0, { ...structuredClone(src), id, name: `${base} ${n}` });
      for (const pat of mockProject.patterns) {
        const tr = pat.tracks.find((t) => t.channel_id === srcId);
        const copy = tr
          ? { ...structuredClone(tr), channel_id: id }
          : { channel_id: id, steps: Array.from({ length: pat.num_steps }, () => ({ active: false, velocity: 0.8, note: 60 })), notes: [] };
        copy.notes = copy.notes.map((note) => ({ ...note, id: mockProject.next_note_id++ }));
        pat.tracks.push(copy);
      }
    }
    return structuredClone(mockProject);
  },

  /** Output devices, the one picked and the one in use. */
  async listAudioOutputs(): Promise<AudioOutputs> {
    if (isTauri) return invoke<AudioOutputs>("list_audio_outputs");
    return { devices: [MOCK_DEVICE], selected: null, current: MOCK_DEVICE, sample_rate: 48000 };
  },

  /** Plays through `name`, or with null through the system default (following it). */
  async setAudioOutput(name: string | null): Promise<AudioOutputs> {
    if (isTauri) return invoke<AudioOutputs>("set_audio_output", { name });
    return { devices: [MOCK_DEVICE], selected: name, current: MOCK_DEVICE, sample_rate: 48000 };
  },

  async removeChannel(channelId: number): Promise<Project> {
    if (isTauri) return invoke<Project>("remove_channel", { channelId });
    mockProject.channels = mockProject.channels.filter((c) => c.id !== channelId);
    return structuredClone(mockProject);
  },

  async setChannelMix(channelId: number, volume: number, pan: number, muted: boolean, solo: boolean) {
    if (isTauri) return invoke<void>("set_channel_mix", { channelId, volume, pan, muted, solo });
    const ch = mockProject.channels.find((c) => c.id === channelId);
    if (ch) {
      ch.volume = volume;
      ch.pan = pan;
      ch.muted = muted;
      ch.solo = solo;
    }
  },

  async setChannelRoute(channelId: number, mixerTrack: number | null): Promise<Project> {
    if (isTauri) return invoke<Project>("set_channel_route", { channelId, mixerTrack });
    const ch = mockProject.channels.find((c) => c.id === channelId);
    if (ch) ch.mixer_track = mixerTrack;
    return structuredClone(mockProject);
  },

  async setInsertMix(track: number, insert: MixerInsert) {
    if (isTauri) {
      return invoke<void>("set_insert_mix", {
        track,
        volume: insert.volume,
        pan: insert.pan,
        muted: insert.muted,
        solo: insert.solo,
      });
    }
    const prev = mockProject.mixer[track - 1];
    mockProject.mixer[track - 1] = { ...prev, ...insert };
  },

  async setFxSlot(bus: number, slot: number, pluginId: string | null, customName?: string): Promise<Project> {
    if (isTauri) return invoke<Project>("set_fx_slot", { bus, slot, pluginId, customName });
    const list =
      bus === 0
        ? (mockProject.master_effects ??= Array.from({ length: 8 }, () => null))
        : (mockProject.mixer[bus - 1].effects ??= Array.from({ length: 8 }, () => null));
    if (!pluginId) {
      list[slot] = null;
    } else {
      const desc = MOCK_PLUGINS.find((p) => p.id === pluginId);
      list[slot] = {
        plugin_id: pluginId,
        name: customName ?? desc?.name ?? pluginId,
        enabled: true,
        param_values: desc ? desc.params.map((p) => [p.id, p.default_value] as [number, number]) : [],
        plugin_path: null,
      };
    }
    return structuredClone(mockProject);
  },

  async setFxEnabled(bus: number, slot: number, enabled: boolean): Promise<Project> {
    if (isTauri) return invoke<Project>("set_fx_enabled", { bus, slot, enabled });
    const list = bus === 0 ? mockProject.master_effects : mockProject.mixer[bus - 1]?.effects;
    if (list?.[slot]) list[slot]!.enabled = enabled;
    return structuredClone(mockProject);
  },

  async setFxParam(bus: number, slot: number, paramId: number, value: number): Promise<void> {
    if (isTauri) return invoke<void>("set_fx_param", { bus, slot, paramId, value });
    const list = bus === 0 ? mockProject.master_effects : mockProject.mixer[bus - 1]?.effects;
    const fx = list?.[slot];
    if (fx) {
      const idx = fx.param_values.findIndex(([id]) => id === paramId);
      if (idx >= 0) fx.param_values[idx] = [paramId, value];
      else fx.param_values.push([paramId, value]);
    }
  },

  async moveFxSlot(bus: number, from: number, to: number): Promise<Project> {
    if (isTauri) return invoke<Project>("move_fx_slot", { bus, from, to });
    const list = bus === 0 ? mockProject.master_effects : mockProject.mixer[bus - 1]?.effects;
    if (list && from >= 0 && to >= 0 && from < list.length && to < list.length) {
      [list[from], list[to]] = [list[to], list[from]];
    }
    return structuredClone(mockProject);
  },

  async openFxEditor(bus: number, slot: number): Promise<void> {
    if (isTauri) return invoke<void>("open_fx_editor", { bus, slot });
    throw new Error("Plugin windows open in the desktop app (npm run tauri:dev), not the browser preview");
  },

  async setSpectrumBus(bus: number): Promise<void> {
    if (isTauri) return invoke<void>("set_spectrum_bus", { bus });
  },

  /** Opens the plugin's own editor window (VST channels, desktop app only). */
  async openPluginEditor(channelId: number): Promise<void> {
    if (isTauri) return invoke<void>("open_plugin_editor", { channelId });
    throw new Error("Plugin windows open in the desktop app (npm run tauri:dev), not the browser preview");
  },

  async setChannelParam(channelId: number, paramId: number, value: number) {
    if (isTauri) return invoke<void>("set_channel_param", { channelId, paramId, value });
    const ch = mockProject.channels.find((c) => c.id === channelId);
    if (ch) {
      const idx = ch.param_values.findIndex(([id]) => id === paramId);
      if (idx >= 0) ch.param_values[idx][1] = value;
      else ch.param_values.push([paramId, value]);
    }
  },

  async toggleStep(channelId: number, stepIndex: number, active: boolean, velocity?: number) {
    if (isTauri) return invoke<void>("toggle_step", { channelId, stepIndex, active, velocity: velocity ?? null });
    const pat = mockProject.patterns[mockProject.active_pattern];
    let tr = pat.tracks.find((t) => t.channel_id === channelId);
    if (!tr) {
      tr = {
        channel_id: channelId,
        steps: Array.from({ length: pat.num_steps }, () => ({ active: false, velocity: 0.85, note: 60 })),
        notes: [],
      };
      pat.tracks.push(tr);
    }
    if (tr.steps[stepIndex]) {
      tr.steps[stepIndex].active = active;
      if (velocity != null) tr.steps[stepIndex].velocity = velocity;
    }
  },

  async fillSteps(channelId: number, everyN: number): Promise<Project> {
    if (isTauri) return invoke<Project>("fill_steps", { channelId, everyN });
    const pat = mockProject.patterns[mockProject.active_pattern];
    const tr = pat.tracks.find((t) => t.channel_id === channelId);
    if (tr) tr.steps.forEach((s, i) => (s.active = i % everyN === 0));
    return structuredClone(mockProject);
  },

  async clearChannelSteps(channelId: number): Promise<Project> {
    if (isTauri) return invoke<Project>("clear_channel_steps", { channelId });
    const pat = mockProject.patterns[mockProject.active_pattern];
    const tr = pat.tracks.find((t) => t.channel_id === channelId);
    if (tr) tr.steps.forEach((s) => (s.active = false));
    return structuredClone(mockProject);
  },

  async updateChannelNotes(channelId: number, notes: PianoNote[]): Promise<Project> {
    if (isTauri) return invoke<Project>("update_channel_notes", { channelId, notes });
    const pat = mockProject.patterns[mockProject.active_pattern];
    let tr = pat.tracks.find((t) => t.channel_id === channelId);
    if (!tr) {
      tr = { channel_id: channelId, steps: makeSteps([]), notes: [] };
      pat.tracks.push(tr);
    }
    tr.notes = notes;
    return structuredClone(mockProject);
  },

  async previewNoteOn(channelId: number, note: number, velocity: number) {
    if (isTauri) return invoke<void>("preview_note_on", { channelId, note, velocity });
    const ch = mockProject.channels.find((c) => c.id === channelId);
    auditionSynthPreview(ch?.name ?? "synth", note);
  },

  async previewNoteOff(channelId: number, note: number) {
    if (isTauri) return invoke<void>("preview_note_off", { channelId, note });
  },

  async newProject(): Promise<Project> {
    if (isTauri) return invoke<Project>("new_project");
    mockProject = makeStarterMockProject();
    mockProject.name = "New Project";
    mockProject.patterns.forEach((p) => p.tracks.forEach((t) => { t.steps.forEach((s) => (s.active = false)); t.notes = []; }));
    return structuredClone(mockProject);
  },

  async loadStarterProject(): Promise<Project> {
    if (isTauri) return invoke<Project>("load_starter_project");
    mockProject = makeStarterMockProject();
    return structuredClone(mockProject);
  },

  async saveProjectDialog(): Promise<string | null> {
    if (isTauri) return invoke<string | null>("save_project_dialog");
    return "preview-only.dsp";
  },

  async openProjectDialog(): Promise<Project | null> {
    if (isTauri) return invoke<Project | null>("open_project_dialog");
    return null;
  },

  async listPlugins(): Promise<RescanResult> {
    if (isTauri) return invoke<RescanResult>("list_plugins");
    return { plugins: MOCK_PLUGINS, discovered_vst: MOCK_DISCOVERED_VST, message: "" };
  },

  async rescanPlugins(): Promise<RescanResult> {
    if (isTauri) return invoke<RescanResult>("rescan_plugins");
    return {
      plugins: MOCK_PLUGINS,
      discovered_vst: MOCK_DISCOVERED_VST,
      message: "Browser preview: 5 Built-in · 1 DSPF · 3 VST2/VST3 sample entries",
    };
  },

  async addSampleFolderDialog(): Promise<BrowserNode[]> {
    if (isTauri) return invoke<BrowserNode[]>("add_sample_folder_dialog");
    return [];
  },
};
