<div align="right">

**English** | [中文](README_zh-CN.md)

</div>

# rustdesk-for-cloudflare-worker

**Host RustDesk servers (hbbs/hbbr) for free on Cloudflare Workers — no VPS required.**

RustDesk clients have a built-in "Use WebSocket" mode. This project runs the signaling (`/ws/id`) and relay (`/ws/relay`) services on Cloudflare Workers, so you only need a free Cloudflare account and a domain.

On top of that it adds a **self-hosted browser client with WebRTC P2P**, an **account console backed by D1**, and a set of transport/decoder hardening fixes — see [below](#what-this-fork-adds).

Verified with RustDesk client 1.5.3 (works with 1.4.3+).

---

## Upstream & attribution

This project is a derivative work. Please keep the attribution if you fork it further.

| Project | Role | License |
|---|---|---|
| [**lichon/hbbs-worker**](https://github.com/lichon/hbbs-worker) | **Direct upstream.** Original hbbs/hbbr Durable Object implementation, deployment flow and this README's structure. | MIT |
| [**rustdesk/rustdesk**](https://github.com/rustdesk/rustdesk) | Protocol reference: `rendezvous.proto`, `message.proto`, client WebSocket mode, hole-punch/WebRTC signalling semantics. | AGPL-3.0 |
| [**rustdesk/hbb_common**](https://github.com/rustdesk/hbb_common) | Protocol reference: `BytesCodec`, `AddrMangle`, KX / secretbox framing. | AGPL-3.0 |

- `LICENSE` is the upstream MIT license, **Copyright (c) 2025 lichon**, kept verbatim as the MIT terms require.
- Modifications in this repository are additionally copyright their respective authors, under the same MIT terms.
- `reference/` holds upstream Rust sources pulled **only** to regenerate protobuf bindings; it is gitignored and not redistributed here. Nothing in this repository is copied from RustDesk's AGPL code — the protocol is re-implemented from the `.proto` definitions and observed wire behaviour.

---

## What this fork adds

Upstream is a signaling + relay server: native clients connect, everything goes through the relay, and web control is delegated to `rustdesk.com/web`. This fork keeps that path working and adds the following.

### 1. Self-hosted browser client — `/client`

No dependency on `rustdesk.com/web`. Open your own domain in a browser, pick a device, and control it.

- WebCodecs (`VideoDecoder`) direct-to-canvas rendering, no MSE buffering
- Keyboard/mouse injection with correct remote-pixel coordinate mapping
- Shortcut buttons (Ctrl+Alt+Del, Alt+Tab, Win, …), display switching, resolution/quality/FPS control, fullscreen, local scaling
- `/client/selftest` — a self-check page that separates "browser lacks WebCodecs" from "our code is wrong"

### 2. WebRTC P2P transport with automatic relay fallback

The relay is no longer the only path.

- Offer/answer + trickle ICE exchanged over the existing `/ws/id` signaling socket
- **DTLS fingerprint bound to the device's `signedId`** — the peer cannot swap the media path without failing verification
- Reliable, ordered `bootstrap` DataChannel with 60 000-byte fragmentation and reassembly
- Reports the real selected candidate pair: `P2P直连(IPv4/IPv6)` / `TURN中继` / `路径待确认`, plus measured RTT and receive rate
- Any failure (no answer, ICE failure, channel error) transparently falls back to the relay; a password rejection does **not** silently retry another transport
- Honest about physics: symmetric NAT / enterprise firewalls still fall back to relay

### 3. Account console and client API on D1

- Registration/login with PBKDF2 password hashing, HttpOnly cookie sessions
- **The first account to register becomes the administrator, and public registration closes automatically** once that admin exists — a fresh deployment cannot be squatted by a stranger who finds the URL first. The admin can reopen it from Settings
- Server list, address book, discovered devices, admin settings
- RustDesk-native client API (`/api/ab`, `/api/peers`) so the desktop client's address book works against your own domain
- Strict per-user isolation — another user's device returns 404, not 403

### 4. Device password vault and challenge-response login

- Device passwords encrypted at rest with **AES-256-GCM**, key derived via HKDF from a dedicated secret, with **AAD bound to `userId:peerId`** so a ciphertext moved to another row fails to decrypt instead of leaking
- Browser login implements the real RustDesk challenge-response: `h1 = SHA256(password ‖ salt)`, `proof = SHA256(h1_raw ‖ challenge)` — not plaintext
- Empty password still works for the "accept on the controlled side" flow

### 5. Relay backpressure that doesn't drop the stream

Upstream treats a full send buffer as a fatal condition or lets frames queue without bound. This fork:

- Classifies sends as `ok` / `busy` / `failed` and **never breaks FIFO** — relayed bytes are an encrypted stream, reordering corrupts it
- Keeps a **bounded per-direction queue** (64 messages / 4 MiB by default) and drains it on its own timer with 10→100 ms backoff, so the last frames are not stranded waiting for "the next message"
- Accounts for the frame about to be sent, while still allowing one oversized keyframe through on an empty buffer
- Reaps a direction only after **15 seconds of zero progress**, so a slow-but-alive peer is not killed
- Distinguishes "queue limit reached" from "peer stalled" in logs

### 6. Video decode backlog control

- Decoder input queue hard-capped at 6 frames
- Overflow goes into a **bounded staging area (64 frames / 16 MiB)** that preserves the full dependency chain and feeds the decoder on `ondequeue` — no timer polling
- When staging itself overflows, it resynchronizes **only at a keyframe boundary**; it never drops a delta and keeps feeding later deltas
- Removed an unconditional decoder reset every 3 000 frames that was needlessly breaking GOPs
- Late `output` / `error` / `dequeue` callbacks from a replaced decoder are isolated; disconnect releases the decoder

### 7. WebRTC robustness details

- `end-of-candidates` is signalled as a non-empty JSON candidate (the native side ignores empty wire frames), with de-duplication
- A single `addIceCandidate` `OperationError` (unparsable candidate, ufrag/mid mismatch, unusable address) no longer aborts the whole negotiation — remaining host/srflx candidates are still tried. `InvalidStateError` and real `failed`/`closed` states still terminate
- Fragmentation respects the negotiated `sctp.maxMessageSize`, so a smaller SCTP limit no longer kills the channel

### 8. Bounded memory on the browser side

- Inbound frame queue capped at 256 messages / 32 MiB; overflow terminates the channel instead of growing forever
- Outbound WebSocket writes pre-check `bufferedAmount` against 4 MiB and fail the session rather than skipping a secretbox sequence number
- A failed transport really closes its socket and unloads handlers; late handlers exit before decrypting

### 9. Diagnostics and labs

Not required at runtime, but these are what made the above measurable:

- `scripts/relay-bench.mjs` — self-paired relay latency/throughput baseline
- `scripts/do-rtt.mjs` — edge → Durable Object round trip
- `scripts/check-punch-viability.mjs` — which of UDP/TCP/IPv6/WebRTC paths are actually reachable on a WebSocket-only deployment, with source citations
- `scripts/make-selftest-harness.mjs` + `scripts/serve-selftest-harness.mjs` — run the decode self-check against a local bundle in a real browser
- `scripts/native-wire.ts`, `scripts/native-rendezvous.ts` — isolated native-protocol experiments (BytesCodec, AddrMangle, KX v0, secretbox). Loopback only, not wired into the Worker

---

## Limits

- **Relay is still the default path.** WebRTC needs `enable-webrtc` enabled on the controlled side (default `N` on self-hosted domains) and a NAT type that allows it
- No UDP/TCP hole punching. RustDesk's native punch paths are gated off whenever `allow-websocket` is on, and a Worker has no UDP API — see `scripts/check-punch-viability.mjs` for the full reasoning
- Free quota: plenty for light/medium daily use; heavy full-day video streaming ≈ 10 h/day
- Extra latency vs. native hbbr: typically +50–150 ms on the relay path
- The console requires D1. Signaling and relay work without it

---

## Deploy

Full step-by-step (D1, secrets, migrations, E2E signing key, tuning, rollback): **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**

```bash
npm install
npx wrangler login
npx wrangler d1 create rustdesk-relay     # put the id into config.json
npm run setup                             # first run creates config.json, then exits
# edit config.json: domain, key, locationHint, d1DatabaseId
npm run setup                             # generates wrangler.local.json + uploads secrets
npm run db:migrate
npm run deploy
```

`config.json` and `wrangler.local.json` are gitignored and never committed. `wrangler.json` is the shared template and contains only `rust.example.com` plus a zeroed D1 id.

Verify — a `101` means the WebSocket upgrade works:

```bash
curl -s -o /dev/null -w "%{http_code}\n" --http1.1 \
  -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
  https://rust.example.com/ws/id
```

---

## Client settings (on both devices)

RustDesk → Settings → Network → unlock advanced settings:

| Field | Value |
|---|---|
| **Use WebSocket** | ✅ enabled |
| ID Server | your domain (no port, no scheme) |
| Relay Server | your domain |
| API Server | `https://your-domain` (https required) |
| Key | the `key` from `config.json` |

For WebRTC, additionally set `enable-webrtc = 'Y'` on the controlled side (`%APPDATA%\RustDesk\config\RustDesk2.toml` on Windows). It defaults to `N` on non-`rustdesk.com` domains.

The controlled side shows **"Ready"** when registered. Logs: `npm run tail`.

---

## Multiple sessions and performance

- Every remote connection gets its own HBBR Durable Object. Relay buffers are never shared between sessions.
- The single named HBBS Durable Object handles signaling, online checks and relay setup only.
- `MAX_SESSIONS` limits online device IDs, not concurrent remote sessions. Each HBBR session accepts exactly two WebSockets.
- Default per-relay send-buffer watermark is 2 MiB. Raising it without measuring usually makes concurrency worse.

Tuning knobs are listed in [docs/DEPLOYMENT.md §11](docs/DEPLOYMENT.md#11-环境变量与调优).

> **Smart Placement is not the lever for relay latency.** It optimizes the Worker→DO hop; what users feel is client→DO, which is controlled by `DO_LOCATION_HINT`. The Worker also serves the console and the JS bundle, so forcing Smart Placement can make page loads slower for distant users.

---

## Security

- All traffic over wss (TLS); the Worker forwards WebSocket frames
- Relay requests must present `key`; this project key is a **relay admission secret**, not the native hbbs server public key
- `HBBS_SIGN_SK` gives native clients verified end-to-end encryption
- Device passwords are encrypted at rest with per-row AAD binding; losing `CRED_KEY` makes stored passwords unrecoverable by design
- Max 100 online IDs by default (anti-abuse); adjust with `MAX_SESSIONS`
- Also set a strong password or 2FA on the controlled device

---

## FAQ

| Symptom | Fix |
|---|---|
| Client never shows "Ready" | API Server must start with `https://`; check the client log shows `wss://` |
| Online but disconnects on connect | Both sides' Key must match `config.json`'s `key`; check `npm run tail` for `relay authentication failed` |
| Web client says the browser is unsupported | The page has no WebRTC/WebCodecs — use Chrome/Edge 111+, or exit the in-app WebView (WeChat/QQ) |
| Always on relay, never P2P | `enable-webrtc` is still `N`, or both sides are behind symmetric NAT. The UI path label tells you which |
| Cannot connect from Mainland China | Bind your own domain (`workers.dev` is blocked); keep `locationHint: "apac"` and benchmark your ISP path |
| Everything suddenly fails | Free quota exhausted; resets daily at 00:00 UTC |

---

## License

[MIT](LICENSE) — upstream copyright (c) 2025 lichon, retained. Protocol-compatible with the [RustDesk](https://github.com/rustdesk/rustdesk) client WebSocket mode.
