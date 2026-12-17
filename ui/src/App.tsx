import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { dawBridge, isTauri } from "./bridge";
import { ChannelRack } from "./components/ChannelRack";
import { DeviceRack } from "./components/DeviceRack";
import { MixerView } from "./components/MixerView";
import { DepecheEqualizerWindow } from "./components/DepecheEqualizerWindow";
import { PianoRoll } from "./components/PianoRoll";
import { PlaylistView } from "./components/PlaylistView";
import { RightBrowser } from "./components/RightBrowser";
import { TopMenuBar } from "./components/TopMenuBar";
import { DEPECHE_EQ_ID } from "./types";
import type {
  ArrangementClip,
  Channel,
  ExportFormat,
  BrowserNode,
  MixerInsert,
  PianoNote,
  PluginDescriptor,
  Project,
  Telemetry,
  WorkspaceView,
} from "./types";
import { PaneFocusContext, type PaneId } from "./paneFocus";
import { EditorTabStrip, useEditorTabs } from "./components/EditorTabs";
import { ExportDialog } from "./components/ExportDialog";
import { AudioOutputMenu, savedAudioOutput } from "./components/AudioOutputMenu";

const QWERTY_KEY_MAP: Record<string, number> = {
  KeyZ: 0,
  KeyS: 1,
  KeyX: 2,
  KeyD: 3,
  KeyC: 4,
  KeyV: 5,
  KeyG: 6,
  KeyB: 7,
  KeyH: 8,
  KeyN: 9,
  KeyJ: 10,
  KeyM: 11,
  KeyQ: 12,
  Digit2: 13,
  KeyW: 14,
  Digit3: 15,
  KeyE: 16,
  KeyR: 17,
  Digit5: 18,
  KeyT: 19,
  Digit6: 20,
  KeyY: 21,
  Digit7: 22,
  KeyU: 23,
  KeyI: 24,
};

const NO_CHANNELS: Channel[] = [];

const EMPTY_TELEMETRY: Telemetry = {
  playhead_step: 0,
  is_playing: false,
  song_mode: false,
  peak_left: 0,
  peak_right: 0,
  sample_rate: 44100,
  device_name: "",
  scope: [],
  channel_peaks: [],
  insert_peaks: [],
};

export const App: React.FC = () => {
  const [project, setProject] = useState<Project | null>(null);
  const [plugins, setPlugins] = useState<PluginDescriptor[]>([]);
  const [discoveredVst, setDiscoveredVst] = useState<PluginDescriptor[]>([]);
  const [sampleTrees, setSampleTrees] = useState<BrowserNode[]>([]);
  const [deviceName, setDeviceName] = useState("Audio");
  const [sampleRate, setSampleRate] = useState(44100);
  const [selectedChannelId, setSelectedChannelId] = useState<number>(5);
  const [isPlaying, setIsPlaying] = useState(false);
  const [hintText, setHintText] = useState("");

  const [view, setView] = useState<WorkspaceView>("studio");
  const [songMode, setSongMode] = useState(false);
  const [exportFormat, setExportFormat] = useState<ExportFormat | null>(null);
  // The main pane's tabs: the playlist, and piano rolls (VS Code-style preview / pinned).
  const editors = useEditorTabs(project?.channels ?? NO_CHANNELS, setSelectedChannelId);
  const rightPaneMode = editors.active === "playlist" ? "playlist" : "roll";
  const [showBrowser, setShowBrowser] = useState(true);
  const [browserSide, setBrowserSide] = useState<"left" | "right">("left");
  const [showMixer, setShowMixer] = useState(true);
  const [showDeviceRack, setShowDeviceRack] = useState(false);
  const [editorExpanded, setEditorExpanded] = useState(false);
  const [openEq, setOpenEq] = useState<{ bus: number; slot: number } | null>(null);
  const [qwertyEnabled, setQwertyEnabled] = useState(true);
  const [focusedPane, setFocusedPane] = useState<PaneId | null>("rack");
  const paneFocus = useMemo(() => ({ focused: focusedPane, setFocused: setFocusedPane }), [focusedPane]);
  const [qwertyOctave, setQwertyOctave] = useState(3);
  const [topHeightRatio, setTopHeightRatio] = useState(0.43);
  const [rackWidthRatio, setRackWidthRatio] = useState(0.39);

  const telemetryRef = useRef<Telemetry>(EMPTY_TELEMETRY);
  // Held computer-keyboard notes: midi note -> the channel it started on.
  const heldNotesRef = useRef<Map<number, number>>(new Map());
  const workspaceRef = useRef<HTMLDivElement>(null);
  const topRowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let mounted = true;
    void dawBridge.getInitialState().then((init) => {
      if (!mounted) return;
      setProject(init.project);
      setPlugins(init.plugins);
      setDiscoveredVst(init.discovered_vst);
      setSampleTrees(init.sample_trees);
      setDeviceName(init.device_name);
      setSampleRate(init.sample_rate);
      // Reopen the output picked last time; if it's gone, the system default stays.
      const saved = savedAudioOutput();
      if (saved && isTauri) {
        void dawBridge
          .setAudioOutput(saved)
          .catch(() => setHintText(`"${saved}" isn't connected · playing through the system default`));
      }
      const bass = init.project.channels.find((c) => c.name.toLowerCase().includes("bass"));
      setSelectedChannelId(bass?.id ?? init.project.channels[0]?.id ?? 1);
      if (!isTauri) setHintText("Browser Preview");
    });

    const unsub = dawBridge.subscribeTelemetry((t) => {
      telemetryRef.current = t;
      setIsPlaying((prev) => (prev !== t.is_playing ? t.is_playing : prev));
      // The output can change under us (Windows default switched, device unplugged).
      if (t.device_name) {
        setDeviceName((prev) => {
          if (prev !== t.device_name && prev !== "Audio") setHintText(`Audio output: ${t.device_name}`);
          return t.device_name;
        });
      }
      setSampleRate((prev) => (prev !== t.sample_rate ? t.sample_rate : prev));
    });

    return () => {
      mounted = false;
      unsub();
    };
  }, []);

  const handleTogglePlay = useCallback(() => {
    const next = !telemetryRef.current.is_playing;
    setIsPlaying(next);
    void dawBridge.setPlaying(next);
  }, []);

  const handleStop = useCallback(() => {
    setIsPlaying(false);
    void dawBridge.stopPlayback();
  }, []);

  /** Song mode plays the arrangement; pattern mode loops the current pattern. */
  const handleSetSongMode = useCallback((song: boolean) => {
    setSongMode(song);
    void dawBridge.setSongMode(song);
  }, []);

  /** Play/pause the active pattern directly from the Piano Roll (exits song mode if needed). */
  const handleTogglePlayPattern = useCallback(() => {
    if (telemetryRef.current.is_playing && !songMode) {
      setIsPlaying(false);
      void dawBridge.setPlaying(false);
    } else {
      if (songMode) {
        setSongMode(false);
        void dawBridge.setSongMode(false);
      }
      setIsPlaying(true);
      void dawBridge.setPlaying(true);
    }
  }, [songMode]);

  /** Play/pause the arrangement directly from Playlist (enters song mode if needed). */
  const handleTogglePlaySong = useCallback(() => {
    if (telemetryRef.current.is_playing && songMode) {
      setIsPlaying(false);
      void dawBridge.setPlaying(false);
    } else {
      if (!songMode) {
        setSongMode(true);
        void dawBridge.setSongMode(true);
      }
      setIsPlaying(true);
      void dawBridge.setPlaying(true);
    }
  }, [songMode]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;

      // Ctrl+A belongs to the focused panel; never select the whole page's text.
      if ((e.ctrlKey || e.metaKey) && e.code === "KeyA") {
        e.preventDefault();
        return;
      }

      if (e.code === "Escape" && editorExpanded && !exportFormat) {
        e.preventDefault();
        setEditorExpanded(false);
        return;
      }

      if (e.code === "Space") {
        e.preventDefault();
        handleTogglePlay();
        return;
      }
      if (e.code === "F5") {
        e.preventDefault();
        setView("studio");
        editors.showPlaylist();
        return;
      }
      if (e.code === "F6") {
        e.preventDefault();
        setEditorExpanded(false);
        setView((v) => (v === "rack" ? "studio" : "rack"));
        return;
      }
      if (e.code === "F7") {
        e.preventDefault();
        setView("studio");
        if (editors.active === "playlist") {
          editors.openRoll(selectedChannelId);
          setFocusedPane("roll");
        } else {
          editors.showPlaylist();
          setFocusedPane("playlist");
        }
        return;
      }
      if (e.code === "KeyL" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        handleSetSongMode(!songMode);
        return;
      }
      if (e.code === "F9") {
        e.preventDefault();
        if (editorExpanded) {
          setEditorExpanded(false);
          setShowMixer(true);
        } else {
          setShowMixer((v) => !v);
        }
        return;
      }
      if (e.altKey && e.code === "F8") {
        e.preventDefault();
        setShowBrowser((v) => !v);
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const keyChannelId =
        focusedPane === "roll" && view === "studio" && typeof editors.active === "number"
          ? editors.active
          : selectedChannelId;
      noteKey(e.code, true, e.repeat, keyChannelId);
    };

    const onKeyUp = (e: KeyboardEvent) => noteKey(e.code, false, false, selectedChannelId);

    /** Computer-keyboard notes and octave keys, from this window or a plugin window. */
    const noteKey = (code: string, down: boolean, repeat: boolean, channelId: number) => {
      if (repeat || (down && !qwertyEnabled)) return;
      if (down && code === "BracketLeft") {
        setQwertyOctave((o) => Math.max(1, o - 1));
        return;
      }
      if (down && code === "BracketRight") {
        setQwertyOctave((o) => Math.min(6, o + 1));
        return;
      }
      const offset = QWERTY_KEY_MAP[code];
      if (offset === undefined) return;
      const midi = Math.max(12, Math.min(108, (qwertyOctave + 1) * 12 + offset));
      const held = heldNotesRef.current;
      if (down) {
        if (!held.has(midi)) {
          held.set(midi, channelId);
          void dawBridge.previewNoteOn(channelId, midi, 0.88);
        }
      } else {
        // Release on the channel the note started on, even if focus moved since.
        const startedOn = held.get(midi);
        if (startedOn !== undefined) {
          held.delete(midi);
          void dawBridge.previewNoteOff(startedOn, midi);
        }
      }
    };

    // Keys typed while a plugin window has focus arrive here, for that plugin's channel.
    const stopPluginKeys = dawBridge.onPluginKey(({ channel_id, code, down, repeat }) => {
      if (code === "Space") {
        if (down && !repeat) handleTogglePlay();
        return;
      }
      noteKey(code, down, repeat, channel_id);
    });

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      stopPluginKeys();
    };
  }, [
    handleTogglePlay,
    handleSetSongMode,
    songMode,
    editors.active,
    editors.openRoll,
    editors.showPlaylist,
    qwertyEnabled,
    qwertyOctave,
    selectedChannelId,
    focusedPane,
    view,
    editorExpanded,
    exportFormat,
  ]);

  if (!project) {
    return (
      <div className="loading-screen">
        <img src="/logo.png" alt="" />
        <span>GHOSTNOTE</span>
      </div>
    );
  }

  const activePattern = project.patterns[project.active_pattern] ?? project.patterns[0];
  const selectedChannel =
    project.channels.find((c) => c.id === selectedChannelId) ?? project.channels[0];
  const selectedPlugin =
    plugins.find((p) => p.id === selectedChannel?.plugin_id) ??
    discoveredVst.find((p) => p.id === selectedChannel?.plugin_id);
  // The sampler and effects stay out of "add instrument" lists; effects go in the Mixer FX rack.
  const addablePlugins = plugins.filter((p) => p.loadable && p.category.toLowerCase() !== "effect");
  const effectPlugins = plugins.filter((p) => p.category.toLowerCase() === "effect");

  const handleBpmChange = (bpm: number) => {
    const clamped = Math.max(40, Math.min(260, bpm));
    setProject((p) => (p ? { ...p, bpm: clamped } : p));
    void dawBridge.setBpm(clamped);
  };

  const handleSwingChange = (swing: number) => {
    setProject((p) => (p ? { ...p, swing } : p));
    void dawBridge.setSwing(swing);
  };

  const handleMasterVolumeChange = (vol: number) => {
    setProject((p) => (p ? { ...p, master_volume: vol } : p));
    void dawBridge.setMasterVolume(vol);
  };

  const handleMetronomeToggle = () => {
    const next = !project.metronome;
    setProject((p) => (p ? { ...p, metronome: next } : p));
    void dawBridge.setMetronome(next);
  };

  const handleSelectPattern = (idx: number) => {
    void dawBridge.selectPattern(idx).then(setProject);
  };

  const handleClonePattern = () => {
    void dawBridge.cloneActivePattern().then(setProject).catch((err) => setHintText(String(err)));
  };

  const handleClearPattern = () => {
    void dawBridge.clearActivePattern().then(setProject);
  };

  const handleSetPatternSteps = (numSteps: number) => {
    void dawBridge.setPatternSteps(numSteps).then(setProject);
  };

  const handleOpenPluginEditor = (channelId: number) => {
    void dawBridge.openPluginEditor(channelId).catch((err) => setHintText(String(err)));
  };

  const handleAddChannel = (pluginId: string, customName?: string) => {
    const isVst = pluginId.startsWith("ext.");
    if (isVst) setHintText(`Loading ${customName ?? "plugin"}…`);
    void dawBridge
      .addChannel(pluginId, customName)
      .then((proj) => {
        setProject(proj);
        const added = proj.channels[proj.channels.length - 1];
        if (added) setSelectedChannelId(added.id);
        if (isVst) {
          if (added) setHintText(`Added ${added.name} on mixer track ${added.mixer_track ?? "–"}`);
          // The plugin's name and parameters are only known once it has loaded.
          return dawBridge.listPlugins().then((res) => {
            setPlugins(res.plugins);
            setDiscoveredVst(res.discovered_vst);
          });
        }
      })
      .catch((err) => setHintText(String(err)));
  };

  const handleAddSampleChannel = (path: string, name?: string) => {
    void dawBridge
      .addSampleChannel(path, name)
      .then((proj) => {
        setProject(proj);
        const added = proj.channels[proj.channels.length - 1];
        if (added) {
          setSelectedChannelId(added.id);
          setHintText(`Added sampler “${added.name}” on mixer track ${added.mixer_track ?? "–"}`);
        }
      })
      .catch((err) => setHintText(String(err)));
  };

  const handleReplaceChannelSample = (channelId: number, path: string, name?: string) => {
    const prevName = project?.channels.find((c) => c.id === channelId)?.name ?? "Channel";
    void dawBridge
      .replaceChannelSample(channelId, path, name)
      .then((proj) => {
        setProject(proj);
        const ch = proj.channels.find((c) => c.id === channelId);
        setSelectedChannelId(channelId);
        if (ch) {
          setHintText(`Replaced “${prevName}” with “${ch.name}” (pattern preserved)`);
          handleAuditionChannel(channelId);
        }
      })
      .catch((err) => setHintText(String(err)));
  };

  const handleReplaceChannelPlugin = (channelId: number, pluginId: string, name?: string) => {
    const prevName = project?.channels.find((c) => c.id === channelId)?.name ?? "Channel";
    void dawBridge
      .replaceChannelPlugin(channelId, pluginId, name)
      .then((proj) => {
        setProject(proj);
        const ch = proj.channels.find((c) => c.id === channelId);
        setSelectedChannelId(channelId);
        if (ch) {
          setHintText(`Replaced “${prevName}” with “${ch.name}” (pattern preserved)`);
          if (!ch.plugin_id.startsWith("ext.")) handleAuditionChannel(channelId);
        }
      })
      .catch((err) => setHintText(String(err)));
  };

  const handleRemoveChannel = (channelId: number) => {
    void dawBridge
      .removeChannel(channelId)
      .then((proj) => {
        setProject(proj);
        if (selectedChannelId === channelId) {
          setSelectedChannelId(proj.channels[0]?.id ?? 1);
        }
      })
      .catch((err) => setHintText(String(err)));
  };

  /** Removes several channels, one after another, then shows the final project once. */
  const handleRemoveChannels = (channelIds: number[]) => {
    void (async () => {
      let proj: Project | null = null;
      for (const id of channelIds) {
        try {
          proj = await dawBridge.removeChannel(id);
        } catch (err) {
          setHintText(String(err));
        }
      }
      if (!proj) return;
      setProject(proj);
      if (channelIds.includes(selectedChannelId)) setSelectedChannelId(proj.channels[0]?.id ?? 1);
      setHintText(`Removed ${channelIds.length} channel${channelIds.length === 1 ? "" : "s"}`);
    })();
  };

  const handleDuplicateChannels = async (channelIds: number[]): Promise<number[]> => {
    const before = new Set(project?.channels.map((c) => c.id));
    try {
      const proj = await dawBridge.duplicateChannels(channelIds);
      setProject(proj);
      return proj.channels.filter((c) => !before.has(c.id)).map((c) => c.id);
    } catch (err) {
      setHintText(String(err));
      return [];
    }
  };

  const handleSetChannelMix = (
    channelId: number,
    volume: number,
    pan: number,
    muted: boolean,
    solo: boolean
  ) => {
    setProject((p) =>
      p
        ? {
            ...p,
            channels: p.channels.map((c) =>
              c.id === channelId ? { ...c, volume, pan, muted, solo } : c
            ),
          }
        : p
    );
    void dawBridge.setChannelMix(channelId, volume, pan, muted, solo);
  };

  const handleSetChannelRoute = (channelId: number, mixerTrack: number | null) => {
    setProject((p) =>
      p
        ? {
            ...p,
            channels: p.channels.map((c) => (c.id === channelId ? { ...c, mixer_track: mixerTrack } : c)),
          }
        : p
    );
    const name = project?.channels.find((c) => c.id === channelId)?.name ?? "Channel";
    setHintText(mixerTrack == null ? `${name} → master (no mixer track)` : `${name} → mixer track ${mixerTrack}`);
    dawBridge.setChannelRoute(channelId, mixerTrack).catch((err) => setHintText(String(err)));
  };

  const handleSetInsertMix = (track: number, insert: MixerInsert) => {
    setProject((p) =>
      p
        ? {
            ...p,
            mixer: p.mixer.map((ins, i) => (i === track - 1 ? { ...ins, ...insert } : ins)),
          }
        : p
    );
    void dawBridge.setInsertMix(track, insert);
  };

  const handleSetFxSlot = (bus: number, slot: number, pluginId: string | null, customName?: string) => {
    const busName = bus === 0 ? "Master" : `Insert ${bus}`;
    if (pluginId?.startsWith("ext.")) setHintText(`Loading ${customName ?? "VST effect"} on ${busName}…`);
    void dawBridge
      .setFxSlot(bus, slot, pluginId, customName)
      .then((proj) => {
        setProject(proj);
        if (!pluginId) {
          setHintText(`Removed effect from ${busName} slot ${slot + 1}`);
          setOpenEq((cur) => (cur && cur.bus === bus && cur.slot === slot ? null : cur));
        } else {
          const loaded = (bus === 0 ? proj.master_effects : proj.mixer[bus - 1]?.effects)?.[slot];
          setHintText(`Loaded ${loaded?.name ?? customName ?? "effect"} on ${busName} · slot ${slot + 1}`);
          if (pluginId === DEPECHE_EQ_ID) {
            setOpenEq({ bus, slot });
          } else {
            setOpenEq((cur) => (cur && cur.bus === bus && cur.slot === slot ? null : cur));
          }
          if (pluginId.startsWith("ext.")) {
            void dawBridge.openFxEditor(bus, slot).catch(() => {});
            void dawBridge.listPlugins().then((res) => {
              setPlugins(res.plugins);
              setDiscoveredVst(res.discovered_vst);
            });
          }
        }
      })
      .catch((err) => setHintText(String(err)));
  };

  const handleSetFxEnabled = (bus: number, slot: number, enabled: boolean) => {
    void dawBridge
      .setFxEnabled(bus, slot, enabled)
      .then(setProject)
      .catch((err) => setHintText(String(err)));
  };

  const handleSetFxParam = (bus: number, slot: number, paramId: number, value: number) => {
    setProject((p) => {
      if (!p) return p;
      const patchList = (list?: (import("./types").EffectSlot | null)[]) =>
        (list ?? []).map((fx, i) => {
          if (i !== slot || !fx) return fx;
          const exists = fx.param_values.some(([id]) => id === paramId);
          const nextParams: [number, number][] = exists
            ? fx.param_values.map(([id, v]) => (id === paramId ? [id, value] : [id, v]))
            : [...fx.param_values, [paramId, value]];
          return { ...fx, param_values: nextParams };
        });
      if (bus === 0) return { ...p, master_effects: patchList(p.master_effects) };
      return {
        ...p,
        mixer: p.mixer.map((ins, i) => (i === bus - 1 ? { ...ins, effects: patchList(ins.effects) } : ins)),
      };
    });
    void dawBridge.setFxParam(bus, slot, paramId, value);
  };

  const handleMoveFxSlot = (bus: number, from: number, to: number) => {
    void dawBridge
      .moveFxSlot(bus, from, to)
      .then((proj) => {
        setProject(proj);
        setOpenEq((cur) => {
          if (!cur || cur.bus !== bus) return cur;
          if (cur.slot === from) return { bus, slot: to };
          if (cur.slot === to) return { bus, slot: from };
          return cur;
        });
      })
      .catch((err) => setHintText(String(err)));
  };

  const handleOpenDepecheEq = (bus: number, slot: number) => {
    setOpenEq((cur) => (cur && cur.bus === bus && cur.slot === slot ? null : { bus, slot }));
  };

  const handleOpenFxEditor = (bus: number, slot: number) => {
    void dawBridge.openFxEditor(bus, slot).catch((err) => setHintText(String(err)));
  };

  const handleSetChannelParam = (channelId: number, paramId: number, value: number) => {
    setProject((p) =>
      p
        ? {
            ...p,
            channels: p.channels.map((c) => {
              if (c.id !== channelId) return c;
              const exists = c.param_values.some(([id]) => id === paramId);
              const nextParams: [number, number][] = exists
                ? c.param_values.map(([id, v]) => (id === paramId ? [id, value] : [id, v]))
                : [...c.param_values, [paramId, value]];
              return { ...c, param_values: nextParams };
            }),
          }
        : p
    );
    void dawBridge.setChannelParam(channelId, paramId, value);
  };

  const handleToggleStep = (channelId: number, stepIdx: number, active: boolean) => {
    setProject((p) => {
      if (!p) return p;
      const patterns = p.patterns.map((pat, pi) => {
        if (pi !== p.active_pattern) return pat;
        const hasTrack = pat.tracks.some((t) => t.channel_id === channelId);
        const tracks = hasTrack
          ? pat.tracks.map((t) => {
              if (t.channel_id !== channelId) return t;
              return {
                ...t,
                steps: t.steps.map((s, si) => (si === stepIdx ? { ...s, active } : s)),
              };
            })
          : [
              ...pat.tracks,
              {
                channel_id: channelId,
                steps: Array.from({ length: pat.num_steps }, (_, si) => ({
                  active: si === stepIdx ? active : false,
                  velocity: 0.85,
                  note: 60,
                })),
                notes: [],
              },
            ];
        return { ...pat, tracks };
      });
      return { ...p, patterns };
    });
    void dawBridge.toggleStep(channelId, stepIdx, active);
  };

  const handleDropSampleOnArrangement = (path: string, name: string, track: number, bar: number) => {
    void dawBridge
      .dropSampleToArrangement(path, name, track, bar)
      .then((proj) => {
        setProject(proj);
        const clean = name.replace(/\.[^.]+$/, "").replace(/_/g, " ");
        setHintText(`Placed “${clean}” on track ${track + 1}, bar ${bar + 1}`);
      })
      .catch((err) => setHintText(String(err)));
  };

  const handleDropPluginOnArrangement = (pluginId: string, name: string, track: number, bar: number) => {
    void dawBridge
      .dropPluginToArrangement(pluginId, name, track, bar)
      .then((proj) => {
        setProject(proj);
        setHintText(`Placed “${name}” on track ${track + 1}, bar ${bar + 1}`);
      })
      .catch((err) => setHintText(String(err)));
  };

  const handleArrangementChange = (arrangement: ArrangementClip[], mutedTracks: number[]) => {
    setProject((p) => (p ? { ...p, arrangement, muted_tracks: mutedTracks } : p));
    void dawBridge.setArrangement(arrangement, mutedTracks).catch((err) => setHintText(String(err)));
  };

  /** Ruler click: play the song from there (switching to song mode). */
  const handleSeek = (step: number) => {
    if (!songMode) handleSetSongMode(true);
    void dawBridge.setPosition(step);
  };

  /** Selecting a channel; a piano-roll preview tab follows the selection. */
  const selectChannel = (id: number) => {
    setSelectedChannelId(id);
    editors.followSelection(id);
  };

  const handleUpdateNotes = (channelId: number, notes: PianoNote[]) => {
    // Editing in a preview tab keeps it, as in VS Code.
    editors.pin(channelId);
    setProject((p) => {
      if (!p) return p;
      const patterns = p.patterns.map((pat, pi) => {
        if (pi !== p.active_pattern) return pat;
        const hasTrack = pat.tracks.some((t) => t.channel_id === channelId);
        const tracks = hasTrack
          ? pat.tracks.map((t) => (t.channel_id === channelId ? { ...t, notes } : t))
          : [
              ...pat.tracks,
              {
                channel_id: channelId,
                steps: Array.from({ length: pat.num_steps }, () => ({
                  active: false,
                  velocity: 0.85,
                  note: 60,
                })),
                notes,
              },
            ];
        return { ...pat, tracks };
      });
      return { ...p, patterns };
    });
    void dawBridge.updateChannelNotes(channelId, notes);
  };

  const handleAuditionChannel = (channelId: number) => {
    void dawBridge.previewNoteOn(channelId, 60, 0.85);
    window.setTimeout(() => void dawBridge.previewNoteOff(channelId, 60), 220);
  };

  const handleRescanPlugins = () => {
    void dawBridge.rescanPlugins().then((res) => {
      setPlugins(res.plugins);
      setDiscoveredVst(res.discovered_vst);
      setHintText(res.message);
    });
  };

  const handleAddSampleFolder = () => {
    void dawBridge.addSampleFolderDialog().then((trees) => {
      if (trees.length > 0) setSampleTrees(trees);
    });
  };

  const startVerticalResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const container = workspaceRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const onMove = (ev: PointerEvent) => {
      const ratio = (ev.clientY - rect.top) / Math.max(120, rect.height);
      setTopHeightRatio(Math.max(0.28, Math.min(0.74, ratio)));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const startHorizontalResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const row = topRowRef.current;
    if (!row) return;
    const rect = row.getBoundingClientRect();
    const onMove = (ev: PointerEvent) => {
      const ratio = (ev.clientX - rect.left) / Math.max(200, rect.width);
      setRackWidthRatio(Math.max(0.26, Math.min(0.66, ratio)));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const rackPatternProps = {
    pattern: activePattern,
    patternIndex: project.active_pattern,
    patternCount: project.patterns.length,
    swing: project.swing,
    onSelectPattern: handleSelectPattern,
    onClonePattern: handleClonePattern,
    onSwingChange: handleSwingChange,
  };

  const statusHint = hintText || (qwertyEnabled ? "Type Z–M / Q–I to play notes · [ ] change octave" : "");

  const browserElement = showBrowser ? (
    <RightBrowser
      project={project}
      plugins={addablePlugins}
      discoveredVst={discoveredVst}
      sampleTrees={sampleTrees}
      selectedChannelId={selectedChannelId}
      dockSide={browserSide}
      onToggleDockSide={() => setBrowserSide((s) => (s === "left" ? "right" : "left"))}
      onAddChannel={handleAddChannel}
      onAddSampleChannel={handleAddSampleChannel}
      onSelectChannel={selectChannel}
      onSelectPattern={handleSelectPattern}
      onRescanPlugins={handleRescanPlugins}
      onAddSampleFolder={handleAddSampleFolder}
      onSetHint={setHintText}
    />
  ) : null;

  return (
    <PaneFocusContext.Provider value={paneFocus}>
    <div className="daw-root">
      <TopMenuBar
        project={project}
        plugins={addablePlugins}
        telemetryRef={telemetryRef}
        isPlaying={isPlaying}
        view={view}
        showBrowser={showBrowser}
        showMixer={showMixer}
        showDeviceRack={showDeviceRack}
        qwertyEnabled={qwertyEnabled}
        onSetHint={setHintText}
        onTogglePlay={handleTogglePlay}
        onStop={handleStop}
        onBpmChange={handleBpmChange}
        onMasterVolumeChange={handleMasterVolumeChange}
        onMetronomeToggle={handleMetronomeToggle}
        onClonePattern={handleClonePattern}
        onClearPattern={handleClearPattern}
        onAddChannel={handleAddChannel}
        onNewProject={() => void dawBridge.newProject().then(setProject)}
        onLoadStarter={() => void dawBridge.loadStarterProject().then(setProject)}
        onOpenProject={() =>
          void dawBridge.openProjectDialog().then((proj) => {
            if (proj) {
              setProject(proj);
              setSelectedChannelId(proj.channels[0]?.id ?? 1);
            }
          })
        }
        onSaveProject={() => void dawBridge.saveProjectDialog()}
        onRescanPlugins={handleRescanPlugins}
        onSetView={(next) => {
          setView(next);
        }}
        editorMode={view === "rack" ? null : view === "roll" ? "roll" : rightPaneMode}
        onSetEditorMode={(mode) => {
          setView("studio");
          if (mode === "playlist") {
            editors.showPlaylist();
            setFocusedPane("playlist");
          } else {
            editors.openRoll(selectedChannelId);
            setFocusedPane("roll");
          }
        }}
        onExport={setExportFormat}
        songMode={songMode}
        onSetSongMode={handleSetSongMode}
        onToggleBrowser={() => setShowBrowser((v) => !v)}
        onToggleMixer={() => {
          if (editorExpanded) {
            setEditorExpanded(false);
            setShowMixer(true);
          } else {
            setShowMixer((v) => !v);
          }
        }}
        onToggleDeviceRack={() => setShowDeviceRack((v) => !v)}
        onToggleQwerty={() => setQwertyEnabled((v) => !v)}
      />

      <div className="daw-body">
        {browserSide === "left" && browserElement}

        <main className="daw-workspace" ref={workspaceRef}>
          <div
            className="workspace-top-area"
            style={{
              flex: showMixer && !editorExpanded ? `0 0 ${(topHeightRatio * 100).toFixed(1)}%` : "1 1 0%",
            }}
            ref={topRowRef}
          >
            {view === "studio" && (
              <>
                {!editorExpanded && (
                  <>
                    <div
                      className="top-left-pane"
                      style={{ flex: `0 0 ${(rackWidthRatio * 100).toFixed(1)}%` }}
                    >
                      <ChannelRack
                        channels={project.channels}
                        {...rackPatternProps}
                        plugins={addablePlugins}
                        vstPlugins={discoveredVst}
                        selectedChannelId={selectedChannelId}
                        telemetryRef={telemetryRef}
                        onSelectChannel={selectChannel}
                        onOpenPianoRoll={(id) => {
                          editors.openRoll(id, true);
                          setFocusedPane("roll");
                        }}
                        onPreviewPianoRoll={(id) => {
                          editors.openRoll(id);
                          setFocusedPane("roll");
                        }}
                        onToggleStep={handleToggleStep}
                        onSetChannelMix={handleSetChannelMix}
                        onSetChannelRoute={handleSetChannelRoute}
                        onAddSampleChannel={handleAddSampleChannel}
                        onAddChannel={handleAddChannel}
                        onReplaceChannelSample={handleReplaceChannelSample}
                        onReplaceChannelPlugin={handleReplaceChannelPlugin}
                        onOpenPluginEditor={handleOpenPluginEditor}
                        onRemoveChannel={handleRemoveChannel}
                        onRemoveChannels={handleRemoveChannels}
                        onDuplicateChannels={handleDuplicateChannels}
                        onFillSteps={(id, n) => void dawBridge.fillSteps(id, n).then(setProject)}
                        onClearChannelSteps={(id) => void dawBridge.clearChannelSteps(id).then(setProject)}
                        onSetPatternSteps={handleSetPatternSteps}
                        onAuditionChannel={handleAuditionChannel}
                        onSetHint={setHintText}
                      />
                    </div>

                    <div className="v-split-divider" onPointerDown={startHorizontalResize} />
                  </>
                )}

                <div className="top-right-pane">
                  <EditorTabStrip
                    tabs={editors.tabs}
                    active={editors.active}
                    channels={project.channels}
                    onActivate={(ed) => {
                      editors.activate(ed);
                      setFocusedPane(ed === "playlist" ? "playlist" : "roll");
                    }}
                    onPin={editors.pin}
                    onClose={editors.close}
                  />
                  {editors.active === "playlist" ? (
                    <PlaylistView
                      project={project}
                      telemetryRef={telemetryRef}
                      isPlayingSong={isPlaying && songMode}
                      onTogglePlaySong={handleTogglePlaySong}
                      isExpanded={editorExpanded}
                      onToggleExpand={() => setEditorExpanded((v) => !v)}
                      onSelectPattern={handleSelectPattern}
                      onSetHint={setHintText}
                      onArrangementChange={handleArrangementChange}
                      onSeek={handleSeek}
                      onDropSample={handleDropSampleOnArrangement}
                      onDropPlugin={handleDropPluginOnArrangement}
                    />
                  ) : (
                    <PianoRoll
                      key={editors.active}
                      channel={project.channels.find((c) => c.id === editors.active)}
                      pattern={activePattern}
                      nextNoteId={project.next_note_id}
                      telemetryRef={telemetryRef}
                      isPlayingPattern={isPlaying && !songMode}
                      onTogglePlayPattern={handleTogglePlayPattern}
                      isExpanded={editorExpanded}
                      onToggleExpand={() => setEditorExpanded((v) => !v)}
                      onUpdateNotes={handleUpdateNotes}
                      onPreviewNoteOn={(id, pitch, vel) =>
                        void dawBridge.previewNoteOn(id, pitch, vel)
                      }
                      onPreviewNoteOff={(id, pitch) => void dawBridge.previewNoteOff(id, pitch)}
                      onSetHint={setHintText}
                      heldNotesRef={heldNotesRef}
                    />
                  )}
                </div>
              </>
            )}

            {view === "rack" && (
              <ChannelRack
                channels={project.channels}
                {...rackPatternProps}
                plugins={addablePlugins}
                vstPlugins={discoveredVst}
                selectedChannelId={selectedChannelId}
                telemetryRef={telemetryRef}
                onSelectChannel={selectChannel}
                onOpenPianoRoll={(id) => {
                  setSelectedChannelId(id);
                  setView("roll");
                }}
                onPreviewPianoRoll={(id) => {
                  setSelectedChannelId(id);
                  setView("roll");
                }}
                onToggleStep={handleToggleStep}
                onSetChannelMix={handleSetChannelMix}
                onSetChannelRoute={handleSetChannelRoute}
                onAddSampleChannel={handleAddSampleChannel}
                onAddChannel={handleAddChannel}
                onReplaceChannelSample={handleReplaceChannelSample}
                onReplaceChannelPlugin={handleReplaceChannelPlugin}
                onOpenPluginEditor={handleOpenPluginEditor}
                onRemoveChannel={handleRemoveChannel}
                onRemoveChannels={handleRemoveChannels}
                onDuplicateChannels={handleDuplicateChannels}
                onFillSteps={(id, n) => void dawBridge.fillSteps(id, n).then(setProject)}
                onClearChannelSteps={(id) => void dawBridge.clearChannelSteps(id).then(setProject)}
                onSetPatternSteps={handleSetPatternSteps}
                onAuditionChannel={handleAuditionChannel}
                onSetHint={setHintText}
              />
            )}

            {view === "roll" && (
              <PianoRoll
                channel={selectedChannel}
                pattern={activePattern}
                nextNoteId={project.next_note_id}
                telemetryRef={telemetryRef}
                isPlayingPattern={isPlaying && !songMode}
                onTogglePlayPattern={handleTogglePlayPattern}
                isExpanded={editorExpanded}
                onToggleExpand={() => setEditorExpanded((v) => !v)}
                onUpdateNotes={handleUpdateNotes}
                onPreviewNoteOn={(id, pitch, vel) => void dawBridge.previewNoteOn(id, pitch, vel)}
                onPreviewNoteOff={(id, pitch) => void dawBridge.previewNoteOff(id, pitch)}
                onSetHint={setHintText}
                heldNotesRef={heldNotesRef}
              />
            )}
          </div>

          {showMixer && !editorExpanded && (
            <>
              <div className="h-split-divider" onPointerDown={startVerticalResize} />
              <div className="workspace-mixer-area">
                <MixerView
                  channels={project.channels}
                  mixer={project.mixer}
                  masterEffects={project.master_effects ?? []}
                  masterVolume={project.master_volume}
                  selectedChannelId={selectedChannelId}
                  effectPlugins={effectPlugins}
                  vstPlugins={discoveredVst}
                  telemetryRef={telemetryRef}
                  onSelectChannel={selectChannel}
                  onSetInsertMix={handleSetInsertMix}
                  onSetChannelRoute={handleSetChannelRoute}
                  onMasterVolumeChange={handleMasterVolumeChange}
                  onSetFxSlot={handleSetFxSlot}
                  onSetFxEnabled={handleSetFxEnabled}
                  onSetFxParam={handleSetFxParam}
                  onMoveFxSlot={handleMoveFxSlot}
                  onOpenFxEditor={handleOpenFxEditor}
                  onOpenDepecheEq={handleOpenDepecheEq}
                  openEq={openEq}
                  onSetHint={setHintText}
                />
              </div>
            </>
          )}

          {showDeviceRack && (
            <DeviceRack
              channel={selectedChannel}
              plugin={selectedPlugin}
              onSetParam={handleSetChannelParam}
              onOpenEditor={handleOpenPluginEditor}
              onSetHint={setHintText}
            />
          )}
        </main>

        {browserSide === "right" && browserElement}
      </div>

      <footer className="statusbar">
        <span className="status-hint" key={statusHint}>
          {statusHint}
        </span>
        <div className="status-right">
          {qwertyEnabled && <span className="status-item">OCT {qwertyOctave}</span>}
          <span className="status-item">{project.channels.length} CH</span>
          <AudioOutputMenu
            deviceName={deviceName}
            sampleRate={sampleRate}
            live={isPlaying}
            onSetHint={setHintText}
          />
        </div>
      </footer>
      {exportFormat && (
        <ExportDialog
          project={project}
          initialFormat={exportFormat}
          sampleRate={sampleRate}
          onClose={() => setExportFormat(null)}
          onSetHint={setHintText}
        />
      )}
      {openEq && (() => {
        const list =
          openEq.bus === 0
            ? project.master_effects ?? []
            : project.mixer[openEq.bus - 1]?.effects ?? [];
        const eqFx = list[openEq.slot];
        if (!eqFx || eqFx.plugin_id !== DEPECHE_EQ_ID) return null;
        const fed =
          openEq.bus === 0
            ? []
            : project.channels.filter((c) => c.mixer_track === openEq.bus);
        const busLabel =
          openEq.bus === 0
            ? "Master"
            : fed.length === 0
              ? `Insert ${openEq.bus}`
              : fed.length === 1
                ? `${fed[0].name} (Ins ${openEq.bus})`
                : `${fed[0].name} +${fed.length - 1} (Ins ${openEq.bus})`;
        return (
          <DepecheEqualizerWindow
            bus={openEq.bus}
            slot={openEq.slot}
            busLabel={busLabel}
            fx={eqFx}
            telemetryRef={telemetryRef}
            onSetParam={handleSetFxParam}
            onSetEnabled={handleSetFxEnabled}
            onClose={() => setOpenEq(null)}
            onSetHint={setHintText}
          />
        );
      })()}
    </div>
    </PaneFocusContext.Provider>
  );
};
