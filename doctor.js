#!/usr/bin/env node
// StageSense Session Doctor — offline bounce analyzer. Accurate where the live panel is
// approximate: real ITU-R BS.1770 loudness (K-weighting + gating), true-peak estimate,
// crest factor, spectral balance, and optional comparison against a reference track.
// Ends with a Claude mastering report if an API key is available.
//
// Usage:
//   node doctor.js <mix.wav> [reference.wav] [--no-claude]
//
// Plain Node, no npm dependencies. WAV input (16/24/32-bit PCM or 32/64-bit float).
// Export your bounce from Live: File > Export Audio/Video (WAV, no dither needed for analysis).

"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const https = require("https");

// ---------------------------------------------------------------- WAV decoding

function decodeWav(file) {
    const buf = fs.readFileSync(file);
    if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
        throw new Error(file + " is not a RIFF/WAVE file");
    }
    let pos = 12, fmt = null, dataOff = -1, dataLen = 0;
    while (pos + 8 <= buf.length) {
        const id = buf.toString("ascii", pos, pos + 4);
        const size = buf.readUInt32LE(pos + 4);
        if (id === "fmt ") {
            fmt = {
                tag: buf.readUInt16LE(pos + 8),
                channels: buf.readUInt16LE(pos + 10),
                sampleRate: buf.readUInt32LE(pos + 12),
                bits: buf.readUInt16LE(pos + 22)
            };
            if (fmt.tag === 0xfffe && size >= 40) fmt.tag = buf.readUInt16LE(pos + 32); // extensible
        } else if (id === "data") {
            dataOff = pos + 8;
            dataLen = Math.min(size, buf.length - dataOff);
        }
        pos += 8 + size + (size % 2);
    }
    if (!fmt || dataOff < 0) throw new Error("missing fmt/data chunk in " + file);

    const bytes = fmt.bits / 8;
    const frames = Math.floor(dataLen / (bytes * fmt.channels));
    const ch = [];
    for (let c = 0; c < fmt.channels; c++) ch.push(new Float32Array(frames));

    for (let i = 0; i < frames; i++) {
        for (let c = 0; c < fmt.channels; c++) {
            const off = dataOff + (i * fmt.channels + c) * bytes;
            let v;
            if (fmt.tag === 3) { // float
                v = fmt.bits === 64 ? buf.readDoubleLE(off) : buf.readFloatLE(off);
            } else if (fmt.bits === 16) {
                v = buf.readInt16LE(off) / 32768;
            } else if (fmt.bits === 24) {
                v = ((buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16)) << 8 >> 8) / 8388608;
            } else if (fmt.bits === 32) {
                v = buf.readInt32LE(off) / 2147483648;
            } else {
                throw new Error("unsupported bit depth: " + fmt.bits);
            }
            ch[c][i] = v;
        }
    }
    return { channels: ch, sampleRate: fmt.sampleRate, frames, file };
}

// ---------------------------------------------------------------- biquads (K-weighting)

function biquadHighShelf(fs_, f0, gainDb, Q) {
    const A = Math.pow(10, gainDb / 40), w0 = 2 * Math.PI * f0 / fs_;
    const cos = Math.cos(w0), alpha = Math.sin(w0) / (2 * Q), sA = Math.sqrt(A);
    const a0 = (A + 1) - (A - 1) * cos + 2 * sA * alpha;
    return {
        b0: A * ((A + 1) + (A - 1) * cos + 2 * sA * alpha) / a0,
        b1: -2 * A * ((A - 1) + (A + 1) * cos) / a0,
        b2: A * ((A + 1) + (A - 1) * cos - 2 * sA * alpha) / a0,
        a1: 2 * ((A - 1) - (A + 1) * cos) / a0,
        a2: ((A + 1) - (A - 1) * cos - 2 * sA * alpha) / a0
    };
}

function biquadHighPass(fs_, f0, Q) {
    const w0 = 2 * Math.PI * f0 / fs_;
    const cos = Math.cos(w0), alpha = Math.sin(w0) / (2 * Q);
    const a0 = 1 + alpha;
    return {
        b0: (1 + cos) / 2 / a0,
        b1: -(1 + cos) / a0,
        b2: (1 + cos) / 2 / a0,
        a1: -2 * cos / a0,
        a2: (1 - alpha) / a0
    };
}

function makeFilterState(coeffs) { return { c: coeffs, x1: 0, x2: 0, y1: 0, y2: 0 }; }

function filterSample(st, x) {
    const c = st.c;
    const y = c.b0 * x + c.b1 * st.x1 + c.b2 * st.x2 - c.a1 * st.y1 - c.a2 * st.y2;
    st.x2 = st.x1; st.x1 = x;
    st.y2 = st.y1; st.y1 = y;
    return y;
}

// ---------------------------------------------------------------- loudness (BS.1770)

function analyzeLoudness(wav) {
    const fs_ = wav.sampleRate;
    // BS.1770 K-weighting stage coefficients (designed at the file's sample rate)
    const shelf = biquadHighShelf(fs_, 1681.9744509555319, 3.999843853973347, 0.7071752369554193);
    const hp = biquadHighPass(fs_, 38.13547087613982, 0.5003270373253953);

    const chunkLen = Math.round(fs_ * 0.1); // 100 ms granularity
    const nChunks = Math.floor(wav.frames / chunkLen);
    const chunkMS = new Float64Array(nChunks); // summed mean-square across channels

    let sumSqRaw = 0, peakRaw = 0, truePeak = 0;

    for (let c = 0; c < wav.channels.length; c++) {
        const s = wav.channels[c];
        const f1 = makeFilterState(shelf), f2 = makeFilterState(hp);
        let p0 = 0, p1 = 0, p2 = 0; // raw history for true-peak interpolation
        for (let i = 0; i < s.length; i++) {
            const raw = s[i];
            const a = Math.abs(raw);
            if (a > peakRaw) peakRaw = a;
            sumSqRaw += raw * raw;
            // ~4x true-peak estimate via Catmull-Rom between p1..p2
            if (i >= 3) {
                for (let t = 0.25; t < 1; t += 0.25) {
                    const t2 = t * t, t3 = t2 * t;
                    const v = 0.5 * ((2 * p1) + (-p0 + p2) * t +
                        (2 * p0 - 5 * p1 + 4 * p2 - raw) * t2 + (-p0 + 3 * p1 - 3 * p2 + raw) * t3);
                    const av = Math.abs(v);
                    if (av > truePeak) truePeak = av;
                }
            }
            p0 = p1; p1 = p2; p2 = raw;
            const k = filterSample(f2, filterSample(f1, raw));
            const ci = (i / chunkLen) | 0;
            if (ci < nChunks) chunkMS[ci] += k * k;
        }
    }
    if (peakRaw > truePeak) truePeak = peakRaw;
    for (let j = 0; j < nChunks; j++) chunkMS[j] /= chunkLen; // per-chunk summed-channel mean square

    const loud = (ms) => -0.691 + 10 * Math.log10(ms + 1e-12);

    // momentary: 400 ms = 4 chunks, hop 100 ms
    const blocks = [];
    for (let j = 0; j + 4 <= nChunks; j++) {
        blocks.push((chunkMS[j] + chunkMS[j + 1] + chunkMS[j + 2] + chunkMS[j + 3]) / 4);
    }
    // gating: absolute -70 LUFS, then relative -10 LU
    const abs = blocks.filter((ms) => loud(ms) > -70);
    let integrated = -Infinity;
    if (abs.length) {
        const relThresh = loud(abs.reduce((a, b) => a + b, 0) / abs.length) - 10;
        const rel = abs.filter((ms) => loud(ms) > relThresh);
        if (rel.length) integrated = loud(rel.reduce((a, b) => a + b, 0) / rel.length);
    }
    // short-term max: 3 s = 30 chunks, hop 100 ms
    let stMax = -Infinity;
    for (let j = 0; j + 30 <= nChunks; j++) {
        let acc = 0;
        for (let m = 0; m < 30; m++) acc += chunkMS[j + m];
        const l = loud(acc / 30);
        if (l > stMax) stMax = l;
    }

    const nSamples = wav.frames * wav.channels.length;
    const rmsDb = 10 * Math.log10(sumSqRaw / Math.max(1, nSamples) + 1e-12);
    const peakDb = 20 * Math.log10(peakRaw + 1e-12);
    return {
        integratedLufs: round1(integrated),
        shortTermMaxLufs: round1(stMax),
        truePeakDbtp: round1(20 * Math.log10(truePeak + 1e-12)),
        samplePeakDb: round1(peakDb),
        crestDb: round1(peakDb - rmsDb),
        durationSec: round1(wav.frames / fs_)
    };
}

// ---------------------------------------------------------------- spectrum

function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            let t = re[i]; re[i] = re[j]; re[j] = t;
            t = im[i]; im[i] = im[j]; im[j] = t;
        }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const ang = -2 * Math.PI / len;
        const wr = Math.cos(ang), wi = Math.sin(ang);
        for (let i = 0; i < n; i += len) {
            let cwr = 1, cwi = 0;
            for (let k = 0; k < len / 2; k++) {
                const ur = re[i + k], ui = im[i + k];
                const vr = re[i + k + len / 2] * cwr - im[i + k + len / 2] * cwi;
                const vi = re[i + k + len / 2] * cwi + im[i + k + len / 2] * cwr;
                re[i + k] = ur + vr; im[i + k] = ui + vi;
                re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
                const nwr = cwr * wr - cwi * wi;
                cwi = cwr * wi + cwi * wr; cwr = nwr;
            }
        }
    }
}

const BANDS = [
    { name: "sub",      lo: 20,   hi: 60 },
    { name: "bass",     lo: 60,   hi: 120 },
    { name: "low-mids", lo: 120,  hi: 350 },
    { name: "mids",     lo: 350,  hi: 2000 },
    { name: "presence", lo: 2000, hi: 6000 },
    { name: "air",      lo: 6000, hi: 20000 }
];

function analyzeSpectrum(wav) {
    const N = 4096, hop = 2048;
    const fs_ = wav.sampleRate;
    const win = new Float64Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);

    const bandE = new Float64Array(BANDS.length);
    const re = new Float64Array(N), im = new Float64Array(N);
    const chs = wav.channels;
    let windows = 0;
    // cap work on very long files: analyze at most ~2000 windows, spread evenly
    const total = Math.floor((wav.frames - N) / hop);
    const stride = Math.max(1, Math.floor(total / 2000));

    for (let w = 0; w < total; w += stride) {
        const off = w * hop;
        for (let i = 0; i < N; i++) {
            let m = 0;
            for (let c = 0; c < chs.length; c++) m += chs[c][off + i];
            re[i] = (m / chs.length) * win[i];
            im[i] = 0;
        }
        fft(re, im);
        for (let k = 1; k < N / 2; k++) {
            const f = k * fs_ / N;
            const e = re[k] * re[k] + im[k] * im[k];
            for (let b = 0; b < BANDS.length; b++) {
                if (f >= BANDS[b].lo && f < BANDS[b].hi) { bandE[b] += e; break; }
            }
        }
        windows++;
    }
    let totalE = 0;
    for (let b = 0; b < BANDS.length; b++) totalE += bandE[b];
    return BANDS.map((b, i) => ({
        name: b.name,
        share: totalE > 0 ? bandE[i] / totalE : 0,
        db: round1(10 * Math.log10((bandE[i] + 1e-18) / (totalE + 1e-18)))
    }));
}

// ---------------------------------------------------------------- report

function round1(x) { return Number.isFinite(x) ? Math.round(x * 10) / 10 : x; }

function analyzeFile(file) {
    process.stdout.write("analyzing " + path.basename(file) + " ... ");
    const wav = decodeWav(file);
    const loudness = analyzeLoudness(wav);
    const spectrum = analyzeSpectrum(wav);
    console.log("done (" + loudness.durationSec + "s, " + wav.sampleRate + "Hz)");
    return { file: path.basename(file), ...loudness, spectrum };
}

function fmtMetrics(m) {
    const lines = [
        "integrated loudness : " + m.integratedLufs + " LUFS",
        "short-term max      : " + m.shortTermMaxLufs + " LUFS",
        "true peak (approx)  : " + m.truePeakDbtp + " dBTP",
        "sample peak         : " + m.samplePeakDb + " dB",
        "crest factor        : " + m.crestDb + " dB",
        "spectral balance    : " + m.spectrum.map((b) => b.name + " " + b.db + "dB").join("  ")
    ];
    return lines.join("\n");
}

function compare(mix, ref) {
    const rows = [
        ["integrated LUFS", mix.integratedLufs, ref.integratedLufs, round1(mix.integratedLufs - ref.integratedLufs) + " LU"],
        ["short-term max", mix.shortTermMaxLufs, ref.shortTermMaxLufs, round1(mix.shortTermMaxLufs - ref.shortTermMaxLufs) + " LU"],
        ["true peak", mix.truePeakDbtp, ref.truePeakDbtp, round1(mix.truePeakDbtp - ref.truePeakDbtp) + " dB"],
        ["crest", mix.crestDb, ref.crestDb, round1(mix.crestDb - ref.crestDb) + " dB"]
    ];
    for (let b = 0; b < mix.spectrum.length; b++) {
        rows.push([
            mix.spectrum[b].name + " balance",
            mix.spectrum[b].db, ref.spectrum[b].db,
            round1(mix.spectrum[b].db - ref.spectrum[b].db) + " dB"
        ]);
    }
    return rows;
}

// ---------------------------------------------------------------- Claude

function getKey() {
    if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY.trim();
    try { return fs.readFileSync(path.join(os.homedir(), ".stagesense-key"), "utf8").trim(); }
    catch (e) { return null; }
}

function askClaude(key, payload) {
    const system =
        "You are a mastering engineer reviewing measurements of a bounced mix. You get " +
        "integrated LUFS, short-term max, true peak, crest factor, and spectral balance " +
        "(band energy in dB relative to total) — and possibly the same for a reference track. " +
        "Write a short plain-English report: 1) verdict in one sentence, 2) the 3-4 things to " +
        "fix ranked by impact with concrete dB amounts, 3) loudness guidance (club masters " +
        "commonly land ~-8 to -6 LUFS integrated, streaming ~-14 to -9; true peak should stay " +
        "<= -1 dBTP). If a reference is included, phrase advice relative to it. No headings " +
        "beyond simple lines, no filler.";
    const body = JSON.stringify({
        model: "claude-opus-4-8",
        max_tokens: 1200,
        system,
        messages: [{ role: "user", content: "Measurements:\n" + JSON.stringify(payload, null, 2) }]
    });
    return new Promise((resolve, reject) => {
        const req = https.request({
            hostname: "api.anthropic.com", path: "/v1/messages", method: "POST",
            headers: {
                "content-type": "application/json",
                "x-api-key": key,
                "anthropic-version": "2023-06-01",
                "content-length": Buffer.byteLength(body)
            },
            timeout: 90000
        }, (res) => {
            let raw = "";
            res.on("data", (c) => raw += c);
            res.on("end", () => {
                try {
                    const json = JSON.parse(raw);
                    if (res.statusCode !== 200) return reject(new Error((json.error && json.error.message) || ("HTTP " + res.statusCode)));
                    resolve((json.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim());
                } catch (e) { reject(new Error("bad API response")); }
            });
        });
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", reject);
        req.write(body);
        req.end();
    });
}

// ---------------------------------------------------------------- main

async function main() {
    const args = process.argv.slice(2).filter((a) => a !== "--no-claude");
    const noClaude = process.argv.includes("--no-claude");
    if (!args.length) {
        console.log("usage: node doctor.js <mix.wav> [reference.wav] [--no-claude]");
        process.exit(1);
    }

    const mix = analyzeFile(args[0]);
    const ref = args[1] ? analyzeFile(args[1]) : null;

    console.log("\n=== " + mix.file + " ===");
    console.log(fmtMetrics(mix));

    let compareRows = null;
    if (ref) {
        console.log("\n=== vs reference: " + ref.file + " ===");
        compareRows = compare(mix, ref);
        for (const r of compareRows) {
            console.log(String(r[0]).padEnd(18) + " you: " + String(r[1]).padEnd(7) +
                        " ref: " + String(r[2]).padEnd(7) + " diff: " + r[3]);
        }
    }

    let claudeReport = null;
    const key = noClaude ? null : getKey();
    if (key) {
        process.stdout.write("\nasking Claude ... ");
        try {
            claudeReport = await askClaude(key, { mix, reference: ref });
            console.log("\n\n=== Claude mastering report ===\n" + claudeReport);
        } catch (e) {
            console.log("failed (" + e.message + ")");
        }
    } else if (!noClaude) {
        console.log("\n(no API key found — skipping Claude report; see README)");
    }

    // write the report next to the input
    const out = args[0].replace(/\.wav$/i, "") + ".stagesense-report.md";
    const md = [
        "# Session Doctor — " + mix.file,
        "",
        "```", fmtMetrics(mix), "```",
        ref ? "\n## vs " + ref.file + "\n\n| metric | you | ref | diff |\n|---|---|---|---|\n" +
            compareRows.map((r) => "| " + r.join(" | ") + " |").join("\n") : "",
        claudeReport ? "\n## Claude mastering report\n\n" + claudeReport : "",
        "\n*True peak is a 4x-interpolation estimate; all other loudness figures follow ITU-R BS.1770 (K-weighting, gated).*"
    ].join("\n");
    fs.writeFileSync(out, md);
    console.log("\nreport written: " + out);
}

main().catch((e) => { console.error("error: " + e.message); process.exit(1); });
