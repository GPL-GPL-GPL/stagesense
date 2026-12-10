// StageSense Probe — runs inside the optional per-track probe device.
// Receives 4 band levels (lows / low-mids / mids / highs) from the filterbank,
// resolves which track it sits on, and reports to the master StageSense device
// via [send stagesense_bands] as:  bands <trackname> v1 v2 v3 v4

autowatch = 1;
inlets = 4;   // one per band (peakamp~ outputs)
outlets = 1;  // -> [send stagesense_bands]

var vals = [0, 0, 0, 0];
var trackName = null;
var emitTask = null;
var started = false;

function bang() { // from live.thisdevice
    if (started) return;
    started = true;
    resolveName();
    emitTask = new Task(emit, this);
    emitTask.interval = 300;
    emitTask.repeat();
}

function resolveName() {
    try {
        var api = new LiveAPI("this_device canonical_parent");
        var n = String(api.get("name"));
        if (n && n !== "0") { trackName = n; post("StageSense Probe on: " + n + "\n"); return; }
    } catch (e) {}
    var retry = new Task(resolveName, this);
    retry.schedule(1000);
}

function msg_float(v) {
    var i = inlet;
    if (i >= 0 && i < 4 && v > vals[i]) vals[i] = v; // hold peak between emits
}

function emit() {
    if (!trackName) return;
    outlet(0, "bands", trackName, vals[0], vals[1], vals[2], vals[3]);
    vals = [0, 0, 0, 0];
}
