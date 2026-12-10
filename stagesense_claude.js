// StageSense bridge — runs inside [node.script] (Node for Max, bundled with Max 8.6+).
// Two jobs, no npm dependencies:
//   1. Claude advisor: session snapshot in -> staging advice out (raw https)
//   2. Live session feed: broadcasts the engine's per-tick state as JSON over a
//      local WebSocket (ws://localhost:5198) for Prism or anything else to consume.
//      Contract: see STAGESENSE_FEED.md
//
// API key: set the ANTHROPIC_API_KEY environment variable, or put the key
// (one line, nothing else) in  %USERPROFILE%\.stagesense-key

const https = require("https");
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const maxApi = require("max-api");

const FEED_PORT = 5198;

const MODEL = "claude-opus-4-8";

function getKey() {
    if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY.trim();
    try {
        const p = path.join(os.homedir(), ".stagesense-key");
        return fs.readFileSync(p, "utf8").trim();
    } catch (e) {
        return null;
    }
}

const SYSTEM = [
    "You are a mixing engineer advising an Ableton producer on gain staging and loudness.",
    "You receive a snapshot of every track: approximate peak dB, average dB, a crest-factor",
    "proxy (peak minus average of the meter envelope), and the device chain on each track.",
    "Numbers are envelope-based approximations, so reason about relationships and ratios,",
    "not exact values. Your job: tell them, per problem track, whether to CLIP (waveshaper/",
    "saturator - short spiky transients like kicks and snares), COMPRESS (performed/dynamic",
    "material like vocals and bass), or leave it alone - and to keep LIMITING for the master",
    "only. Give 3-5 concrete actions max, ordered by impact, referencing tracks by name with",
    "rough dB amounts. Plain English, no filler, no headings - short sentences a producer can",
    "act on immediately while the session is playing."
].join(" ");

maxApi.addHandler("prompt", async (...args) => {
    const summary = args.join(" ");
    const key = getKey();
    if (!key) {
        maxApi.outlet("claude", "No API key found. Set ANTHROPIC_API_KEY or put your key in " +
            path.join(os.homedir(), ".stagesense-key"));
        return;
    }
    try {
        const text = await askClaude(key, summary);
        maxApi.outlet("claude", text);
    } catch (err) {
        maxApi.outlet("claude", "Claude error: " + (err && err.message ? err.message : String(err)));
    }
});

function askClaude(key, summary) {
    const body = JSON.stringify({
        model: MODEL,
        max_tokens: 1024,
        system: SYSTEM,
        messages: [{ role: "user", content: "Here is my session right now:\n\n" + summary +
            "\n\nWhere should I clip, where should I compress, and what should I fix first?" }]
    });

    return new Promise((resolve, reject) => {
        const req = https.request({
            hostname: "api.anthropic.com",
            path: "/v1/messages",
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-api-key": key,
                "anthropic-version": "2023-06-01",
                "content-length": Buffer.byteLength(body)
            },
            timeout: 60000
        }, (res) => {
            let raw = "";
            res.on("data", (c) => raw += c);
            res.on("end", () => {
                try {
                    const json = JSON.parse(raw);
                    if (res.statusCode !== 200) {
                        reject(new Error((json.error && json.error.message) || ("HTTP " + res.statusCode)));
                        return;
                    }
                    if (json.stop_reason === "refusal") {
                        reject(new Error("Claude declined this request."));
                        return;
                    }
                    const text = (json.content || [])
                        .filter((b) => b.type === "text")
                        .map((b) => b.text)
                        .join("\n")
                        .trim();
                    resolve(text || "(empty reply)");
                } catch (e) {
                    reject(new Error("Bad response from API"));
                }
            });
        });
        req.on("timeout", () => { req.destroy(new Error("Request timed out")); });
        req.on("error", reject);
        req.write(body);
        req.end();
    });
}

// ---------------------------------------------------------------- session feed (WebSocket)

// Minimal RFC 6455 server, server->client text frames only. Enough for a local
// visualizer feed; no npm 'ws' dependency needed.
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const clients = new Set();
let lastState = null;

const feedServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("StageSense feed — connect via WebSocket. See STAGESENSE_FEED.md\n");
});

feedServer.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
    );
    clients.add(socket);
    socket.on("error", () => { clients.delete(socket); });
    socket.on("close", () => { clients.delete(socket); });
    socket.on("data", (buf) => {
        // only care about close frames (opcode 0x8); everything else is ignored
        if (buf.length && (buf[0] & 0x0f) === 0x8) { clients.delete(socket); socket.end(); }
    });
    if (lastState) sendFrame(socket, lastState);
});

function sendFrame(socket, text) {
    const payload = Buffer.from(text, "utf8");
    let header;
    if (payload.length < 126) {
        header = Buffer.from([0x81, payload.length]);
    } else if (payload.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81; header[1] = 126;
        header.writeUInt16BE(payload.length, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x81; header[1] = 127;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    try { socket.write(Buffer.concat([header, payload])); }
    catch (e) { clients.delete(socket); }
}

feedServer.on("error", (e) => { maxApi.post("StageSense feed: port busy (" + e.code + ")"); });
feedServer.listen(FEED_PORT, "127.0.0.1");

maxApi.addHandler("state", (...args) => {
    lastState = args.join(" ");
    for (const s of clients) sendFrame(s, lastState);
});

maxApi.post("StageSense bridge ready — Claude: " + MODEL + ", feed: ws://localhost:" + FEED_PORT);
