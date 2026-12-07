export const MAX_PEER_ID_LENGTH = 64
export const MAX_ONLINE_QUERY_PEERS = 4096
/**
 * Name of the single shared relay Durable Object.
 *
 * Native hbbr keeps one global `PEERS: HashMap<uuid, WaitingPeer>`, so there is
 * exactly one relay endpoint for the whole deployment. Both the worker router
 * and the rendezvous side must derive the same DO from this name.
 */
// 版本化 DO 名称：Cloudflare 按首次创建时的 locationHint 固定对象位置，
// 想换区域必须用新名字，否则老对象留在原地，改 hint 无效。
//
// v4：从 weur 迁到 apac。v3 时代两台测试机一台在芬兰，所以钉了西欧；
// 但主力客户端（含手机）在国内，每一跳中继都要跨欧亚大陆，手机端尤其明显。
// 名字里不带区域常量，是因为「区域」由 DO_LOCATION_HINT 决定，写死在名字里
// 会让以后换 hint 变成又得改一次名字。
export const RELAY_DO_NAME = 'hbbr-v4'
export const RENDEZVOUS_DO_NAME = 'hbbs-v4'

/**
 * Origin used for Worker -> Durable Object calls that are not client traffic.
 *
 * The hbbs DO answers a couple of internal routes on this host only. Clients
 * can never reach them: `/ws/id` rejects anything that is not a WebSocket
 * upgrade before the request is forwarded, and the forwarded request keeps the
 * real public host.
 */
export const HBBS_INTERNAL_ORIGIN = 'https://hbbs.internal'
export type LocationHint =
	| 'wnam'
	| 'enam'
	| 'sam'
	| 'weur'
	| 'eeur'
	| 'apac'
	| 'apac-ne'
	| 'apac-se'
	| 'oc'
	| 'afr'
	| 'me'

const textEncoder = new TextEncoder()
const LOCATION_HINTS = new Set<LocationHint>([
	'wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc', 'afr', 'me',
])

export function readLocationHint(value: string | undefined): LocationHint {
	const candidate = value?.trim().toLowerCase() as LocationHint | undefined
	return candidate && LOCATION_HINTS.has(candidate) ? candidate : 'apac'
}

export function isValidPeerId(peerId: string): boolean {
	return peerId.length >= 2
		&& peerId.length <= MAX_PEER_ID_LENGTH
		&& /^[A-Za-z0-9_-]+$/.test(peerId)
}

export function packOnlineStates(
	peers: readonly string[],
	isOnline: (peerId: string) => boolean,
): Uint8Array {
	const states = new Uint8Array(Math.ceil(peers.length / 8))
	for (let i = 0; i < peers.length; i++) {
		if (!isOnline(peers[i])) {
			continue
		}

		const byteIndex = Math.floor(i / 8)
		states[byteIndex] |= 0x01 << (7 - (i % 8))
	}
	return states
}

export function bytesToBase64(bytes: Uint8Array): string {
	let binary = ''
	const chunkSize = 0x8000
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
	}
	return btoa(binary)
}

/** Returns null instead of throwing on malformed input, so callers can treat it as "absent". */
export function base64ToBytes(value: string): Uint8Array | null {
	try {
		const binary = atob(value)
		const bytes = new Uint8Array(binary.length)
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i)
		}
		return bytes
	} catch {
		return null
	}
}

export function messageByteLength(message: string | ArrayBuffer): number {
	return typeof message === 'string'
		? textEncoder.encode(message).byteLength
		: message.byteLength
}

export function readPositiveInteger(
	value: string | undefined,
	fallback: number,
	minimum: number,
	maximum: number,
): number {
	const parsed = Number(value)
	return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum
		? parsed
		: fallback
}

export function normalizeRelayBaseUrl(
	configuredUrl: string | undefined,
	fallbackOrigin: string,
): string | null {
	const rawUrl = configuredUrl?.trim() || fallbackOrigin.trim()
	if (!rawUrl) {
		return null
	}

	try {
		const url = new URL(rawUrl)
		if (url.protocol === 'https:') {
			url.protocol = 'wss:'
		} else if (url.protocol === 'http:') {
			url.protocol = 'ws:'
		}
		if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
			return null
		}
		url.pathname = url.pathname.replace(/\/+$/, '')
		return url.toString().replace(/\/$/, '')
	} catch {
		return null
	}
}

/**
 * Resolve the relay host the rendezvous server advertises to clients.
 *
 * RustDesk clients validate `RequestRelay.relay_server` in
 * `check_relay_request()`: the value is compared against the client's own
 * configured `relay-server` option after both sides pass through
 * `check_port(..., 21117)`. A value carrying a scheme or a path (for example
 * `wss://relay.example.test/ws/relay/<uuid>`) never matches, so the acceptor
 * silently drops the request and the initiator waits until the 4008 deadline.
 *
 * Therefore this must return a **bare hostname** — no scheme, no port, no path:
 *
 *   1. `RELAY_SERVER_HOST` when set,
 *   2. otherwise the hostname of `HBBS_RELAY_URL`,
 *   3. otherwise the hostname of the request origin.
 *
 * Mirrors what native hbbs puts in `relay_server`: the `-r` relay host string
 * from its config, never a URL.
 */
export function resolveRelayHost(
	configuredHost: string | undefined,
	relayBaseUrl: string | undefined,
	fallbackOrigin: string,
): string {
	const explicit = configuredHost?.trim()
	if (explicit) {
		// Tolerate operators pasting a full URL or `host:port` into the var.
		return stripToHostname(explicit) ?? explicit
	}

	const base = relayBaseUrl?.trim()
	if (base) {
		const fromBase = stripToHostname(base)
		if (fromBase) {
			return fromBase
		}
	}

	const origin = fallbackOrigin.trim()
	if (origin) {
		const fromOrigin = stripToHostname(origin)
		if (fromOrigin) {
			return fromOrigin
		}
	}

	return ''
}

/**
 * Reduce a URL, `host:port` or bare hostname to just the hostname.
 * Returns null when the input cannot be parsed at all.
 */
function stripToHostname(value: string): string | null {
	const candidate = value.trim()
	if (!candidate) {
		return null
	}

	// Bare hostname or host:port without a scheme.
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)
	const parsed = withScheme
		? tryParseUrl(candidate)
		: tryParseUrl(`https://${candidate}`)
	if (parsed) {
		return parsed.hostname || null
	}

	return withScheme ? null : candidate.split('/')[0] || null
}

function tryParseUrl(value: string): URL | null {
	try {
		return new URL(value)
	} catch {
		return null
	}
}

/**
 * Resolve the configured relay key the way native hbbr does.
 *
 * Native `hbbr` accepts either the public key or the full Ed25519 secret key in
 * its `-k` flag; when it decodes a 64-byte secret key it takes the trailing 32
 * bytes (which *are* the public key) and uses that for relay admission. RustDesk
 * clients always send their configured `key` — the public key — inside
 * `RequestRelay.licence_key`, so a server configured with the secret key must
 * derive the public half or every relay handshake fails with "license mismatch".
 *
 * Mirrors `get_server_sk()` in rustdesk-server/src/relay_server.rs.
 */
export function resolveRelayKey(configured: string | undefined): string {
	const key = configured?.trim() ?? ''
	if (!key || key === '-' || key === '_') {
		return ''
	}

	let decoded: Uint8Array
	try {
		const binary = atob(key)
		decoded = new Uint8Array(binary.length)
		for (let i = 0; i < binary.length; i++) {
			decoded[i] = binary.charCodeAt(i)
		}
	} catch {
		return key
	}

	// Ed25519 secret keys are 64 bytes: 32-byte seed followed by the 32-byte
	// public key. Anything else is treated as a literal shared secret.
	return decoded.length === 64 ? bytesToBase64(decoded.subarray(32)) : key
}

/**
 * Compare secrets without returning early on the first different byte.
 * Hashing first also prevents the secret length from being observable.
 */
export async function timingSafeSecretEqual(
	provided: string,
	expected: string,
): Promise<boolean> {
	const encoder = new TextEncoder()
	const [providedHash, expectedHash] = await Promise.all([
		crypto.subtle.digest('SHA-256', encoder.encode(provided)),
		crypto.subtle.digest('SHA-256', encoder.encode(expected)),
	])
	const left = new Uint8Array(providedHash)
	const right = new Uint8Array(expectedHash)
	let difference = 0
	for (let i = 0; i < left.length; i++) {
		difference |= left[i] ^ right[i]
	}
	return difference === 0
}
