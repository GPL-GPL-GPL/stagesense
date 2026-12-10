// StageSense display — jsui panel (740 x 165, fits Live's device height).
// Receives "advice" <json> from the engine and renders per-track staging verdicts.
// Click ASK CLAUDE to send the session snapshot to the Claude advisor; the reply
// is shown as an overlay (click anywhere to dismiss).

inlets = 1;
outlets = 1; // "ask" -> engine

mgraphics.init();
mgraphics.relative_coords = 0;
mgraphics.autofill = 0;

var W = 740, H = 165;
var data = null;
var claudeText = null;
var pending = false;
var canUndo = false;
var flash = null;      // transient status text
var flashTask = null;

var COL = {
    bg:     [0.075, 0.08, 0.095, 1],
    panel:  [0.10, 0.11, 0.13, 1],
    line:   [1, 1, 1, 0.06],
    title:  [0.95, 0.93, 0.88, 1],
    dim:    [1, 1, 1, 0.45],
    text:   [0.88, 0.88, 0.86, 1],
    ok:     [0.45, 0.85, 0.55, 1],
    info:   [0.55, 0.75, 0.95, 1],
    warn:   [0.95, 0.72, 0.30, 1],
    hot:    [0.95, 0.38, 0.32, 1],
    idle:   [1, 1, 1, 0.22],
    accent: [0.95, 0.62, 0.25, 1],
    barBg:  [1, 1, 1, 0.08]
};

var BTN = { x: W - 108, y: 7, w: 100, h: 22 };          // ASK CLAUDE
var FIXBTN = { x: W - 108 - 66, y: 7, w: 58, h: 22 };   // FIX / UNDO

function sevColor(s) {
    if (s === "ok") return COL.ok;
    if (s === "warn") return COL.warn;
    if (s === "hot") return COL.hot;
    if (s === "info") return COL.info;
    return COL.idle;
}

function advice(json) {
    try { data = JSON.parse(json); } catch (e) { return; }
    mgraphics.redraw();
}

function claude() {
    var a = arrayfromargs(arguments);
    claudeText = a.join(" ");
    pending = false;
    mgraphics.redraw();
}

function onclick(x, y) {
    if (claudeText) { claudeText = null; mgraphics.redraw(); return; }
    if (inRect(x, y, BTN) && !pending) {
        pending = true;
        mgraphics.redraw();
        outlet(0, "ask");
        return;
    }
    if (inRect(x, y, FIXBTN)) {
        outlet(0, canUndo ? "unfix" : "fix");
    }
}

function inRect(x, y, r) {
    return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

function fixed(n) {
    canUndo = n > 0;
    setFlash(n > 0 ? ("staged " + n + " track" + (n === 1 ? "" : "s") + " — click UNDO to revert") : "nothing to fix");
}

function unfixed(n) {
    canUndo = false;
    setFlash(n > 0 ? "reverted" : "nothing to undo");
}

function setFlash(msg) {
    flash = msg;
    mgraphics.redraw();
    if (flashTask) flashTask.cancel();
    flashTask = new Task(function () { flash = null; mgraphics.redraw(); }, this);
    flashTask.schedule(4000);
}

function paint() {
    var g = mgraphics;
    g.set_source_rgba(COL.bg);
    g.rectangle(0, 0, W, H);
    g.fill();

    // header
    g.select_font_face("Arial", "normal", "bold");
    g.set_font_size(13);
    g.set_source_rgba(COL.title);
    g.move_to(10, 21);
    g.show_text("STAGESENSE");

    g.select_font_face("Arial", "normal", "normal");
    g.set_font_size(9);
    g.set_source_rgba(COL.dim);
    g.move_to(102, 21);
    g.show_text("clip / compress / limit — approx dB");

    // master strip / flash message
    g.set_font_size(10);
    if (flash) {
        g.set_source_rgba(COL.accent);
        g.move_to(250, 21);
        g.show_text(truncate(g, flash, FIXBTN.x - 260));
    } else if (data && data.master) {
        var m = data.master;
        g.set_source_rgba(sevColor(m.sev));
        var mt = "MASTER  " + m.peak + "dB pk   " + m.advice;
        g.move_to(250, 21);
        g.show_text(truncate(g, mt, FIXBTN.x - 260));
    }

    // FIX / UNDO button
    g.set_source_rgba(canUndo ? COL.info : COL.ok);
    roundRect(g, FIXBTN.x, FIXBTN.y, FIXBTN.w, FIXBTN.h, 4);
    g.set_line_width(1.2);
    g.stroke();
    g.set_font_size(10);
    g.select_font_face("Arial", "normal", "bold");
    g.move_to(FIXBTN.x + (canUndo ? 12 : 19), FIXBTN.y + 15);
    g.show_text(canUndo ? "UNDO" : "FIX");

    // ASK CLAUDE button
    g.set_source_rgba(pending ? COL.dim : COL.accent);
    roundRect(g, BTN.x, BTN.y, BTN.w, BTN.h, 4);
    g.set_line_width(1.2);
    g.stroke();
    g.move_to(BTN.x + (pending ? 18 : 16), BTN.y + 15);
    g.show_text(pending ? "thinking..." : "ASK CLAUDE");

    g.set_source_rgba(COL.line);
    g.move_to(8, 32); g.line_to(W - 8, 32); g.stroke();

    if (claudeText) { paintOverlay(g); return; }

    if (!data || !data.tracks || !data.tracks.length) {
        g.set_source_rgba(COL.dim);
        g.set_font_size(11);
        g.move_to(10, 60);
        g.show_text("Listening... play your set so StageSense can hear the tracks.");
        return;
    }

    // track grid: up to 3 columns x 6 rows
    var rows = 6, colW = Math.floor((W - 16) / 3);
    var shown = Math.min(data.tracks.length, rows * 3);
    g.select_font_face("Arial", "normal", "normal");
    for (var i = 0; i < shown; i++) {
        var t = data.tracks[i];
        var cx = 10 + Math.floor(i / rows) * colW;
        var cy = 46 + (i % rows) * 20;

        // level bar
        var frac = Math.max(0, Math.min(1, (t.peak + 60) / 60));
        g.set_source_rgba(COL.barBg);
        g.rectangle(cx, cy - 8, 34, 8); g.fill();
        g.set_source_rgba(sevColor(t.sev));
        g.rectangle(cx, cy - 8, 34 * frac, 8); g.fill();

        // name
        g.set_font_size(9.5);
        g.set_source_rgba(COL.text);
        g.move_to(cx + 40, cy);
        g.show_text(truncate(g, t.name, 68));

        // advice (masking tag appended when present)
        var adv = t.advice;
        if (t.mask) adv = (t.sev === "ok" ? "" : adv + " · ") + t.mask;
        g.set_source_rgba(t.mask && t.sev === "ok" ? COL.info : sevColor(t.sev));
        g.move_to(cx + 112, cy);
        g.show_text(truncate(g, adv, colW - 118));
    }
    if (data.tracks.length > shown) {
        g.set_source_rgba(COL.dim);
        g.set_font_size(9);
        g.move_to(W - 70, H - 6);
        g.show_text("+" + (data.tracks.length - shown) + " more");
    }
}

function paintOverlay(g) {
    g.set_source_rgba(COL.panel);
    roundRect(g, 8, 36, W - 16, H - 44, 6);
    g.fill();
    g.set_source_rgba(COL.accent);
    g.set_font_size(10);
    g.select_font_face("Arial", "normal", "bold");
    g.move_to(16, 50);
    g.show_text("CLAUDE SAYS  (click to close)");

    g.select_font_face("Arial", "normal", "normal");
    g.set_font_size(9.5);
    g.set_source_rgba(COL.text);
    wrapText(g, claudeText, 16, 64, W - 32, 12, 7);
}

function wrapText(g, text, x, y, maxW, lineH, maxLines) {
    var words = String(text).replace(/\n+/g, " ¶ ").split(/\s+/);
    var line = "", lines = 0;
    for (var i = 0; i < words.length; i++) {
        var w = words[i] === "¶" ? "" : words[i];
        var test = line ? line + " " + w : w;
        if (words[i] === "¶" || g.text_measure(test)[0] > maxW) {
            g.move_to(x, y + lines * lineH);
            g.show_text(line);
            lines++;
            line = w;
            if (lines >= maxLines) {
                if (i < words.length - 1) { g.move_to(x, y + lines * lineH); g.show_text("..."); }
                return;
            }
        } else {
            line = test;
        }
    }
    if (line) { g.move_to(x, y + lines * lineH); g.show_text(line); }
}

function truncate(g, s, maxW) {
    s = String(s);
    if (g.text_measure(s)[0] <= maxW) return s;
    while (s.length > 1 && g.text_measure(s + "…")[0] > maxW) s = s.slice(0, -1);
    return s + "…";
}

function roundRect(g, x, y, w, h, r) {
    g.move_to(x + r, y);
    g.line_to(x + w - r, y); g.curve_to(x + w, y, x + w, y, x + w, y + r);
    g.line_to(x + w, y + h - r); g.curve_to(x + w, y + h, x + w, y + h, x + w - r, y + h);
    g.line_to(x + r, y + h); g.curve_to(x, y + h, x, y + h, x, y + h - r);
    g.line_to(x, y + r); g.curve_to(x, y, x, y, x + r, y);
    g.close_path();
}
