// StageSense engine — lives inside the StageSense M4L device (drop it on the Master track).
// Reads every track in the Live set via the Live API: names, output meters, device chains.
// Applies a simple gain-staging ruleset (clip vs compress vs limit) and streams advice
// to the jsui display. On "ask", builds a session snapshot for the Claude advisor.
//
// Meter values from the Live API are a smoothed peak envelope (0..1), not true RMS.
// We convert to approximate dB and derive a crest-factor PROXY from the ratio of the
// envelope's max to its mean over a rolling window. Good enough to tell "spiky" from
// "sustained" — treat all dB numbers as approximate.

autowatch = 1;
inlets = 1;
outlets = 2; // 0: "advice"/"fixed"/"unfixed" -> jsui   1: "prompt"/"state" -> node.script (Claude + feed)

var TICK_MS = 500;
var WINDOW = 8;       // 8 ticks = 4 second rolling window
var RESCAN_MS = 5000;
var MAX_TRACKS = 32;

var tracks = [];
var masterState = null;
var tickTask = null;
var rescanTask = null;
var started = false;
var lastSig = "";
var lastPayload = null;

// ---------------------------------------------------------------- lifecycle

function bang() { // fired by live.thisdevice once the Live API is ready
    if (started) return;
    started = true;
    rebuild();
    tickTask = new Task(tick, this);
    tickTask.interval = TICK_MS;
    tickTask.repeat();
    rescanTask = new Task(maybeRescan, this);
    rescanTask.interval = RESCAN_MS;
    rescanTask.repeat();
    post("StageSense: watching " + tracks.length + " tracks\n");
}

function releaseObs(t) {
    if (t && t.obs) {
        try { t.obs.property = ""; } catch (e) {}
        t.obs = null;
    }
}

function rebuild() {
    var i;
    for (i = 0; i < tracks.length; i++) releaseObs(tracks[i]);
    if (masterState) releaseObs(masterState);
    tracks = [];

    var ls = new LiveAPI("live_set");
    var count = ls.getcount("tracks");
    for (i = 0; i < count && i < MAX_TRACKS; i++) {
        var t = makeTrack("live_set tracks " + i, i);
        if (t) tracks.push(t);
    }
    masterState = makeTrack("live_set master_track", -1);
    lastSig = signature();
}

function signature() {
    var ls = new LiveAPI("live_set");
    var count = ls.getcount("tracks");
    var names = [];
    for (var i = 0; i < count && i < MAX_TRACKS; i++) {
        var a = new LiveAPI("live_set tracks " + i);
        names.push(String(a.get("name")));
    }
    return count + "|" + names.join(",");
}

function maybeRescan() {
    var sig = signature();
    if (sig !== lastSig) {
        rebuild();
        post("StageSense: tracks changed, rescanned (" + tracks.length + ")\n");
    }
}

// ---------------------------------------------------------------- tracks

function makeTrack(path, idx) {
    var api = new LiveAPI(path);
    if (!api.id || Number(api.id) === 0) return null;
    var name = (idx < 0) ? "MASTER" : String(api.get("name"));
    if (idx >= 0) {
        var hasAudio = Number(api.get("has_audio_output"));
        if (!hasAudio) return null; // pure MIDI routing track, nothing to meter
    }
    var t = {
        path: path, idx: idx, name: name,
        type: (idx < 0) ? "master" : classify(name),
        devices: listDevices(api),
        frameMax: 0, frameSum: 0, frameN: 0,
        maxWin: [], meanWin: [],
        obs: null
    };
    t.obs = new LiveAPI(makeMeterCallback(t), path);
    t.obs.property = "output_meter_left";
    return t;
}

function makeMeterCallback(t) {
    return function (args) {
        var v = args[1];
        if (typeof v !== "number") return;
        if (v > t.frameMax) t.frameMax = v;
        t.frameSum += v;
        t.frameN++;
    };
}

function listDevices(api) {
    var out = [];
    try {
        var ids = api.get("devices");
        if (!ids || !ids.length) return out;
        var d = new LiveAPI();
        for (var j = 1; j < ids.length; j += 2) {
            d.id = ids[j];
            var cn = String(d.get("class_name"));
            if (cn && cn !== "0") out.push(cn);
        }
    } catch (e) {}
    return out;
}

function classify(name) {
    var n = name.toLowerCase();
    if (/bass|sub|808/.test(n)) return "bass";
    if (/kick|\bbd\b/.test(n)) return "kick";
    if (/snare|clap|\bsd\b|rim/.test(n)) return "snare";
    if (/hat|\bhh\b|cymbal|ride|crash|shaker|tamb/.test(n)) return "hats";
    if (/perc|conga|bongo|tom/.test(n)) return "perc";
    if (/drum|beat|kit|top loop/.test(n)) return "drums";
    if (/vox|voc|vocal|voice|acap/.test(n)) return "vocal";
    if (/pad|string|atmo|ambien|texture|chord|keys|piano|organ/.test(n)) return "pad";
    if (/lead|synth|pluck|arp|melody|saw/.test(n)) return "lead";
    if (/fx|riser|sweep|impact|downlifter|noise/.test(n)) return "fx";
    return "other";
}

// approximate peak-target profiles (dB, envelope-based) per track type
var PROFILES = {
    kick:  { peak: -10, kind: "perc" },
    snare: { peak: -12, kind: "perc" },
    hats:  { peak: -16, kind: "perc" },
    perc:  { peak: -14, kind: "perc" },
    drums: { peak: -10, kind: "perc" },
    bass:  { peak: -12, kind: "sustain" },
    vocal: { peak: -10, kind: "dynamic" },
    pad:   { peak: -16, kind: "sustain" },
    lead:  { peak: -13, kind: "dynamic" },
    fx:    { peak: -16, kind: "any" },
    other: { peak: -13, kind: "any" },
    master:{ peak: -6,  kind: "master" }
};

// ---------------------------------------------------------------- metering math

// Live's output_meter_left is nonlinear; ~0.85 = 0 dB, roughly linear-in-dB below.
function meterToDb(v) {
    if (v <= 0.005) return -70;
    var db = 68.2 * (v - 0.85);
    return Math.max(-70, Math.min(6, db));
}

function windowStats(t) {
    var i, mx = 0, sum = 0, n = 0;
    for (i = 0; i < t.maxWin.length; i++) if (t.maxWin[i] > mx) mx = t.maxWin[i];
    for (i = 0; i < t.meanWin.length; i++) { sum += t.meanWin[i]; n++; }
    var mean = n ? sum / n : 0;
    var peak = meterToDb(mx);
    var avg = meterToDb(mean);
    return { peak: r1(peak), avg: r1(avg), crest: r1(Math.max(0, peak - avg)) };
}

function r1(x) { return Math.round(x * 10) / 10; }

// ---------------------------------------------------------------- ruleset

function hasDev(t, re) {
    for (var i = 0; i < t.devices.length; i++) if (re.test(t.devices[i])) return true;
    return false;
}

function advise(t, s) {
    var p = PROFILES[t.type] || PROFILES.other;
    var hasComp = hasDev(t, /Compressor|Glue|MultibandDynamics/i);
    var hasLim = hasDev(t, /Limiter/i);
    var hasSat = hasDev(t, /Saturator|Overdrive|Pedal|Amp|Redux|Erosion|DrumBuss/i);

    if (s.peak < -55) return { text: "idle", sev: "idle" };

    if (t.type === "master") {
        if (s.peak > -3) return { text: "Hot into master — pull bus levels, aim ~-6 peak before limiting", sev: "hot" };
        if (s.crest < 3 && (hasLim || hasSat)) return { text: "Squashed — back off the limiter/clipper, let it breathe", sev: "warn" };
        if (s.peak < -12) return { text: "Healthy headroom (" + r1(-6 - s.peak) + "dB spare) — limit last, gently", sev: "ok" };
        return { text: "Good staging — " + r1(Math.abs(s.peak)) + "dB below clip", sev: "ok" };
    }

    var diff = s.peak - p.peak;

    if (hasLim) return { text: "Limiter on a track — save limiting for the master; clip or compress here", sev: "warn" };

    if (diff > 6) return { text: "Way hot — trim clip gain " + r1(diff) + "dB (aim ~" + p.peak + ")", sev: "hot" };

    if (diff > 2) {
        if (p.kind === "perc" && s.crest > 5) {
            var how = hasSat ? "drive your Saturator" : "add a Saturator/clipper";
            return { text: "Clip it — shave 2-3dB of transient (" + how + "), then trim to ~" + p.peak, sev: "warn" };
        }
        return { text: "Trim -" + r1(diff) + "dB clip gain (aim ~" + p.peak + ")", sev: "warn" };
    }

    if (diff < -10) return { text: "Quiet — raise ~" + r1(-diff - 4) + "dB, don't fix it at the fader later", sev: "info" };

    if (p.kind === "dynamic" && s.crest > 8) {
        return { text: "Wild dynamics — compress 2-4dB GR, medium attack" + (hasComp ? "" : " (add a compressor)"), sev: "warn" };
    }

    if (p.kind === "sustain" && s.crest < 1.5 && hasComp) {
        return { text: "Flat — possibly over-compressed, ease off the GR", sev: "info" };
    }

    return { text: "OK", sev: "ok" };
}

// ---------------------------------------------------------------- FIX (auto-stage)

// Applies the level part of the advice for real: moves each offending track's volume
// fader toward its target via the Live API. Clip/compress calls are left to the human —
// only gain trims are automated. One snapshot of prior values is kept for undo.
var lastFix = null;

function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }

// Live's volume fader: ~0.85 = 0 dB, ~+6 dB at 1.0 (≈40 dB/unit up top, steeper below).
// The slope is approximate — FIX converges because it applies the *measured* delta and
// can simply be clicked again.
function dbSlope(v) { return v > 0.4 ? 40 : 60; }

function fix() {
    var changes = [];
    for (var i = 0; i < tracks.length; i++) {
        var t = tracks[i];
        var s = windowStats(t);
        if (s.peak < -55) continue;
        var p = PROFILES[t.type] || PROFILES.other;
        var diff = s.peak - p.peak;
        var deltaDb = 0;
        if (diff > 2) deltaDb = -diff;            // hot: bring down to target
        else if (diff < -10) deltaDb = -diff - 4; // quiet: bring up, leave margin
        if (!deltaDb) continue;
        try {
            var vol = new LiveAPI(t.path + " mixer_device volume");
            var cur = Number(vol.get("value"));
            var next = clamp(cur + deltaDb / dbSlope(cur), 0, 1);
            vol.set("value", next);
            changes.push({ path: t.path, old: cur });
        } catch (e) {}
    }
    lastFix = changes.length ? changes : null;
    post("StageSense: staged " + changes.length + " tracks\n");
    outlet(0, "fixed", changes.length);
}

function unfix() {
    if (!lastFix) { outlet(0, "unfixed", 0); return; }
    for (var i = 0; i < lastFix.length; i++) {
        try {
            var vol = new LiveAPI(lastFix[i].path + " mixer_device volume");
            vol.set("value", lastFix[i].old);
        } catch (e) {}
    }
    outlet(0, "unfixed", lastFix.length);
    lastFix = null;
}

// ---------------------------------------------------------------- masking (band probes)

// Optional: StageSense Probe devices on individual tracks report 4-band levels here
// (via [send stagesense_bands] -> "bands" <trackname> v1 v2 v3 v4). When two probed
// tracks sit loud in the same low/low-mid/mid band at the same time, they get tagged.
var BAND_NAMES = ["lows", "low-mids", "mids", "highs"];
var bandData = {};  // trackname -> {v:[4], age}
var maskEMA = {};   // "a|b|band" -> smoothed co-occupancy

function bands() {
    var a = arrayfromargs(arguments); // <name> v1 v2 v3 v4
    if (a.length < 5) return;
    bandData[String(a[0])] = {
        v: [Number(a[1]), Number(a[2]), Number(a[3]), Number(a[4])], age: 0
    };
}

function detectMasking(out) {
    var k, i, j, names = [];
    for (k in bandData) {
        bandData[k].age++;
        if (bandData[k].age > 12) delete bandData[k];
        else names.push(k);
    }
    for (k in maskEMA) { maskEMA[k] *= 0.9; if (maskEMA[k] < 0.05) delete maskEMA[k]; }
    for (var b = 0; b < 3; b++) { // lows, low-mids, mids — where masking hurts
        var loud = [];
        for (i = 0; i < names.length; i++) if (bandData[names[i]].v[b] > 0.25) loud.push(names[i]);
        for (i = 0; i < loud.length; i++) for (j = i + 1; j < loud.length; j++) {
            maskEMA[loud[i] + "|" + loud[j] + "|" + b] =
                (maskEMA[loud[i] + "|" + loud[j] + "|" + b] || 0) + 0.1;
        }
    }
    for (k in maskEMA) {
        if (maskEMA[k] < 0.45) continue;
        var parts = k.split("|");
        var band = BAND_NAMES[Number(parts[2])];
        tagMask(out, parts[0], parts[1], band);
        tagMask(out, parts[1], parts[0], band);
    }
}

function tagMask(out, name, other, band) {
    for (var i = 0; i < out.length; i++) {
        if (out[i].name === name && !out[i].mask) {
            out[i].mask = "fights " + other + " in " + band;
            return;
        }
    }
}

// ---------------------------------------------------------------- tick / output

function tick() {
    var out = [];
    for (var i = 0; i < tracks.length; i++) {
        var t = tracks[i];
        rollWindow(t);
        var s = windowStats(t);
        var a = advise(t, s);
        out.push({ name: t.name, type: t.type, peak: s.peak, avg: s.avg, crest: s.crest,
                   advice: a.text, sev: a.sev, devices: t.devices });
    }
    var m = null;
    if (masterState) {
        rollWindow(masterState);
        var ms = windowStats(masterState);
        var ma = advise(masterState, ms);
        m = { peak: ms.peak, avg: ms.avg, crest: ms.crest, advice: ma.text, sev: ma.sev };
    }
    detectMasking(out);
    lastPayload = { tracks: out, master: m };
    var json = JSON.stringify(lastPayload);
    outlet(0, "advice", json);
    outlet(1, "state", json); // live feed -> websocket bridge (Prism etc.)
}

function rollWindow(t) {
    var mean = t.frameN ? t.frameSum / t.frameN : 0;
    t.maxWin.push(t.frameMax);
    t.meanWin.push(mean);
    if (t.maxWin.length > WINDOW) t.maxWin.shift();
    if (t.meanWin.length > WINDOW) t.meanWin.shift();
    t.frameMax = 0; t.frameSum = 0; t.frameN = 0;
}

// ---------------------------------------------------------------- Claude ask

function ask() {
    if (!lastPayload) return;
    var lines = [];
    for (var i = 0; i < lastPayload.tracks.length; i++) {
        var t = lastPayload.tracks[i];
        if (t.sev === "idle") continue;
        lines.push(t.name + " [" + t.type + "] peak " + t.peak + "dB, avg " + t.avg +
                   "dB, crest~" + t.crest + "dB, devices: " +
                   (t.devices.length ? t.devices.join("/") : "none") +
                   (t.mask ? (", MASKING: " + t.mask) : ""));
    }
    var m = lastPayload.master;
    var summary = "TRACKS:\n" + lines.join("\n") +
        (m ? ("\nMASTER: peak " + m.peak + "dB, avg " + m.avg + "dB, crest~" + m.crest + "dB") : "");
    outlet(1, "prompt", summary);
}
