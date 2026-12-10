# StageSense session feed — contract

While the StageSense device is loaded in Ableton, it broadcasts the live session state as
JSON text frames over a local WebSocket:

```
ws://localhost:5198
```

One frame every ~500 ms (and one immediately on connect with the latest state).
Localhost only. Consumers: Prism (session scene), or anything else.

## Frame schema

```jsonc
{
  "tracks": [
    {
      "name": "Kick",            // track name as shown in Live
      "type": "kick",            // kick|snare|hats|perc|drums|bass|vocal|pad|lead|fx|other
      "peak": -9.5,              // approx peak dB over a 4s rolling window
      "avg": -18.2,              // approx average dB (meter-envelope mean)
      "crest": 8.7,              // peak - avg: spiky (high) vs sustained (low)
      "advice": "Clip it — ...", // current verdict text
      "sev": "warn",             // idle|ok|info|warn|hot  (severity/color)
      "devices": ["Saturator", "Eq8"],
      "mask": "fights Bass in lows"   // OPTIONAL — only when masking is detected
    }
  ],
  "master": {
    "peak": -7.1, "avg": -13.0, "crest": 5.9,
    "advice": "Good staging — ...", "sev": "ok"
  }
}
```

Notes for consumers:

- All dB values are approximations derived from Live's meter envelope (~0.85 ≈ 0 dB).
  Treat them as relative, animation-grade data — not measurement-grade.
- Track order matches Live's track order. Tracks appear/disappear as the set changes
  (rescanned every 5 s). Key by `name`, not index.
- `sev` maps naturally to color: ok=green, info=blue, warn=amber, hot=red, idle=dim.
- The socket sends only (no client->server messages are read, except close).

## Quick test (browser devtools console)

```js
const ws = new WebSocket("ws://localhost:5198");
ws.onmessage = (e) => console.log(JSON.parse(e.data));
```

## Prism scene sketch (for the rework)

Tracks as bodies in a space: size = avg level, flash/impulse = crest spikes, color = sev,
masking pairs drawn as collisions/tension lines, master headroom as the ceiling.
