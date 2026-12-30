<div align="right">

**English** | [中文](README.md) | [AI deploy prompt](docs/AI_DEPLOY_PROMPT.md)

</div>

# rustdesk-for-cloudflare-worker

**Host RustDesk servers (hbbs/hbbr) for free on Cloudflare Workers — no VPS required.**

RustDesk clients have a built-in "Use WebSocket" mode. This project runs the signaling (`/ws/id`) and relay (`/ws/relay`) services on Cloudflare Workers, so you only need a free Cloudflare account and a domain.

On top of that it adds a **self-hosted browser client with WebRTC P2P**, an **account console backed by D1**, and a set of transport/decoder hardening fixes — see [below](#what-this-fork-adds).

The base signaling/relay path is verified with RustDesk client 1.5.3 (works with 1.4.3+); account binding, per-account Key switching and native online status have been validated on real devices, while other cross-account scenarios still deserve a gradual rollout.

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
- `reference/` is fetched locally only when regenerating protobuf bindings; it is gitignored and is not distributed as part of this repository. RustDesk's public protocol definitions and observed wire behaviour are used as technical references. This describes the repository and workflow; it is not a legal determination of derivative-work status or applicable license obligations.

---

## What this fork adds

Upstream is a signaling + relay server: native clients connect, everything goes through the relay, and web control is delegated to `rustdesk.com/web`. This fork keeps that path working and adds the following.

### 1. Self-hosted browser client — `/client`

No dependency on `rustdesk.com/web`. Open your own domain in a browser, pick a device, and control it.

- WebCodecs (`VideoDecoder`) direct-to-canvas rendering, no MSE buffering
- Keyboard/mouse injection with correct remote-pixel coordinate mapping
- Shortcut buttons (Ctrl+Alt+Del, Alt+Tab, Win, …), display switching, resolution/quality/FPS control, fullscreen, local scaling
- Collapses the device sidebar and top control bar automatically after connecting, giving the whole viewport to the remote screen; the footer button toggles them back manually, and disconnect restores the full layout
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
- Optional (experimental) account-level relay isolation: only enabled with an explicit `ACCOUNT_ISOLATION='1'`; the template defaults to `0` (compatibility mode). Each account then has an independent Ed25519 public key as its client Key; the private key is AES-GCM encrypted and never returned. The public key is a public verification/namespace identity, not a password or admission secret — device passwords/2FA remain the real access control
- Any signed-in user can view/copy their ID, Relay, API, Key and client options from Settings; admins additionally control public registration
- With isolation enabled, a native RustDesk client must point its API Server at this deployment and sign in so the login request declares its local peer ID + non-empty uuid for binding, then use that account's Key. Native `RegisterPk` carries no Key, so binding is required; signing in to the web console alone does not bind a device
- Binding is declarative (it proves account identity, not device control): any registered account could claim an unbound device ID first, and the device password remains the final defense. This repository does not claim strong multi-tenant authentication. In isolation mode peer IDs are globally exclusive — an ID already bound to another account returns 403 (clones must change ID), while a new uuid from the same account updates ownership. Without a peer ID or uuid you can sign in as a controller but are not bound as a controlled device
- Native `OnlineRequest` status is scoped to the account; sessions registered before binding lazily adopt their tenant, so devices do not need to reconnect just to show as online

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
- **P2P is a race, not a guarantee.** The native client races WebRTC (ICE + DTLS) against relay with a short preference window (`relay-fallback-delay`, 2.5 s by default). Cross-border paths, overseas STUN, or tricky NAT often push ICE past that window, so relay wins — a fallback on the first connection is expected, not a fault. The window is LocalConfig and cannot be pushed from the server; the browser client uses a 25 s direct timeout and is least affected
- No UDP/TCP hole punching. RustDesk's native punch paths are gated off whenever `allow-websocket` is on, and a Worker has no UDP API — see `scripts/check-punch-viability.mjs` for the full reasoning
- Free quota: plenty for light/medium daily use; heavy full-day video streaming ≈ 10 h/day
- Extra latency vs. native hbbr: typically +50–150 ms on the relay path
- The console requires D1. Signaling and relay work without it
- Account-level relay isolation is experimental and off by default; enable it only after the `0006` migration, an explicit `CRED_KEY`, binding all controlled devices, and canary testing. Declarative device binding provides no hardware attestation and is not strong multi-tenant authentication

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
npm run db:migrate                        # includes 0006_account_keys.sql
npm run deploy
```

Account isolation is off by default (`ACCOUNT_ISOLATION='0'`, compatibility mode). Enabling it (experimental) requires an explicit migration:

1. Back up D1, apply all migrations, and confirm `0006_account_keys.sql` succeeded (it does not backfill legacy global keys or old device ownership).
2. Explicitly configure `CRED_KEY`: account identity roots strictly require a non-empty `CRED_KEY` and cannot rely on the `RELAY_KEY` fallback; rotating it makes existing identity roots undecryptable. The device-password vault still uses the `CRED_KEY` → `RELAY_KEY` fallback — do not conflate the two policies.
3. Keep `ACCOUNT_ISOLATION='0'` while every controlled device signs in once to bind, then canary-test.
4. Set `ACCOUNT_ISOLATION='1'` and deploy. After the switch the legacy global key no longer works; unbound clients cannot control or be controlled until they sign in and bind.

Setting `ACCOUNT_ISOLATION='0'` rolls back to compatibility mode, but tenant-level relay isolation is gone and clients need the legacy global key; it is not a security-equivalent rollback. Do not describe the experimental isolation as a finished strong multi-tenant solution.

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
| Key | the account's personal Key from Settings (account isolation); the global server key in legacy mode |

The console Settings page shows “Key (account Ed25519 public key)” in isolation mode and “Key (deployment public key)” in compatibility mode. It also shows read-only “Allow WebSocket” (`allow-websocket=Y`) and “Enable WebRTC” (`enable-webrtc=Y`) items plus WebSocket / account-isolation / device-binding status. When Key is empty the page blocks the whole copy and asks you to contact the administrator. The copy is 6 plain-text lines: `ID Server` / `Relay Server` / `API Server` / `Key` / `allow-websocket=Y` / `enable-webrtc=Y`. Both devices must use the same account's Key; the controlled side must sign in here once to bind.

**Native client binding order with account isolation:** set the API Server to this deployment and sign in with the target account so the login request declares the client's peer ID + non-empty uuid for binding; the controlled side must also use the same API Server and sign in at least once, or it will not be bound. Then copy the personal Key and server settings from that account's Settings page. All signed-in users can view/copy ID, Relay, API, Key and options; only admins manage public registration.

The account Key is a public Ed25519 key used for tenant selection and verification; it is **not a password or credential** — publishing or leaking it does not grant access. Its private key is stored only as AES-GCM ciphertext server-side and is never returned to clients. The actual auth fields in isolation mode: browser controllers send the `rd_console_session` cookie on `/ws/id` and `/ws/relay`; native controllers send the account access_token in `PunchHoleRequest.token` / `RequestRelay.token`; the server checks that the token/cookie userId matches the account that owns `licenceKey`. The native acceptor's `RequestRelay` has no token or device id, so it can only consume a one-shot ticket issued after controller auth (120 s, single use, scoped to account+uuid); a bare public key plus arbitrary uuid cannot get in. Binding remains declarative: it proves account identity, not device control; an unbound ID could be claimed by another registered account, and the device password remains the final access control.

Note: whether the uuid string reported by native HTTP login and the uuid bytes in `RegisterPk` use the same encoding has not been verified on a real device; local tests simulate one encoding, so this must not be presented as real-client validation.

Native `RegisterPk` has no Key field, so "sign in and bind first" is mandatory, not optional. With isolation enabled, unbound devices can still `RegisterPk` (otherwise they could not come online before login), but their session account is empty: they cannot punch, be punched by the account, obtain a signature, or appear in the console device list. After signing in on such a device the server writes the binding, and the next punch or reconnect lazily picks it up and takes over the tenant — no manual config change. Do not confuse the account Key with the global `key` / `RELAY_KEY` in `config.json` or the optional `HBBS_SIGN_SK`: isolation mode never reads `RELAY_KEY`; a global Key on punch yields `LICENSE_MISMATCH`, on `RequestRelay` a 4001 close; `HBBS_SIGN_SK` is only used in compatibility mode / no-account paths, and isolation refuses rather than sending an unsigned pk when the account signer is unavailable.

In isolation mode, device ownership is written only after password login or a valid `currentUser` Bearer check: a missing peer ID or uuid still logs in (usable as a controller) but never binds; an invalid non-empty id/uuid returns 400; a device bound to another account returns 403 without issuing a new session; a new uuid from the same account migrates ownership. Valid peer IDs are 2–64 chars of `[A-Za-z0-9_-]`; uuid is trimmed to 1–128 chars. For a device to punch, be punched by its account, obtain signatures or appear in the console list, `account_devices` must have the peer_id binding and its uuid must match the current registration. Compatibility mode never writes `account_devices`, and the old `client_devices` behavior of allowing the same ID across accounts is unchanged.

For WebRTC, additionally enable `enable-webrtc` on the controlled side (prefer the UI toggle). It is a LocalConfig written by the UI process — on Windows it lives under `[options]` in `%APPDATA%\RustDesk\config\RustDesk_local.toml` (`enable-webrtc = 'Y'`), **not** `RustDesk2.toml`. It defaults to `N` on non-`rustdesk.com` domains.

The same `[options]` section accepts `relay-fallback-delay = '10'` (seconds, default `2.5`) — the preference window the native client gives WebRTC while racing it against relay. A larger window gives ICE + DTLS more time to win on cross-border/overseas-STUN paths, at the cost of a few extra seconds when it does fall back. **This is LocalConfig and cannot be delivered by the server**; desktop clients can edit the local file, the mobile app has no such setting. For a longer direct window on mobile, use the browser client at `/client` (25 s direct timeout, compiled into the bundle).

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
- Account isolation (experimental) requires an explicit `ACCOUNT_ISOLATION='1'`; the client Key is the account's public Ed25519 key, used for verification/namespace identity, not a password or admission secret
- Each account's private key is stored AES-GCM encrypted with account/public-key-bound AAD; APIs never return the private key or its ciphertext. Account identity roots strictly require a non-empty `CRED_KEY` (no `RELAY_KEY` fallback); rotating it makes existing identity roots undecryptable. The device-password vault still uses the `CRED_KEY` → `RELAY_KEY` fallback — a separate policy
- Controller auth: browsers send the `rd_console_session` cookie; native clients send an account access_token (`PunchHoleRequest.token` / `RequestRelay.token`), and the userId must match the Key's account; native acceptors are admitted by a one-shot ticket issued after controller auth (120 s, single use, account+uuid namespace)
- Device binding is declarative (peer ID + non-empty uuid) and does not prove device control; device passwords/2FA remain the final access control. No strong multi-tenant authentication is claimed
- Compatibility mode still uses `key` / `RELAY_KEY` as the relay admission secret; it is not the native hbbs server public key
- `HBBS_SIGN_SK` is an optional global signing key used only in compatibility mode / when account isolation is off
- Device passwords are encrypted at rest with per-row AAD binding; losing the key actually used for them (`CRED_KEY` or the `RELAY_KEY` fallback) makes stored passwords unrecoverable by design
- Max 100 online IDs by default (anti-abuse); adjust with `MAX_SESSIONS`
- Also set a strong password or 2FA on the controlled device

---

## FAQ

| Symptom | Fix |
|---|---|
| Client never shows "Ready" | API Server must start with `https://`; check the client log shows `wss://` |
| Online but disconnects on connect | Isolation mode: do both sides use the same account's personal Key, and is that account bound to this device? Cross-account attempts yield `license mismatch` / `relay authentication failed`. Compatibility mode: both sides' Key must match `config.json`'s `key`. Check `npm run tail` |
| Web client says the browser is unsupported | The page has no WebRTC/WebCodecs — use Chrome/Edge 111+, or exit the in-app WebView (WeChat/QQ) |
| A deleted device reappears when I refresh the address book | Check each native client signed in to the same account. With **Sync with recent sessions** enabled, a client can add a recent peer back to the address book and upload the list. Turn this option off on those clients, remove the device by ID, then refresh. To set it manually on Windows, exit the client, set `sync-ab-with-recent-sessions = 'N'` under `[options]` in `%APPDATA%\RustDesk\config\RustDesk_local.toml`, then reopen it. Manual additions and address book sync still work. You can keep your session history. |
| Always on relay, never P2P | Check `enable-webrtc` on both devices and whether a VPN, firewall or guest network blocks UDP between them. |
| Sometimes P2P, sometimes relay — the same pair is fast one time and slow the next | ICE connectivity, retries and the race between transports can all affect the result. `relay-fallback-delay` gives WebRTC priority for a limited time. Total time to the first frame can be longer. See Client settings for desktop and mobile differences. In `npm run tail`, group `webrtc answer relayed` and `ice candidate forwarded` by `attemptId`. They confirm only that the Worker forwarded signaling. A nearby relay pairing can belong to another session. Confirm the selected path in the client UI or connection logs. |
| Cannot connect from Mainland China | Bind your own domain (`workers.dev` is blocked); keep `locationHint: "apac"` and benchmark your ISP path |
| Everything suddenly fails | Free quota exhausted; resets daily at 00:00 UTC |

---

## License

[MIT](LICENSE) — upstream copyright (c) 2025 lichon, retained. Protocol-compatible with the [RustDesk](https://github.com/rustdesk/rustdesk) client WebSocket mode.
