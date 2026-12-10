# StageSense

A Max for Live device that watches your **whole Ableton session** and tells you, per track,
whether to **clip** (waveshaper/saturator), **compress**, or **trim gain** — and to save
**limiting** for the master. One device, dropped on the Master track. No per-track plugins.

Plus: a **FIX button** that actually moves the faders for you, **masking detection** (optional
per-track probes), a **live websocket feed** for visualizers (Prism), an offline **Session
Doctor** for accurate LUFS/true-peak analysis of bounces, and Fogbank **Patchsmith**
(text-to-patch, lives in the fogbank project).

Why M4L and not a VST: a normal VST can only hear its own track. A Max for Live device can
read the entire Live set through the Live API — every track's name, output meter, and device
chain — which is exactly the "keeps context of all the tracks" part.

## What it does

- Maps every track: name → guessed role (kick / snare / bass / vocal / pad / lead / …)
- Watches each track's output meter and derives approximate **peak dB**, **avg dB**, and a
  **crest-factor proxy** (spiky vs sustained) over a rolling 4-second window
- Reads each track's device chain (knows if you already have a Saturator, Compressor, Limiter)
- Applies the staging ruleset and shows a per-track verdict, color-coded:
  - **Clip it** — spiky percussive material peaking hot → shave 2–3 dB of transient with a
    Saturator/clipper instead of turning it down
  - **Compress** — performed/dynamic material (vocals, bass) with wide dynamics → 2–4 dB GR
  - **Trim / raise clip gain** — level problems get fixed at the source, not with dynamics
  - **Limiter on a track** — flagged; limiting belongs on the master, last
  - **Master** — headroom check (~ −6 dB peak before the limiter), squash detection
- **ASK CLAUDE** button — sends the full session snapshot (all tracks, levels, crest, device
  chains) to Claude, which replies with 3–5 prioritized plain-English actions, shown in the panel

All dB numbers are approximations derived from Live's meter envelope — trust the *relationships*
(what's hot, what's spiky, what's squashed), not the second decimal.

## Install

Requires Ableton Live 11/12 **Suite** (or Standard + Max for Live).

**Drag `StageSense.amxd` from this folder onto your Master track.** That's it.

(The device is unfrozen and loads its three `.js` files from the folder it lives in — so keep
`StageSense.amxd` next to them. If you ever move it, move the whole folder.)

Press play — the panel populates as it hears the tracks (it needs audio flowing to meter anything).

### Rebuilding after edits

The device is generated from `StageSense.maxpat` — after editing the patch or wanting a fresh
`.amxd`, run:

```
node build_amxd.js
```

Edits to the `.js` files need no rebuild at all — the engine and UI hot-reload
(`autowatch`/`@watch`), so just save and Live picks them up.

### Claude button setup (optional)

The rule engine works without any of this. For the ASK CLAUDE button:

- Put your Anthropic API key in `%USERPROFILE%\.stagesense-key` (a text file containing only
  the key), **or** set the `ANTHROPIC_API_KEY` environment variable system-wide.
- Needs Node for Max (bundled with Max 8.6+ / Live 12 — nothing to install).
- Click **ASK CLAUDE** while the session is playing; the reply overlays the panel
  (click to dismiss). Each click is one API call (~a cent).

## FIX button

**FIX** applies the level advice for real: every track that's hot or buried gets its volume
fader moved toward target through the Live API. Clip/compress decisions stay yours — FIX only
does gain. After a fix the button becomes **UNDO** (one-click revert to the exact previous
fader values). The slope mapping is approximate, so on a wild session click FIX, let it
re-measure a few seconds, and click again — it converges.

## Masking detection (optional probes)

Drop **StageSense Probe** (same User Library folder) on the tracks you care about — kick,
bass, pads, lead. Each probe reports 4-band levels (lows / low-mids / mids / highs) to the
master device. When two probed tracks sit loud in the same band at the same time, both get
tagged — e.g. `fights Bass in lows` — and the masking info is included in what ASK CLAUDE sees.
No probes = feature silently off.

## Session feed (for Prism & friends)

While StageSense is loaded it broadcasts the full session state as JSON over
`ws://localhost:5198` (~2 frames/sec). Schema and consumer notes: `STAGESENSE_FEED.md`.
Quick test in any browser console:
`new WebSocket("ws://localhost:5198").onmessage = e => console.log(JSON.parse(e.data))`

## Session Doctor (offline, accurate)

The live panel is approximate; the Doctor is not. Export a bounce (WAV) and run:

```
node doctor.js "path\to\bounce.wav"                      # analyze
node doctor.js "path\to\bounce.wav" "reference.wav"      # compare against a track you love
```

Real ITU-R BS.1770 loudness (K-weighted, gated — verified against the 997 Hz reference tone),
short-term max, ~true peak (4x interpolation), crest factor, and spectral balance across six
bands. With a reference it prints you-vs-ref deltas. If an API key is present it ends with a
Claude mastering report; writes `<bounce>.stagesense-report.md` either way. `--no-claude` skips
the API call.

## Fogbank Patchsmith (text-to-patch)

Lives in the fogbank project: `node ..\fogbank\patchsmith.js "a foghorn like a container ship
in the rain"` → writes a `.fogbank` preset (validated against the real parameter catalog) into
`fogbank\presets_generated\`; load it from Fogbank's preset menu.

## The ruleset (also useful without the device)

| Situation | Do this |
|---|---|
| Kick/snare/drums, spiky (high crest), peaking hot | **Clip**: shave 2–3 dB of transient with Saturator/clipper, then trim to target |
| Vocal/bass, dynamics all over the place | **Compress**: 2–4 dB gain reduction, medium attack |
| Any track simply too loud/quiet | **Clip gain** at the source — never fix level with dynamics |
| Limiter on an individual track | Move it — limit only on the **master**, last in chain |
| Rough peak targets | kick ≈ −10 dB, snare/bass/vocal ≈ −12, pads/hats ≈ −16, **master ≈ −6 into the limiter** |
| Loudness maximizing | Master only, order: clip → limit, watching short-term LUFS |

## Files

- `StageSense.amxd` — **the master device** (also installed in your Ableton User Library)
- `StageSenseProbe.amxd` — optional per-track probe for masking detection
- `StageSense.maxpat` / `StageSenseProbe.maxpat` — device source patches
- `build_amxd.js` — packages the `.maxpat`s into `.amxd`s (`node build_amxd.js`)
- `stagesense_engine.js` — Live API scanner, metering math, ruleset, FIX, masking
- `stagesense_display.js` — the panel UI (jsui)
- `stagesense_probe.js` — probe-side band reporter
- `stagesense_claude.js` — bridge: Claude advisor + websocket session feed (node.script, no npm deps)
- `doctor.js` — offline Session Doctor (BS.1770 LUFS, true peak, spectrum, reference compare)
- `STAGESENSE_FEED.md` — websocket feed contract for consumers (Prism)

## Troubleshooting

- **Panel says "Listening…" forever** → press play; meters only move with audio. Also check the
  Max console (edit the device → Max Console) for `StageSense: watching N tracks`.
- **Device loads blank / objects error** → open the Max console (edit button on the device) and
  read the error — the device is built from `StageSense.maxpat`, so the fix is an edit to the patch and `node build_amxd.js`.
- **ASK CLAUDE says no key** → see Claude setup above; restart Live after setting an env var.
- **Track renamed/added and advice looks stale** → it rescans every 5 s automatically.

## v2 ideas

- Optional per-track probe device for true RMS/LUFS crest factor (the meter proxy is coarse)
- Real short-term LUFS on the master
- Genre profiles (club vs streaming targets)
- Advice history / "what changed since last ask"
