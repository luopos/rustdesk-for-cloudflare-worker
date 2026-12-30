import { DurableObject } from 'cloudflare:workers'
import * as rendezvous from './rendezvous'
import type { WorkerEnv } from './env'
import { SESSION_COOKIE, hashSessionToken } from './auth'
import { findSessionUser } from './db'
import { getServerSigner, type ServerSigner } from './signing'
import {
	accountSigner,
	ensureAccountKey,
	findAccountByPublicKey,
	findDeviceAccount,
	listAccountPeerIds,
	type DeviceAccount,
} from './account-key'
import {
	bytesToBase64,
	HBBS_INTERNAL_ORIGIN,
	isValidPeerId,
	MAX_ONLINE_QUERY_PEERS,
	messageByteLength,
	packOnlineStates,
	readLocationHint,
	readPositiveInteger,
	RELAY_DO_NAME,
	resolveRelayHost,
	resolveRelayKey,
	timingSafeSecretEqual,
} from './protocol-utils'
import {
	closeSocket,
	isOpen,
	isWebSocketUpgrade,
	upgradeRequiredResponse,
} from './websocket'

type RelayMessage = string | ArrayBuffer

type RendezvousPayload =
	| { registerPkResponse: rendezvous.RegisterPkResponse }
	| { registerPeerResponse: rendezvous.RegisterPeerResponse }
	| { punchHole: rendezvous.PunchHole }
	| { punchHoleResponse: rendezvous.PunchHoleResponse }
	| { requestRelay: rendezvous.RequestRelay }
	| { relayResponse: rendezvous.RelayResponse }
	| { testNatResponse: rendezvous.TestNatResponse }
	| { iceCandidate: rendezvous.IceCandidate }
	| { onlineResponse: rendezvous.OnlineResponse }

type RelayRole = 'pending' | 'initiator' | 'acceptor'
type RelayEndpointRole = Exclude<RelayRole, 'pending'>

interface RelaySocketAttachment {
	role: RelayRole
	/**
	 * Relay session key: `RequestRelay.uuid` in legacy mode, or
	 * `${accountId}\0${uuid}` in account-isolation mode. Empty while the socket
	 * has not completed its handshake. Persisted so hibernation can rebuild
	 * sessions.
	 */
	relayId: string
	/** Account that authenticated this relay endpoint; empty in legacy mode. */
	accountId?: string
	/** Console user established from the browser cookie at upgrade time. */
	authenticatedUserId?: string
	connectedAt: number
}

/**
 * One relay pairing, keyed by `RequestRelay.uuid`.
 *
 * Native hbbr keeps a single global `PEERS: HashMap<uuid, WaitingPeer>`; the
 * first connection for a uuid waits there, the second one pairs with it and
 * forwarding starts. Because every client dials the same `/ws/relay` endpoint,
 * this map is what isolates concurrent pairs from each other.
 */
interface RelaySession {
	relayId: string
	initiator?: WebSocket
	acceptor?: WebSocket
	pendingFromInitiator: RelayMessage[]
	pendingFromAcceptor: RelayMessage[]
	pendingFromInitiatorBytes: number
	pendingFromAcceptorBytes: number
	/** Drain timers exist only while a paired relay has queued data. */
	drainTimer?: ReturnType<typeof setTimeout>
	drainDelayMs?: number
	stalledFromInitiatorAt?: number
	stalledFromAcceptorAt?: number
	/** Handshake deadline (epoch ms); 0 once both endpoints are paired. */
	deadlineAt: number
	/** Temporary diagnostics: frames already logged for each direction. */
	loggedFromInitiator?: number
	loggedFromAcceptor?: number
}

interface BufferedWebSocket extends WebSocket {
	readonly bufferedAmount?: number
}

/**
 * Short-lived authorization for one native acceptor. hbbs registers it after
 * authenticating the controller; the target's hbbr connection has no token or
 * device id of its own, so this ticket is what proves the uuid was brokered for
 * a bound target in that account.
 */
interface HbbrRelayAllocation {
	accountId: string
	uuid: string
	targetId: string
	targetUuid: string
	createdAt: number
	/** One tokenless native endpoint may claim each role before the ticket expires. */
	initiatorUsed?: boolean
	acceptorUsed?: boolean
}

interface HbbsSession {
	ip: string
	id: string
	uuid: string
	pk: string
	registeredAt: number
	/** Cloudflare 边缘节点（IATA 码，如 `HKG`）。仅用于诊断延迟，不参与任何逻辑。 */
	colo: string
	/**
	 * Account that owns this device. Empty in legacy mode, set from the
	 * authenticated `account_devices` binding in isolation mode. Persisted on
	 * the socket attachment so hibernation cannot silently drop the tenant.
	 */
	accountId: string
	/** Console user authenticated by the cookie on this socket; empty for native. */
	authenticatedUserId: string
	socket: WebSocket
}

interface PendingSocketAttachment {
	kind: 'pending'
	connectedAt: number
	/** 客户端接入的边缘节点；注册时继承到 session 上。 */
	colo: string
	/** Console user authenticated from the upgrade cookie, if any. */
	authenticatedUserId?: string
}

/**
 * A socket a client opened purely to signal a hole punch.
 *
 * RustDesk never punches on the registered rendezvous socket: `Client::_start_inner`
 * dials a fresh connection, sends `PunchHoleRequest` on it, and then waits for the
 * answer *on that same socket* (and, once WebRTC is adopted, keeps it as the ICE
 * trickle bridge). Tagging the socket keeps it out of the registration timeout while
 * still letting hibernation rebuild the routing table from the attachment.
 */
interface PunchSocketAttachment {
	kind: 'punch'
	connectedAt: number
	/** Mangled `socket_addr` handed to the peer, echoed back to route replies here. */
	addrHex: string
	/** Peer this punch targets; used to route controller → target ICE candidates. */
	targetId: string
	/** Device uuid of the target at route creation; used to revalidate after hibernation. */
	targetUuid?: string
	/** Account that owns the punch; empty in legacy mode. */
	accountId?: string
	/** Console user authenticated from the upgrade cookie, if any. */
	authenticatedUserId?: string
	/**
	 * Server-brokered relay uuid for a WebRTC answer that fell back to relay.
	 * The target self-generates a uuid before the Worker can authorize it; this
	 * marker makes the second RelayResponse a passthrough instead of re-brokering.
	 */
	relayBrokerUuid?: string
	/** Random opaque id used only to correlate one connection attempt in logs. */
	attemptId?: string
}

interface SessionSocketAttachment {
	kind: 'session'
	ip: string
	id: string
	uuid: string
	pk: string
	registeredAt: number
	colo: string
	/** Account that owns this device; empty in legacy mode. */
	accountId?: string
	/** Console user authenticated from the upgrade cookie, if any. */
	authenticatedUserId?: string
}

type HbbsSocketAttachment =
	| PendingSocketAttachment
	| PunchSocketAttachment
	| SessionSocketAttachment

/**
 * Routing entry for one in-flight hole punch, keyed by the mangled address the
 * controller was handed. Both `PunchHoleSent` and the answerer's trickled
 * `IceCandidate` frames carry that address back, which is the only handle the
 * protocol gives us on the originating punch socket.
 */
interface PunchRoute {
	socket: WebSocket
	targetId: string
	/** Device uuid observed when the route was created; empty in legacy mode. */
	targetUuid: string
	/** Account that owns the punch; empty in legacy mode. */
	accountId: string
	createdAt: number
	/** Random opaque id used only to correlate one connection attempt in logs. */
	attemptId?: string
	/** Server-brokered uuid replacing a target-generated relay uuid. */
	relayBrokerUuid?: string
}

/**
 * A relay uuid handed to a target through `RequestRelay`. Native targets answer
 * with a `RelayResponse` that has no id/uuid of its own, so the uuid is the only
 * handle that proves the answer belongs to a punch we brokered for this tenant.
 */
interface RelayAllocation {
	accountId: string
	targetId: string
	targetUuid: string
	createdAt: number
}

const MAX_RENDEZVOUS_MESSAGE_BYTES = 64 * 1024
const DEFAULT_RELAY_QUEUE_MESSAGES = 64
const DEFAULT_RELAY_QUEUE_BYTES = 4 * 1024 * 1024
// Keep the per-relay send buffer bounded so one slow viewer cannot consume
// memory that should remain available for other concurrent relay sessions.
const DEFAULT_RELAY_BUFFERED_BYTES = 2 * 1024 * 1024
const DEFAULT_RELAY_HANDSHAKE_TIMEOUT_MS = 30_000
// Poll only while blocked: Workers WebSockets have no portable drain event.
// Keeping this timer alive also prevents hibernation from losing pending bytes.
const RELAY_DRAIN_MIN_MS = 10
const RELAY_DRAIN_MAX_MS = 100
const RELAY_STALL_TIMEOUT_MS = 15_000
// A single alarm drives every relay session's handshake deadline. Scanning on a
// fixed beat (instead of one alarm per session) keeps the alarm count at one
// per Durable Object, while still closing half-open sessions close to their
// deadline. The beat is clamped to the handshake timeout so a tiny configured
// timeout is still honoured.
const RELAY_ALARM_TICK_MS = 5_000
const DEFAULT_MAX_PENDING_CONNECTIONS = 256
const PENDING_CONNECTION_TIMEOUT_MS = 30_000
// RustDesk clients drop the rendezvous connection and reconnect once nothing
// has been received for keep_alive * 1.5 seconds. Without a server heartbeat an
// idle device therefore flaps offline every few minutes. Advertise a keep-alive
// and send an empty binary frame (the client's heartbeat format) well inside
// that window. The short interval also keeps idle WebSockets from being reaped
// by intermediaries and lets clients notice dead connections within ~2 minutes.
const HBBS_KEEP_ALIVE_SECONDS = 90
const HBBS_HEARTBEAT_INTERVAL_MS = 30_000
const HEARTBEAT_FRAME = new ArrayBuffer(0)
const ORIGIN_STORAGE_KEY = 'hbbs.origin'
// A punch socket only carries signalling (SDP/ICE/relay coordination), not
// media. Bound how long it may live after a punch starts so dead attempts do
// not keep stale routes indefinitely. This does NOT decide when a client gives
// up on WebRTC: native request_relay / 4008 fallback and the web client's 25s
// budget use client-side timers. 120s is the safe ceiling; the default is
// shorter to reclaim signalling sockets sooner.
const MAX_PUNCH_SIGNAL_TIMEOUT_MS = 120_000
const DEFAULT_PUNCH_SIGNAL_TIMEOUT_MS = 45_000
const MAX_PUNCH_ROUTES = 512
// A relay allocation only has to outlive the target's RequestRelay -> RelayResponse
// round trip. Keeping a small bounded map lets us validate native acks without
// trusting a guessable uuid across tenants.
const RELAY_ALLOCATION_TTL_MS = 120_000
const MAX_RELAY_ALLOCATIONS = 512
const MAX_RELAY_UUID_LENGTH = 128
const RELAY_ALLOCATION_STORAGE_KEY = 'relay.allocations'

function logEvent(message: string, fields: Record<string, string | number | boolean> = {}): void {
	console.log(JSON.stringify({ message, ...fields }))
}

/** Non-secret suffix for correlating hbbs and hbbr events without logging raw UUIDs. */
function relayTraceId(value: string): string {
	const normalized = value.trim()
	return normalized.length >= 8 ? normalized.slice(-8) : ''
}

/** Log only useful ICE candidate attributes; never include its address or raw line. */
function summarizeIceCandidate(candidate: string): {
	candidateBytes: number
	candidateType: string
	candidateProtocol: string
} {
	const tokens = candidate.trim().split(/\s+/)
	const typeIndex = tokens.findIndex((token) => token.toLowerCase() === 'typ')
	const candidateType = typeIndex >= 0 ? tokens[typeIndex + 1]?.toLowerCase() ?? '' : ''
	const candidateProtocol = tokens[2]?.toLowerCase() ?? ''
	return {
		candidateBytes: new TextEncoder().encode(candidate).length,
		candidateType: ['host', 'srflx', 'prflx', 'relay'].includes(candidateType)
			? candidateType : 'unknown',
		candidateProtocol: ['udp', 'tcp'].includes(candidateProtocol)
			? candidateProtocol : 'unknown',
	}
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null
		? value as Record<string, unknown>
		: null
}

function readRelayAttachment(socket: WebSocket): RelaySocketAttachment | null {
	const record = asRecord(socket.deserializeAttachment() as unknown)
	if (!record) {
		return null
	}

	const role = record.role
	const connectedAt = record.connectedAt
	if ((role !== 'pending' && role !== 'initiator' && role !== 'acceptor')
		|| typeof connectedAt !== 'number'
		|| !Number.isFinite(connectedAt)) {
		return null
	}

	// Attachments written by the previous one-session-per-DO model have no
	// relayId; treat them as pending so they are simply re-handshaked.
	return {
		role,
		relayId: typeof record.relayId === 'string' ? record.relayId : '',
		accountId: typeof record.accountId === 'string' ? record.accountId : '',
		authenticatedUserId: typeof record.authenticatedUserId === 'string'
			? record.authenticatedUserId
			: '',
		connectedAt,
	}
}

function readHbbsAttachment(socket: WebSocket): HbbsSocketAttachment | null {
	const record = asRecord(socket.deserializeAttachment() as unknown)
	if (!record) {
		return null
	}

	if (record.kind === 'pending'
		&& typeof record.connectedAt === 'number'
		&& Number.isFinite(record.connectedAt)) {
		return {
			kind: 'pending',
			connectedAt: record.connectedAt,
			colo: typeof record.colo === 'string' ? record.colo : '',
			authenticatedUserId: typeof record.authenticatedUserId === 'string'
				? record.authenticatedUserId
				: '',
		}
	}

	if (record.kind === 'punch'
		&& typeof record.connectedAt === 'number'
		&& Number.isFinite(record.connectedAt)
		&& typeof record.addrHex === 'string'
		&& record.addrHex.length > 0) {
		// `relayBrokerUuid` must survive hibernation: without it the same route
		// re-brokers on the next answer and the controller is handed a second,
		// unused uuid while the target dials the first one.
		const relayBrokerUuid = typeof record.relayBrokerUuid === 'string'
			&& record.relayBrokerUuid.length > 0
			? record.relayBrokerUuid
			: undefined
		return {
			kind: 'punch',
			connectedAt: record.connectedAt,
			attemptId: typeof record.attemptId === 'string' ? record.attemptId : undefined,
			addrHex: record.addrHex,
			targetId: typeof record.targetId === 'string' ? record.targetId : '',
			targetUuid: typeof record.targetUuid === 'string' ? record.targetUuid : '',
			accountId: typeof record.accountId === 'string' ? record.accountId : '',
			authenticatedUserId: typeof record.authenticatedUserId === 'string'
				? record.authenticatedUserId
				: '',
			relayBrokerUuid,
		}
	}

	if (record.kind === 'session'
		&& typeof record.ip === 'string'
		&& typeof record.id === 'string'
		&& typeof record.uuid === 'string'
		&& typeof record.pk === 'string'
		&& typeof record.registeredAt === 'number') {
		return {
			kind: 'session',
			ip: record.ip,
			id: record.id,
			uuid: record.uuid,
			pk: record.pk,
			registeredAt: Number.isFinite(record.registeredAt)
				? record.registeredAt
				: 0,
			colo: typeof record.colo === 'string' ? record.colo : '',
			accountId: typeof record.accountId === 'string' ? record.accountId : '',
			authenticatedUserId: typeof record.authenticatedUserId === 'string'
				? record.authenticatedUserId
				: '',
		}
	}

	// Read attachments written by versions before the explicit `kind` field.
	if (typeof record.id === 'string' && typeof record.uuid === 'string') {
		return {
			kind: 'session',
			ip: typeof record.ip === 'string' ? record.ip : '',
			id: record.id,
			uuid: record.uuid,
			pk: typeof record.pk === 'string' ? record.pk : '',
			registeredAt: typeof record.registeredAt === 'number'
				&& Number.isFinite(record.registeredAt)
				? record.registeredAt
				: 0,
			colo: typeof record.colo === 'string' ? record.colo : '',
			accountId: typeof record.accountId === 'string' ? record.accountId : '',
			authenticatedUserId: typeof record.authenticatedUserId === 'string'
				? record.authenticatedUserId
				: '',
		}
	}

	return null
}

/**
 * Mirror of RustDesk's `AddrMangle::encode` with the timestamp term pinned to 0.
 *
 * The peers only ever echo this value back (in `PunchHoleSent.socket_addr` and in
 * the answerer's `IceCandidate.socket_addr`), so it works as an opaque routing
 * token — but it still has to *decode* to a sane address, because the controller
 * rejects the answer when `AddrMangle::decode(socket_addr).port() == 0`
 * (`client.rs`, `if peer_addr.port() == 0 { bail!(...) }`).
 *
 * Encoding (from `hbb_common::AddrMangle::encode`, with tm = 0):
 *   v = (ip_le_u32 << 49) | port, written as 16 little-endian bytes and then
 *   truncated at the last non-zero byte.
 * Decoding that gives back exactly `ip` and `port`, with `tm == 0`.
 */
function encodeMangledAddr(ipv4: string, port: number): Uint8Array {
	const octets = ipv4.split('.').map((part) => Number(part))
	const valid = octets.length === 4
		&& octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)
	const ip = valid
		? (octets[0] | (octets[1] << 8) | (octets[2] << 16) | (octets[3] << 24)) >>> 0
		: 0
	const value = (BigInt(ip) << 49n) | BigInt(port & 0xffff)
	const bytes = new Uint8Array(16)
	let remaining = value
	for (let i = 0; i < 16; i++) {
		bytes[i] = Number(remaining & 0xffn)
		remaining >>= 8n
	}
	let end = 16
	while (end > 0 && bytes[end - 1] === 0) {
		end--
	}
	// Never return an empty blob: an empty `socket_addr` means "punch failed".
	return bytes.slice(0, Math.max(end, 1))
}

function bytesToHex(bytes: Uint8Array): string {
	let hex = ''
	for (const byte of bytes) {
		hex += byte.toString(16).padStart(2, '0')
	}
	return hex
}

/**
 * `socket_addr_v6` is an `AddrMangle` v6 payload: one IPv6 address plus a
 * little-endian u16 port. Anything else would be echoed back to the controller
 * verbatim, so reject it at the door instead of letting a malformed blob travel.
 */
function isValidSocketAddrV6(bytes: Uint8Array): boolean {
	return bytes.length === 0 || bytes.length === 18
}

/** The native proto uses int32 for ports; only 0..65535 can reach a socket. */
function isValidPunchPort(port: number): boolean {
	return Number.isInteger(port) && port >= 0 && port <= 65535
}

function accountIsolationEnabled(env: WorkerEnv): boolean {
	return env.ACCOUNT_ISOLATION === '1'
}

/**
 * D1 failures must fail closed, not reject the WebSocket handler and leave the
 * socket in an undefined state. Both helpers return "not found" on error and
 * log enough context to diagnose the database outage.
 */
async function lookupAccountId(env: WorkerEnv, licenceKey: string): Promise<string> {
	const key = licenceKey.trim()
	if (!key) return ''
	try {
		return await findAccountByPublicKey(env, key) ?? ''
	} catch (error) {
		logEvent('account key lookup failed', {
			error: error instanceof Error ? error.message : String(error),
		})
		return ''
	}
}

type DeviceBindingLookup =
	| { status: 'found'; binding: DeviceAccount }
	| { status: 'missing' }
	| { status: 'error' }

async function lookupDeviceBinding(
	env: WorkerEnv,
	peerId: string,
): Promise<DeviceBindingLookup> {
	try {
		const binding = await findDeviceAccount(env, peerId)
		return binding ? { status: 'found', binding } : { status: 'missing' }
	} catch (error) {
		logEvent('device binding lookup failed', {
			peerId,
			error: error instanceof Error ? error.message : String(error),
		})
		return { status: 'error' }
	}
}

function readSessionCookie(request: Request): string | null {
	const header = request.headers.get('Cookie')
	if (!header) return null
	for (const part of header.split(';')) {
		const separator = part.indexOf('=')
		if (separator < 0) continue
		if (part.slice(0, separator).trim() !== SESSION_COOKIE) continue
		const value = part.slice(separator + 1).trim()
		return value || null
	}
	return null
}

/**
 * Resolve a console cookie or a native access token to a user id. D1 errors are
 * treated as "not authenticated" so a control path never falls back to the
 * public account key.
 */
async function resolveAuthenticatedUserId(
	env: WorkerEnv,
	token: string | null | undefined,
): Promise<string> {
	const value = token?.trim()
	if (!value) return ''
	try {
		const user = await findSessionUser(env.DB, await hashSessionToken(value), Date.now())
		return user?.id ?? ''
	} catch (error) {
		logEvent('session token lookup failed', {
			error: error instanceof Error ? error.message : String(error),
		})
		return ''
	}
}

/**
 * Native hbbr/hbbs reject relay UUIDs containing control bytes. Enforcing the
 * same alphabet matters here because the isolated session key prefixes the
 * uuid with the account id, and `\0` is the separator.
 */
function isValidRelayUuid(value: string): boolean {
	return value.length > 0
		&& value.length <= MAX_RELAY_UUID_LENGTH
		&& /^[A-Za-z0-9_-]+$/.test(value)
}

function relaySessionKey(accountId: string, relayId: string): string {
	return accountId ? `${accountId}\u0000${relayId}` : relayId
}

/**
 * Route token for an isolated punch.
 *
 * The legacy encoder pins the timestamp to 0, which leaves only the random
 * placeholder IPv4 and port as entropy (~23 bits). A tenant boundary must not
 * rest on a value that small, so this emits a native-shaped `AddrMangle`
 * encoding with a random timestamp, IPv4 and port. Decoding still yields a
 * non-zero port, which is all the controller checks, but the token now carries
 * ~80 bits of entropy. It is only used when account isolation is on; legacy
 * deployments keep the historical value byte-for-byte.
 */
function randomRouteAddr(): Uint8Array {
	const random = crypto.getRandomValues(new Uint32Array(3))
	const tm = random[0] >>> 0
	const ip = random[1] >>> 0
	const port = 1 + (random[2] % 0xffff)
	const value = ((BigInt(ip) + BigInt(tm)) << 49n)
		| (BigInt(tm) << 17n)
		| (BigInt(port) + BigInt(tm & 0xffff))
	const bytes = new Uint8Array(16)
	let remaining = value
	for (let i = 0; i < 16; i++) {
		bytes[i] = Number(remaining & 0xffn)
		remaining >>= 8n
	}
	let end = 16
	while (end > 0 && bytes[end - 1] === 0) {
		end--
	}
	return bytes.slice(0, Math.max(end, 1))
}

/** RFC 5737 documentation range: routable-looking, never actually connected to. */
function placeholderPunchIp(): string {
	return `203.0.113.${(Math.floor(Math.random() * 253) + 1)}`
}

function randomPunchPort(): number {
	// Non-zero by construction: a zero port is how the controller reads "failed".
	return 20_000 + Math.floor(Math.random() * 40_000)
}

function identityMatches(session: HbbsSession, uuid: string): boolean {
	if (session.uuid && uuid && session.uuid !== uuid) {
		return false
	}
	return true
}

function safeCloseCode(code: number): number {
	return code >= 1000 && code <= 4999 && code !== 1004 && code !== 1005
		&& code !== 1006 && code !== 1015
		? code
		: 1000
}

export class Hbbr extends DurableObject<WorkerEnv> {
	/**
	 * Relay pairings keyed by `RequestRelay.uuid`, mirroring native hbbr's
	 * global `PEERS: HashMap<uuid, WaitingPeer>`. Many concurrent pairs live in
	 * this one Durable Object; the uuid is the only isolation boundary.
	 */
	private sessions = new Map<string, RelaySession>()
	/** Socket → role/uuid cache so the forwarding fast path never deserializes. */
	private socketIndex = new Map<WebSocket, RelaySocketAttachment>()
	/**
	 * Serializes role assignment: `timingSafeSecretEqual` is async, so without
	 * this two connections of the same uuid could both become the initiator.
	 */
	private relayHandshakeQueue: Promise<void> = Promise.resolve()
	/**
	 * Per-socket message order. A native endpoint sends `RequestRelay` and then
	 * immediately pipelines its `SignedId` identity frame on the same stream
	 * (`rd_server.rs: create_relay_connection_ -> identity_handshake`). Ticket
	 * checks are async, so without this queue the second frame is inspected
	 * while the socket is still `pending` and gets closed as an unsupported
	 * relay handshake — the exact 1003/1006 that looks like "peer closed".
	 */
	private socketMessageQueues = new Map<WebSocket, Promise<void>>()
	/** Acceptor tickets; persisted so a hibernation cannot turn a valid target into a 4001. */
	private relayAllocations: Map<string, HbbrRelayAllocation> | null = null
	private relayAllocationQueue: Promise<unknown> = Promise.resolve()

	constructor(ctx: DurableObjectState, env: WorkerEnv) {
		super(ctx, env)

		// Rebuild the session table from hibernated sockets. Attachments carry
		// the relay uuid, so a woken DO restores every pair, not just one.
		for (const socket of ctx.getWebSockets()) {
			const attachment = readRelayAttachment(socket)
			if (!attachment) {
				closeSocket(socket, 4002, 'invalid relay state')
				continue
			}

			if (attachment.role === 'pending' || !attachment.relayId) {
				// Still waiting for its RequestRelay handshake.
				this.socketIndex.set(socket, {
					role: 'pending',
					relayId: '',
					connectedAt: attachment.connectedAt,
				})
				continue
			}

			if (accountIsolationEnabled(this.env)
				&& (!attachment.accountId
					|| !attachment.relayId.startsWith(`${attachment.accountId}\u0000`))) {
				// A relay endpoint restored without a tenant, or with a session
				// key that does not belong to that tenant, predates isolation or
				// was corrupted; it cannot be trusted with a pairing.
				closeSocket(socket, 4002, 'relay tenant missing')
				continue
			}

			const session = this.getOrCreateSession(attachment.relayId)
			const bound = attachment.role === 'initiator'
				? session.initiator
				: session.acceptor
			if (bound) {
				// A third socket claiming an occupied role is not a valid pair.
				closeSocket(socket, 4002, 'relay session is full')
				continue
			}

			if (attachment.role === 'initiator') {
				session.initiator = socket
			} else {
				session.acceptor = socket
			}
			this.socketIndex.set(socket, {
				role: attachment.role,
				relayId: attachment.relayId,
				accountId: attachment.accountId,
				authenticatedUserId: attachment.authenticatedUserId,
				connectedAt: attachment.connectedAt,
			})
		}

		// Re-derive handshake deadlines from the original connect times so a
		// hibernated half-open session cannot buy itself a fresh timeout.
		for (const session of this.sessions.values()) {
			if (session.initiator && session.acceptor) {
				session.deadlineAt = 0
				continue
			}
			const connectedAt = this.endpointConnectedAt(session) ?? Date.now()
			session.deadlineAt = connectedAt + this.handshakeTimeoutMs
		}

		if (this.sessions.size > 0 || this.socketIndex.size > 0) {
			ctx.blockConcurrencyWhile(async () => {
				await this.reconcileHandshakeAlarm().catch((error) => {
					logEvent('failed to schedule relay handshake cleanup', {
						error: error instanceof Error ? error.message : String(error),
					})
				})
			})
		}
	}

	async warmup(): Promise<void> {
		// Calling this RPC instantiates the DO before the clients dial its WebSocket.
	}

	/**
	 * hbbs calls this after authenticating the controller and before forwarding
	 * `RequestRelay` to the target. The target's own relay connection carries
	 * no token/device id, so this ticket is the one-shot proof that the uuid was
	 * authorized for a bound target in the account.
	 */
	async registerRelayAllocation(
		accountId: string,
		uuid: string,
		targetId: string,
		targetUuid: string,
	): Promise<boolean> {
		if (!accountId || !isValidRelayUuid(uuid)
			|| !isValidPeerId(targetId) || !targetUuid) {
			return false
		}
		const key = relaySessionKey(accountId, uuid)
		return this.withRelayAllocations((allocations) => {
			const existing = allocations.get(key)
			if (existing) {
				// A retry of the same pairing is idempotent, but a live ticket
				// must never be rebound to a different tenant/device or have
				// its clock reset to hand both roles out a second time.
				if (existing.accountId !== accountId
					|| existing.uuid !== uuid
					|| existing.targetId !== targetId
					|| existing.targetUuid !== targetUuid) {
					return false
				}
				return true
			}
			while (allocations.size >= MAX_RELAY_ALLOCATIONS) {
				const oldest = allocations.keys().next().value
				if (oldest === undefined) break
				allocations.delete(oldest)
			}
			allocations.set(key, {
				accountId,
				uuid,
				targetId,
				targetUuid,
				createdAt: Date.now(),
				initiatorUsed: false,
				acceptorUsed: false,
			})
			return true
		})
	}

	/**
	 * Read a live ticket without consuming it. Callers must finish every other
	 * check (account, target, binding, role capacity) before calling
	 * `consumeRelayAllocation`, so a malformed or late request cannot burn a
	 * role that a legitimate endpoint still needs.
	 */
	private async peekRelayAllocation(key: string): Promise<HbbrRelayAllocation | null> {
		return this.withRelayAllocations((allocations) => {
			const allocation = allocations.get(key)
			if (!allocation) return null
			if (Date.now() - allocation.createdAt >= RELAY_ALLOCATION_TTL_MS) {
				allocations.delete(key)
				return null
			}
			return { ...allocation }
		})
	}

	/** Atomically claim one role of a ticket. Returns false if already consumed. */
	private async consumeRelayAllocation(
		key: string,
		role: 'initiator' | 'acceptor',
	): Promise<boolean> {
		return this.withRelayAllocations((allocations) => {
			const allocation = allocations.get(key)
			if (!allocation || Date.now() - allocation.createdAt >= RELAY_ALLOCATION_TTL_MS) {
				allocations.delete(key)
				return false
			}
			const used = role === 'initiator' ? 'initiatorUsed' : 'acceptorUsed'
			if (allocation[used]) return false
			allocation[used] = true
			// Keep the ticket (and its other role flag) until the original TTL so
			// a replay cannot re-register the uuid to reset a consumed role.
			return true
		})
	}

	private async withRelayAllocations<T>(
		fn: (allocations: Map<string, HbbrRelayAllocation>) => T | Promise<T>,
	): Promise<T> {
		const run = this.relayAllocationQueue.then(async () => {
			if (!this.relayAllocations) {
				const stored = await this.ctx.storage.get<Record<string, HbbrRelayAllocation>>(
					RELAY_ALLOCATION_STORAGE_KEY,
				)
				this.relayAllocations = new Map(Object.entries(stored ?? {}))
			}
			const allocations = this.relayAllocations
			const now = Date.now()
			for (const [key, allocation] of [...allocations]) {
				if (now - allocation.createdAt >= RELAY_ALLOCATION_TTL_MS) {
					allocations.delete(key)
				}
			}
			const result = await fn(allocations)
			await this.ctx.storage.put(
				RELAY_ALLOCATION_STORAGE_KEY,
				Object.fromEntries(allocations),
			)
			return result
		})
		this.relayAllocationQueue = run.catch(() => undefined)
		return run
	}

	async fetch(req: Request): Promise<Response> {
		if (!isWebSocketUpgrade(req)) {
			return upgradeRequiredResponse()
		}

		// Every client dials this one endpoint, so a busy relay DO legitimately
		// holds many sockets. The cap is on connections that have not finished
		// their RequestRelay handshake yet, aggregated across all sessions.
		this.pruneClosedSockets()
		if (this.countPendingSockets() >= this.maxPendingConnections) {
			logEvent('relay connection rejected', { reason: 'too many pending connections' })
			return new Response('Too many pending relay connections', { status: 503 })
		}

		const authenticatedUserId = accountIsolationEnabled(this.env)
			? await resolveAuthenticatedUserId(this.env, readSessionCookie(req))
			: ''
		const webSocketPair = new WebSocketPair()
		const [client, server] = Object.values(webSocketPair)
		this.ctx.acceptWebSocket(server)
		const connectedAt = Date.now()
		server.serializeAttachment({
			role: 'pending',
			relayId: '',
			authenticatedUserId,
			connectedAt,
		} satisfies RelaySocketAttachment)
		this.socketIndex.set(server, {
			role: 'pending',
			relayId: '',
			authenticatedUserId,
			connectedAt,
		})
		this.ctx.waitUntil(this.reconcileHandshakeAlarm().catch((error) => {
			logEvent('failed to schedule relay handshake cleanup', {
				error: error instanceof Error ? error.message : String(error),
			})
		}))

		return new Response(null, {
			status: 101,
			webSocket: client,
		})
	}

	async webSocketMessage(socket: WebSocket, message: RelayMessage): Promise<void> {
		// A native client writes RelayResponse/RequestRelay and the identity
		// handshake (SignedId) back-to-back on one stream. Durable Object message
		// events can overlap while an earlier handler awaits D1, so serialize per
		// socket: the role must be assigned before the next frame is examined.
		const previous = this.socketMessageQueues.get(socket) ?? Promise.resolve()
		const next = previous.then(() => this.processRelayMessage(socket, message))
		// Keep the queue alive on failure so a later frame still sees the ordered
		// chain instead of racing a half-finished handshake.
		const settled = next.catch((error) => {
			logEvent('relay message failed unexpectedly', {
				error: error instanceof Error ? error.message : String(error),
			})
			closeSocket(socket, 1011, 'relay message failed')
		})
		this.socketMessageQueues.set(socket, settled)
		try {
			await settled
		} finally {
			// Only the newest message owns the queue; older handlers must not
			// delete the chain that a newer frame is still waiting on.
			if (this.socketMessageQueues.get(socket) === settled) {
				this.socketMessageQueues.delete(socket)
			}
		}
	}

	private async processRelayMessage(socket: WebSocket, message: RelayMessage): Promise<void> {
		const binding = this.resolveSocketBinding(socket)
		if (binding && binding.role !== 'pending' && binding.relayId) {
			const session = this.sessions.get(binding.relayId)
			if (!session) {
				// The session was reaped (timeout) while this socket lingered.
				closeSocket(socket, 4008, 'relay session expired')
				return
			}

			if (binding.role === 'initiator') {
				this.forwardMessage(session, message, 'initiator')
			} else {
				this.forwardMessage(session, message, 'acceptor')
			}
			return
		}

		if (!(message instanceof ArrayBuffer)) {
			closeSocket(socket, 1003, 'binary relay handshake required')
			return
		}
		if (message.byteLength > MAX_RENDEZVOUS_MESSAGE_BYTES) {
			closeSocket(socket, 1009, 'relay handshake is too large')
			return
		}

		let msg: rendezvous.RendezvousMessage
		try {
			msg = rendezvous.RendezvousMessage.fromBinary(new Uint8Array(message))
		} catch (error) {
			logEvent('invalid relay handshake', {
				error: error instanceof Error ? error.message : String(error),
			})
			closeSocket(socket, 1003, 'invalid relay handshake')
			return
		}

		if (msg.union?.oneofKind !== 'requestRelay') {
			closeSocket(socket, 1003, 'unsupported relay handshake')
			return
		}
		const requestRelay = msg.union.requestRelay

		// Serialize the role assignments so two connections for the same uuid
		// cannot both become the initiator while the async secret comparison is
		// in progress.
		const next = this.relayHandshakeQueue.then(() =>
			this.handleRequestRelay(requestRelay, socket))
		this.relayHandshakeQueue = next.catch(() => undefined)
		try {
			await next
		} catch (error) {
			logEvent('relay handshake failed unexpectedly', {
				error: error instanceof Error ? error.message : String(error),
			})
			closeSocket(socket, 1011, 'relay handshake failed')
		}
	}

	async webSocketClose(
		ws: WebSocket,
		code: number,
		_reason: string,
		_wasClean: boolean,
	): Promise<void> {
		const binding = this.resolveSocketBinding(ws)
		this.socketIndex.delete(ws)
		this.socketMessageQueues.delete(ws)

		if (binding && binding.role !== 'pending' && binding.relayId) {
			const session = this.sessions.get(binding.relayId)
			if (session) {
				this.closeSession(session, safeCloseCode(code), 'peer closed')
			}
			return
		}

		await this.reconcileHandshakeAlarm()
	}

	async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
		const binding = this.resolveSocketBinding(ws)
		logEvent('relay websocket error', {
			role: binding?.role ?? 'pending',
			relayId: binding?.relayId ?? '',
			error: error instanceof Error ? error.message : String(error),
		})

		if (binding && binding.role !== 'pending' && binding.relayId) {
			const session = this.sessions.get(binding.relayId)
			if (session) {
				this.closeSession(session, 1011, 'relay socket error')
				return
			}
		}

		this.socketIndex.delete(ws)
		this.socketMessageQueues.delete(ws)
		closeSocket(ws, 1011, 'relay socket error')
		await this.reconcileHandshakeAlarm()
	}

	async alarm(): Promise<void> {
		const now = Date.now()

		// Expire half-open pairings. A session with both endpoints attached has
		// deadlineAt 0 and is never reaped here.
		for (const [relayId, session] of [...this.sessions]) {
			if (session.initiator && session.acceptor) {
				continue
			}
			if (session.deadlineAt && session.deadlineAt <= now) {
				logEvent('relay handshake timeout', { relayId })
				this.closeSession(session, 4008, 'relay handshake timeout')
			}
		}

		// A socket that connected but never sent RequestRelay still has to be
		// reaped, otherwise it holds a pending slot forever.
		for (const [socket, binding] of [...this.socketIndex]) {
			if (binding.role !== 'pending') {
				continue
			}
			if (now - binding.connectedAt < this.handshakeTimeoutMs) {
				continue
			}
			this.socketIndex.delete(socket)
			closeSocket(socket, 4008, 'relay handshake timeout')
		}

		try {
			await this.withRelayAllocations(() => undefined)
		} catch (error) {
			logEvent('relay allocation prune failed', {
				error: error instanceof Error ? error.message : String(error),
			})
		}

		await this.reconcileHandshakeAlarm()
	}

	private get maxQueueMessages(): number {
		return readPositiveInteger(
			this.env.MAX_RELAY_QUEUE_MESSAGES,
			DEFAULT_RELAY_QUEUE_MESSAGES,
			1,
			1024,
		)
	}

	private get maxQueueBytes(): number {
		return readPositiveInteger(
			this.env.MAX_RELAY_QUEUE_BYTES,
			DEFAULT_RELAY_QUEUE_BYTES,
			64 * 1024,
			64 * 1024 * 1024,
		)
	}

	private get maxBufferedBytes(): number {
		return readPositiveInteger(
			this.env.MAX_RELAY_BUFFERED_BYTES,
			DEFAULT_RELAY_BUFFERED_BYTES,
			64 * 1024,
			64 * 1024 * 1024,
		)
	}

	private get handshakeTimeoutMs(): number {
		return readPositiveInteger(
			this.env.RELAY_HANDSHAKE_TIMEOUT_MS,
			DEFAULT_RELAY_HANDSHAKE_TIMEOUT_MS,
			5_000,
			5 * 60 * 1_000,
		)
	}

	private async handleRequestRelay(
		req: rendezvous.RequestRelay,
		socket: WebSocket,
	): Promise<void> {
		const handshakeStartedAt = Date.now()
		const existing = this.resolveSocketBinding(socket)
		if (existing && existing.role !== 'pending') {
			// Already bound to a pairing; a second handshake on the same socket
			// is a protocol error, not a new session.
			return
		}

		const relayId = req.uuid.trim()
		if (!relayId) {
			logEvent('relay rejected because uuid is missing')
			closeSocket(socket, 4003, 'relay uuid missing')
			return
		}
		if (!isValidRelayUuid(relayId)) {
			logEvent('relay rejected because uuid is malformed')
			closeSocket(socket, 4003, 'relay uuid malformed')
			return
		}

		let accountId = ''
		let controller = false
		let authenticatedUserId = existing?.authenticatedUserId ?? ''
		// A native endpoint presents neither a cookie nor a token on its
		// create_relay() socket (reference/client.rs create_relay). The hbbs-
		// issued ticket is what proves the pairing was brokered. Set the role
		// only once every other check passes so a rejected/late request cannot
		// burn a role a legitimate endpoint still needs.
		let ticketRole: 'initiator' | 'acceptor' | null = null
		let ticketTargetUuid = ''
		const isolation = accountIsolationEnabled(this.env)

		if (isolation) {
			// Account isolation replaces the shared RELAY_KEY entirely. A global
			// key must never be accepted as a fallback here, otherwise one leaked
			// deployment secret re-opens every tenant's relay.
			accountId = await lookupAccountId(this.env, req.licenceKey)
			if (!accountId) {
				logEvent('relay authentication failed', { reason: 'account key not found' })
				closeSocket(socket, 4001, 'unauthorized')
				return
			}

			// Native initiators put the target peer id in `id`; native acceptors
			// leave it empty. The shape therefore identifies the role, not the
			// connection order, which also closes the first-connection race.
			controller = req.id.trim().length > 0
			// Namespacing the pairing key is what makes the same uuid in two
			// accounts two different sessions. Without it, account B could join
			// account A's half-open pairing and read its frames.
			const sessionKey = relaySessionKey(accountId, relayId)

			if (controller) {
				const cookieUserId = existing?.authenticatedUserId ?? ''
				const tokenUserId = req.token
					? await resolveAuthenticatedUserId(this.env, req.token)
					: ''
				const hasCookie = cookieUserId === accountId
				const hasToken = tokenUserId === accountId

				if (!hasCookie && !hasToken) {
					// An explicit but invalid token is never a reason to fall
					// back to a ticket: that would turn a failed credential
					// check into an authorization downgrade.
					if (req.token) {
						logEvent('relay authentication failed', { reason: 'controller token invalid' })
						closeSocket(socket, 4001, 'unauthorized')
						return
					}
					let ticket: HbbrRelayAllocation | null
					try {
						ticket = await this.peekRelayAllocation(sessionKey)
					} catch (error) {
						logEvent('relay allocation lookup failed', {
							error: error instanceof Error ? error.message : String(error),
						})
						closeSocket(socket, 1011, 'relay allocation failed')
						return
					}
					if (!ticket || ticket.accountId !== accountId
						|| ticket.targetId !== req.id.trim() || ticket.initiatorUsed) {
						logEvent('relay authentication failed', {
							reason: 'controller has no valid account session',
						})
						closeSocket(socket, 4001, 'unauthorized')
						return
					}
					ticketRole = 'initiator'
					ticketTargetUuid = ticket.targetUuid
				} else {
					authenticatedUserId = cookieUserId || tokenUserId
				}

				// The controller names the peer it wants to reach. If that peer
				// is bound to another tenant, the account key does not authorize
				// it. Unbound ids remain acceptable for cookie/token controllers,
				// but a ticket is tied to a concrete device and must match it.
				const peerId = req.id.trim()
				const lookup = await lookupDeviceBinding(this.env, peerId)
				if (lookup.status === 'error') {
					logEvent('relay authentication failed', {
						reason: 'peer binding lookup failed',
						peerId,
					})
					closeSocket(socket, 1011, 'relay lookup failed')
					return
				}
				if (lookup.status === 'found' && lookup.binding.userId !== accountId) {
					logEvent('relay authentication failed', {
						reason: 'peer belongs to another account',
						peerId,
					})
					closeSocket(socket, 4001, 'unauthorized')
					return
				}
				if (ticketRole === 'initiator'
					&& (lookup.status !== 'found' || lookup.binding.uuid !== ticketTargetUuid)) {
					logEvent('relay authentication failed', {
						reason: 'relay ticket target mismatch',
						peerId,
					})
					closeSocket(socket, 4001, 'unauthorized')
					return
				}
			} else {
				let ticket: HbbrRelayAllocation | null
				try {
					ticket = await this.peekRelayAllocation(sessionKey)
				} catch (error) {
					logEvent('relay allocation lookup failed', {
						error: error instanceof Error ? error.message : String(error),
					})
					closeSocket(socket, 1011, 'relay allocation failed')
					return
				}
				if (!ticket || ticket.accountId !== accountId
					|| ticket.uuid !== relayId || ticket.acceptorUsed) {
					logEvent('relay authentication failed', {
						reason: 'acceptor has no relay ticket',
					})
					closeSocket(socket, 4001, 'unauthorized')
					return
				}
				// A ticket is bound to the device that was online when hbbs
				// issued it. If that peer id has since been rebound to another
				// uuid, the old acceptor must not be allowed to claim the
				// relay session.
				const ticketTarget = await lookupDeviceBinding(this.env, ticket.targetId)
				if (ticketTarget.status === 'error') {
					logEvent('relay authentication failed', {
						reason: 'peer binding lookup failed',
						peerId: ticket.targetId,
					})
					closeSocket(socket, 1011, 'relay lookup failed')
					return
				}
				if (ticketTarget.status !== 'found'
					|| ticketTarget.binding.userId !== accountId
					|| ticketTarget.binding.uuid !== ticket.targetUuid) {
					logEvent('relay authentication failed', {
						reason: 'relay ticket target mismatch',
						peerId: ticket.targetId,
					})
					closeSocket(socket, 4001, 'unauthorized')
					return
				}
				ticketRole = 'acceptor'
				ticketTargetUuid = ticket.targetUuid
			}
		} else {
			const relayKey = resolveRelayKey(this.env.RELAY_KEY)
			if (!relayKey) {
				logEvent('relay rejected because RELAY_KEY is not configured')
				closeSocket(socket, 1011, 'relay is not configured')
				return
			}
			if (!(await timingSafeSecretEqual(req.licenceKey, relayKey))) {
				logEvent('relay authentication failed')
				closeSocket(socket, 4001, 'unauthorized')
				return
			}
		}

		// Namespacing the pairing key is what makes the same uuid in two
		// accounts two different sessions. Without it, account B could join
		// account A's half-open pairing and read its frames.
		const sessionKey = relaySessionKey(accountId, relayId)

		const session = this.getOrCreateSession(sessionKey)
		this.pruneSessionEndpoints(session)

		let role: RelayEndpointRole
		if (isolation) {
			if ((controller && session.initiator) || (!controller && session.acceptor)) {
				closeSocket(socket, 4002, 'relay session is full')
				return
			}
			role = controller ? 'initiator' : 'acceptor'
		} else if (!session.initiator) {
			role = 'initiator'
		} else if (!session.acceptor) {
			role = 'acceptor'
		} else {
			closeSocket(socket, 4002, 'relay session is full')
			return
		}

		// Every check has passed and the role is free. Claim the ticket role
		// atomically; a concurrent/replayed socket reaching this point for the
		// same role will be rejected rather than pairing twice.
		if (ticketRole) {
			let claimed: boolean
			try {
				claimed = await this.consumeRelayAllocation(sessionKey, ticketRole)
			} catch (error) {
				logEvent('relay allocation consume failed', {
					error: error instanceof Error ? error.message : String(error),
				})
				closeSocket(socket, 1011, 'relay allocation failed')
				return
			}
			if (!claimed) {
				logEvent('relay authentication failed', { reason: 'relay ticket already used' })
				closeSocket(socket, 4001, 'unauthorized')
				return
			}
		}

		if (role === 'initiator') {
			session.initiator = socket
		} else {
			session.acceptor = socket
		}

		const connectedAt = Date.now()
		const attachment: RelaySocketAttachment = {
			role,
			relayId: sessionKey,
			accountId,
			authenticatedUserId,
			connectedAt,
		}
		socket.serializeAttachment(attachment)
		this.socketIndex.set(socket, attachment)
		logEvent('relay socket assigned', {
			traceId: relayTraceId(relayId),
			role,
			stageMs: Date.now() - handshakeStartedAt,
			paired: Boolean(session.initiator && session.acceptor),
			pairingMs: session.initiator && session.acceptor
				? Date.now() - Math.min(
					this.socketIndex.get(session.initiator)?.connectedAt ?? connectedAt,
					this.socketIndex.get(session.acceptor)?.connectedAt ?? connectedAt,
				)
				: 0,
		})

		// The side that was already connected has buffered frames waiting for
		// this one; hand them to the socket that just joined. `direction` names
		// the side that *sent* them, so the target is always `socket` here.
		const flushResult = this.flushQueue(socket, session,
			role === 'initiator' ? 'acceptor' : 'initiator')
		if (flushResult === 'failed') {
			return
		}
		if (flushResult === 'blocked') {
			this.scheduleDrain(session)
		}

		if (session.initiator && session.acceptor) {
			session.deadlineAt = 0
		} else if (!session.deadlineAt) {
			session.deadlineAt = connectedAt + this.handshakeTimeoutMs
		}

		await this.reconcileHandshakeAlarm()
	}

	private resolveSocketBinding(socket: WebSocket): RelaySocketAttachment | undefined {
		const cached = this.socketIndex.get(socket)
		if (cached) {
			return cached
		}
		const attachment = readRelayAttachment(socket)
		if (!attachment) {
			return undefined
		}
		this.socketIndex.set(socket, attachment)
		return attachment
	}

	private getOrCreateSession(relayId: string): RelaySession {
		let session = this.sessions.get(relayId)
		if (!session) {
			session = {
				relayId,
				pendingFromInitiator: [],
				pendingFromAcceptor: [],
				pendingFromInitiatorBytes: 0,
				pendingFromAcceptorBytes: 0,
				deadlineAt: 0,
			}
			this.sessions.set(relayId, session)
		}
		return session
	}

	private endpointConnectedAt(session: RelaySession): number | undefined {
		const initiatorAt = session.initiator
			? this.socketIndex.get(session.initiator)?.connectedAt
			: undefined
		const acceptorAt = session.acceptor
			? this.socketIndex.get(session.acceptor)?.connectedAt
			: undefined
		if (initiatorAt === undefined) {
			return acceptorAt
		}
		if (acceptorAt === undefined) {
			return initiatorAt
		}
		return Math.min(initiatorAt, acceptorAt)
	}

	private countPendingSockets(): number {
		let count = 0
		for (const [socket, binding] of this.socketIndex) {
			if (binding.role === 'pending' && socket.readyState < 2) {
				count++
			}
		}
		return count
	}

	private get maxPendingConnections(): number {
		return readPositiveInteger(
			this.env.MAX_PENDING_CONNECTIONS,
			DEFAULT_MAX_PENDING_CONNECTIONS,
			16,
			10_000,
		)
	}

	/** Drop endpoints whose socket has already gone away. */
	private pruneSessionEndpoints(session: RelaySession): void {
		if (session.initiator && session.initiator.readyState >= 2) {
			session.initiator = undefined
		}
		if (session.acceptor && session.acceptor.readyState >= 2) {
			session.acceptor = undefined
		}
	}

	private pruneClosedSockets(): void {
		for (const session of this.sessions.values()) {
			this.pruneSessionEndpoints(session)
		}
	}

	private forwardMessage(
		session: RelaySession,
		message: RelayMessage,
		direction: RelayEndpointRole,
	): void {
		// Optional diagnostics: `RELAY_DEBUG_FRAMES=1` records the first frames
		// of each direction, which is what identified the SignedId/TestDelay
		// ordering bug. Off by default so production logs stay quiet.
		const debugFrames = this.env.RELAY_DEBUG_FRAMES === '1'
		const loggedKey = direction === 'initiator' ? 'loggedFromInitiator' : 'loggedFromAcceptor'
		const logged = session[loggedKey] ?? 0
		if (debugFrames && logged < 6) {
			session[loggedKey] = logged + 1
			const size = messageByteLength(message)
			let head = ''
			try {
				const bytes = typeof message === 'string'
					? new TextEncoder().encode(message)
					: new Uint8Array(message)
				head = Array.from(bytes.subarray(0, 12))
					.map((b) => b.toString(16).padStart(2, '0'))
					.join(' ')
			} catch {
				head = '?'
			}
			logEvent('relay frame', { direction, size, head, relayId: session.relayId })
		}

		// Frames sent by the initiator are destined for the acceptor, and vice versa.
		const target = direction === 'initiator' ? session.acceptor : session.initiator
		const queue = direction === 'initiator'
			? session.pendingFromInitiator
			: session.pendingFromAcceptor

		if (target && isOpen(target)) {
			if (queue.length > 0) {
				// 上一帧因为对端缓冲满被积压过；先试着把积压吐出去。
				if (this.flushQueue(target, session, direction) === 'failed') {
					return
				}
				// 还有积压就不能让新帧插队 —— 这是字节流，顺序乱了等于把
				// protobuf 流拼坏。直接排到队尾。
				if (queue.length > 0) {
					this.enqueueFrame(session, direction, queue, message)
					return
				}
			}
			const result = this.trySend(target, message)
			if (result === 'ok') {
				return
			}
			if (result === 'failed') {
				this.closeSession(session, 1013, 'relay delivery failed')
				return
			}
			// 'busy'：对端 socket 缓冲还没排空。这里**不能**直接断开会话 ——
			// 视频关键帧一来就是几 MB 的突发，慢链路上必然触发。断线比卡顿
			// 更糟：用户看到的是「连接已断开」。改为进有界队列，队列也满了
			// 才算真的过载。
			this.enqueueFrame(session, direction, queue, message)
			return
		}
		if (target) {
			// socket 已经不 open 了，交给 closeSession 统一收尾。
			this.closeSession(session, 1013, 'relay peer closed')
			return
		}

		this.enqueueFrame(session, direction, queue, message)
	}

	private enqueueFrame(
		session: RelaySession,
		direction: RelayEndpointRole,
		queue: RelayMessage[],
		message: RelayMessage,
	): void {
		const size = messageByteLength(message)
		const currentBytes = direction === 'initiator'
			? session.pendingFromInitiatorBytes
			: session.pendingFromAcceptorBytes
		if (queue.length >= this.maxQueueMessages
			|| currentBytes + size > this.maxQueueBytes) {
			logEvent('relay pending queue limit reached', { direction, relayId: session.relayId })
			this.closeSession(session, 1009, 'relay queue limit reached')
			return
		}

		queue.push(message)
		if (direction === 'initiator') {
			session.pendingFromInitiatorBytes += size
		} else {
			session.pendingFromAcceptorBytes += size
		}
		this.scheduleDrain(session)
	}

	private scheduleDrain(session: RelaySession): void {
		if (session.drainTimer !== undefined || !session.initiator || !session.acceptor
			|| this.sessions.get(session.relayId) !== session
			|| (!session.pendingFromInitiator.length && !session.pendingFromAcceptor.length)) {
			return
		}
		const delay = session.drainDelayMs ?? RELAY_DRAIN_MIN_MS
		session.drainTimer = setTimeout(() => {
			session.drainTimer = undefined
			if (this.sessions.get(session.relayId) !== session) return
			const before = session.pendingFromInitiatorBytes + session.pendingFromAcceptorBytes
			if (this.flushQueue(session.acceptor, session, 'initiator') === 'failed') return
			if (this.flushQueue(session.initiator, session, 'acceptor') === 'failed') return
			const after = session.pendingFromInitiatorBytes + session.pendingFromAcceptorBytes
			session.drainDelayMs = after < before ? RELAY_DRAIN_MIN_MS
				: Math.min(delay * 2, RELAY_DRAIN_MAX_MS)
			this.scheduleDrain(session)
		}, delay)
	}

	private trySend(target: WebSocket, message: RelayMessage): 'ok' | 'busy' | 'failed' {
		const bufferedAmount = (target as BufferedWebSocket).bufferedAmount ?? 0
		if (!isOpen(target)) {
			return 'failed'
		}
		// Account for the frame about to be sent. Permit one large keyframe
		// on an empty buffer so a frame larger than the watermark cannot starve.
		if (bufferedAmount > 0
			&& bufferedAmount + messageByteLength(message) > this.maxBufferedBytes) {
			return 'busy'
		}
		try {
			target.send(message)
			return 'ok'
		} catch (error) {
			logEvent('relay send failed', {
				error: error instanceof Error ? error.message : String(error),
			})
			return 'failed'
		}
	}

	private flushQueue(
		target: WebSocket | undefined,
		session: RelaySession,
		direction: RelayEndpointRole,
	): 'drained' | 'blocked' | 'failed' {
		const queue = direction === 'initiator'
			? session.pendingFromInitiator
			: session.pendingFromAcceptor
		const stalledKey = direction === 'initiator'
			? 'stalledFromInitiatorAt' : 'stalledFromAcceptorAt'
		if (!target || queue.length === 0) {
			session[stalledKey] = undefined
			return 'drained'
		}

		let sent = 0
		let result: 'ok' | 'busy' | 'failed' = 'ok'
		while (sent < queue.length) {
			result = this.trySend(target, queue[sent])
			if (result !== 'ok') {
				break
			}
			sent++
		}

		if (sent > 0) {
			queue.splice(0, sent)
		}
		let remainingBytes = 0
		for (const pending of queue) {
			remainingBytes += messageByteLength(pending)
		}
		if (direction === 'initiator') {
			session.pendingFromInitiatorBytes = remainingBytes
		} else {
			session.pendingFromAcceptorBytes = remainingBytes
		}

		if (result === 'failed') {
			this.closeSession(session, 1013, 'relay delivery failed')
			return 'failed'
		}
		if (queue.length > 0) {
			if (sent > 0 || session[stalledKey] === undefined) session[stalledKey] = Date.now()
			if (Date.now() - session[stalledKey]! >= RELAY_STALL_TIMEOUT_MS) {
				this.closeSession(session, 1013, 'relay send stalled')
				return 'failed'
			}
			return 'blocked'
		}
		session[stalledKey] = undefined
		if (!session.pendingFromInitiator.length && !session.pendingFromAcceptor.length) {
			if (session.drainTimer !== undefined) clearTimeout(session.drainTimer)
			session.drainTimer = undefined
			session.drainDelayMs = undefined
		}
		return 'drained'
	}

	private closeSession(session: RelaySession, code: number, reason: string): void {
		// A relay may be half-open: one endpoint authenticated while the other
		// has not. Close both so the pairing cannot be reused, then forget it.
		const sockets = [session.initiator, session.acceptor]
		if (session.drainTimer !== undefined) clearTimeout(session.drainTimer)
		session.drainTimer = undefined
		session.drainDelayMs = undefined
		session.stalledFromInitiatorAt = undefined
		session.stalledFromAcceptorAt = undefined
		session.initiator = undefined
		session.acceptor = undefined
		session.pendingFromInitiator = []
		session.pendingFromAcceptor = []
		session.pendingFromInitiatorBytes = 0
		session.pendingFromAcceptorBytes = 0
		this.sessions.delete(session.relayId)

		for (const socket of sockets) {
			if (!socket) {
				continue
			}
			this.socketIndex.delete(socket)
			closeSocket(socket, code, reason)
		}

		this.ctx.waitUntil(this.reconcileHandshakeAlarm().catch((error) => {
			logEvent('failed to clear relay alarm', {
				error: error instanceof Error ? error.message : String(error),
			})
		}))
	}

	private async reconcileHandshakeAlarm(): Promise<void> {
		const now = Date.now()
		let next = Number.POSITIVE_INFINITY

		for (const session of this.sessions.values()) {
			if (session.deadlineAt > 0 && session.deadlineAt < next) {
				next = session.deadlineAt
			}
		}
		for (const binding of this.socketIndex.values()) {
			if (binding.role !== 'pending') {
				continue
			}
			const expiresAt = binding.connectedAt + this.handshakeTimeoutMs
			if (expiresAt > now && expiresAt < next) {
				next = expiresAt
			}
		}

		if (Number.isFinite(next)) {
			await this.ctx.storage.setAlarm(next)
		} else {
			await this.ctx.storage.deleteAlarm()
		}
	}
}

export class Hbbs extends DurableObject<WorkerEnv> {
	private sessions = new Map<string, HbbsSession>()
	/**
	 * In-flight WebRTC punches keyed by the mangled address handed to the
	 * controller. Rebuilt from socket attachments in the constructor so a
	 * hibernation cycle between the offer and the answer does not lose the route.
	 */
	private punchRoutes = new Map<string, PunchRoute>()
	/**
	 * Relay uuids handed to targets. Native targets acknowledge with a
	 * `RelayResponse` that carries no id, so this is the only way to prove the
	 * ack belongs to the tenant we allocated the relay for.
	 */
	private relayAllocations = new Map<string, RelayAllocation>()
	private origin = ''
	// Kept in memory only; after hibernation it is re-derived from the stored
	// alarm so frequent wake-ups cannot keep postponing the heartbeat.
	private nextHeartbeatAt = 0

	constructor(ctx: DurableObjectState, env: WorkerEnv) {
		super(ctx, env)

		// Production deployments provide HBBS_RELAY_URL, so the relay URL can
		// be built without waking storage on every hibernation cycle. Keep the
		// storage fallback for local/dev deployments that only know their request
		// origin.
		if (!env.HBBS_RELAY_URL?.trim()) {
			ctx.blockConcurrencyWhile(async () => {
				this.origin = await ctx.storage.get<string>(ORIGIN_STORAGE_KEY) ?? ''
			})
		}

		for (const webSocket of ctx.getWebSockets()) {
			const meta = readHbbsAttachment(webSocket)
			if (!meta) {
				// Older deployments did not attach metadata until registration.
				webSocket.serializeAttachment({
					kind: 'pending',
					connectedAt: Date.now(),
					colo: '',
				} satisfies PendingSocketAttachment)
				continue
			}
			if (meta.kind === 'punch') {
				if (accountIsolationEnabled(this.env) && !meta.accountId) {
					// A punch socket restored without a tenant cannot be trusted
					// to route another tenant's answer.
					closeSocket(webSocket, 4002, 'punch tenant missing')
					continue
				}
				this.punchRoutes.set(meta.addrHex, {
					socket: webSocket,
					targetId: meta.targetId,
					targetUuid: meta.targetUuid ?? '',
					accountId: meta.accountId ?? '',
					createdAt: meta.connectedAt,
					attemptId: meta.attemptId,
					relayBrokerUuid: meta.relayBrokerUuid,
				})
				continue
			}
			if (meta.kind !== 'session') {
				continue
			}
			// An unbound session is legitimate: native clients register before the
			// user logs in. Its tenant is resolved lazily from account_devices on
			// the first punch, where a mismatched uuid is rejected.
			const existing = this.sessions.get(meta.id)
			if (!existing || existing.registeredAt <= meta.registeredAt) {
				this.sessions.set(meta.id, {
					...meta,
					accountId: meta.accountId ?? '',
					authenticatedUserId: meta.authenticatedUserId ?? '',
					socket: webSocket,
				})
			} else {
				closeSocket(webSocket, 4009, 'duplicate session')
			}
		}
	}

	async fetch(req: Request): Promise<Response> {
		if (!isWebSocketUpgrade(req)) {
			// Worker -> DO introspection for the web console. Only reachable
			// through the HBBS binding: `/ws/id` rejects non-upgrade requests
			// before forwarding, so a public request never lands here.
			if (new URL(req.url).origin === HBBS_INTERNAL_ORIGIN) {
				return this.handleInternalRequest(req)
			}
			return upgradeRequiredResponse()
		}
		if (this.countPendingSockets() >= this.maxPendingConnections) {
			return new Response('Too many pending connections', { status: 503 })
		}

		const requestOrigin = new URL(req.url).origin
		if (this.origin !== requestOrigin) {
			this.origin = requestOrigin
			if (!this.env.HBBS_RELAY_URL?.trim()) {
				this.ctx.waitUntil(this.ctx.storage.put(ORIGIN_STORAGE_KEY, this.origin).catch((error) => {
					logEvent('failed to persist rendezvous origin', {
						error: error instanceof Error ? error.message : String(error),
					})
				}))
			}
		}

		const authenticatedUserId = accountIsolationEnabled(this.env)
			? await resolveAuthenticatedUserId(this.env, readSessionCookie(req))
			: ''
		const webSocketPair = new WebSocketPair()
		const [client, server] = Object.values(webSocketPair)
		this.ctx.acceptWebSocket(server)
		server.serializeAttachment({
			kind: 'pending',
			connectedAt: Date.now(),
			// DO 拿不到客户端的 `request.cf` 对象是不对的：转发进来的 Request
			// 仍带着 Cloudflare 填充的 `cf`，里面就有 `colo`。延迟排查必须要
			// 知道「这条连接从哪个边缘节点进来」—— 手机连 HKG、DO 在 apac，
			// 和手机连 AMS 完全是两码事。
			colo: (req as Request & { cf?: IncomingRequestCfProperties }).cf?.colo ?? '',
			authenticatedUserId,
		} satisfies PendingSocketAttachment)
		this.ctx.waitUntil(this.reconcileAlarm().catch((error) => {
			logEvent('failed to schedule rendezvous alarm', {
				error: error instanceof Error ? error.message : String(error),
			})
		}))

		return new Response(null, {
			status: 101,
			webSocket: client,
		})
	}

	/**
	 * Internal JSON endpoints for the web console. Reached only through the
	 * `HBBS` binding with the `hbbs.internal` origin, never from the internet.
	 */
	private async handleInternalRequest(req: Request): Promise<Response> {
		const url = new URL(req.url)
		if (req.method !== 'GET') {
			return new Response('Method not allowed', { status: 405 })
		}
		if (url.pathname !== '/peers') {
			return new Response('Not found', { status: 404 })
		}

		const now = Date.now()
		const isolation = accountIsolationEnabled(this.env)
		// In isolation mode the caller must name the account it is rendering.
		// Without one, returning the global table would leak every tenant's
		// devices to the console (and to any future internal caller).
		const userId = isolation ? url.searchParams.get('userId')?.trim() ?? '' : ''
		if (isolation && !userId) {
			return Response.json({
				now,
				keepAliveSeconds: HBBS_KEEP_ALIVE_SECONDS,
				peers: [],
			})
		}
		let boundPeers: Set<string> | null = null
		if (isolation) {
			try {
				boundPeers = await listAccountPeerIds(this.env, userId)
			} catch (error) {
				logEvent('internal peers binding lookup failed', {
					userId,
					error: error instanceof Error ? error.message : String(error),
				})
				return Response.json({
					now,
					keepAliveSeconds: HBBS_KEEP_ALIVE_SECONDS,
					peers: [],
				})
			}
		}
		const peers: { id: string; ip: string; registeredAt: number }[] = []
		for (const session of this.sessions.values()) {
			if (!isOpen(session.socket)) {
				continue
			}
			if (isolation) {
				if (boundPeers !== null && !boundPeers.has(session.id)) {
					continue
				}
				// Same lazy adoption as punch and OnlineRequest: a session that
				// registered before login is still online, but its tenant must
				// be resolved from the binding before it can be shown.
				if (session.accountId !== userId) {
					const lookup = await lookupDeviceBinding(this.env, session.id)
					if (lookup.status !== 'found'
						|| lookup.binding.userId !== userId
						|| lookup.binding.uuid !== session.uuid) {
						continue
					}
					this.adoptSessionTenant(session, userId)
				}
			}
			peers.push({
				id: session.id,
				ip: session.ip,
				registeredAt: session.registeredAt,
			})
		}
		peers.sort((left, right) => left.id.localeCompare(right.id))
		return Response.json({
			now,
			keepAliveSeconds: HBBS_KEEP_ALIVE_SECONDS,
			peers,
		})
	}

	async webSocketMessage(ws: WebSocket, message: RelayMessage): Promise<void> {
		if (!(message instanceof ArrayBuffer)) {
			closeSocket(ws, 1003, 'binary rendezvous messages required')
			return
		}
		if (message.byteLength > MAX_RENDEZVOUS_MESSAGE_BYTES) {
			closeSocket(ws, 1009, 'rendezvous message is too large')
			return
		}
		// Empty frames are heartbeats (or the client's echo of ours).
		if (message.byteLength === 0) {
			return
		}

		let msg: rendezvous.RendezvousMessage
		try {
			msg = rendezvous.RendezvousMessage.fromBinary(new Uint8Array(message))
		} catch (error) {
			logEvent('invalid rendezvous message', {
				error: error instanceof Error ? error.message : String(error),
			})
			closeSocket(ws, 1003, 'invalid rendezvous message')
			return
		}

		// TEMP: dump rendezvous messages so the WebRTC fields (SDP offer/answer,
		// ICE candidates) can be located in the live wire format.
		if (this.env.RELAY_DEBUG_FRAMES === '1' || this.env.RDV_DEBUG === '1') {
			const hex = Array.from(new Uint8Array(message).subarray(0, 4096))
				.map((b) => b.toString(16).padStart(2, '0'))
				.join(' ')
			logEvent('rdv msg', { type: msg.union?.oneofKind ?? 'empty', size: message.byteLength, hex })
		}

		switch (msg.union?.oneofKind) {
			case 'registerPk':
				if (await this.handleRegisterPk(msg.union.registerPk, ws)) {
					// The socket is now a session and needs heartbeats.
					await this.reconcileAlarm()
				}
				break
			case 'registerPeer':
				this.handleRegisterPeer(msg.union.registerPeer, ws)
				break
			case 'onlineRequest':
				await this.handleOnlineRequest(msg.union.onlineRequest, ws)
				break
			case 'punchHoleRequest':
				await this.handlePunchHoleRequest(msg.union.punchHoleRequest, ws)
				break
			case 'requestRelay':
				await this.handleRelayRequest(msg.union.requestRelay, ws)
				break
			case 'punchHoleSent':
				await this.handlePunchHoleSent(msg.union.punchHoleSent, ws)
				break
			case 'iceCandidate':
				await this.handleIceCandidate(msg.union.iceCandidate, ws)
				break
			case 'relayResponse':
				await this.handleRelayResponse(msg.union.relayResponse, ws)
				break
			case 'testNatRequest':
				// A Worker cannot observe the client's UDP source port, and a
				// fabricated one would make the native UDP punch advertise a
				// mapping the peer can never reach. Answering 0 closes the wait
				// immediately so the client goes to WebRTC/relay instead of
				// retrying a UDP NAT test that can never succeed here.
				this.sendRendezvous({
					testNatResponse: rendezvous.TestNatResponse.create({ port: 0 }),
				}, ws)
				break
			default:
				// Clients also send messages this worker does not implement
				// (HealthCheck, TestNatRequest, SoftwareUpdate, ...). Closing the
				// socket for those turns into a reconnect loop on the client, which
				// is what the original hbbs avoids by ignoring them as well.
				logEvent('ignored rendezvous message', {
					type: msg.union?.oneofKind ?? 'empty',
				})
		}
	}

	async webSocketClose(
		ws: WebSocket,
		_code: number,
		_reason: string,
		_wasClean: boolean,
	): Promise<void> {
		const meta = readHbbsAttachment(ws)
		this.deleteRoutesForSocket(ws)
		if (meta?.kind === 'session') {
			const current = this.sessions.get(meta.id)
			if (current?.socket === ws) {
				this.sessions.delete(meta.id)
				this.deleteRoutesForTarget(meta.id)
				this.deleteRelayAllocationsForTarget(meta.id)
				logEvent('rendezvous client closed', { id: meta.id })
			}
		}

		await this.reconcileAlarm()
	}

	async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
		logEvent('rendezvous websocket error', {
			error: error instanceof Error ? error.message : String(error),
		})
		closeSocket(ws, 1011, 'rendezvous socket error')
		await this.reconcileAlarm()
	}

	async alarm(): Promise<void> {
		const now = Date.now()
		for (const socket of this.ctx.getWebSockets()) {
			const meta = readHbbsAttachment(socket)
			if (meta?.kind === 'pending') {
				if (meta.connectedAt + PENDING_CONNECTION_TIMEOUT_MS <= now) {
					closeSocket(socket, 4004, 'registration timeout')
				}
				continue
			}
			if (meta?.kind === 'punch') {
				if (meta.connectedAt + this.punchSignalTimeoutMs <= now) {
					this.punchRoutes.delete(meta.addrHex)
					closeSocket(socket, 4008, 'punch signalling timeout')
				}
			}
		}

		for (const [uuid, allocation] of [...this.relayAllocations]) {
			if (now - allocation.createdAt >= RELAY_ALLOCATION_TTL_MS) {
				this.relayAllocations.delete(uuid)
			}
		}

		// nextHeartbeatAt is 0 after hibernation; the alarm only fires when
		// something is due, so sending a slightly early heartbeat is harmless.
		if (now >= this.nextHeartbeatAt) {
			this.sendHeartbeats()
			this.nextHeartbeatAt = now + HBBS_HEARTBEAT_INTERVAL_MS
		}
		await this.reconcileAlarm()
	}

	sendRendezvous(data: RendezvousPayload, socket: WebSocket | undefined): boolean {
		if (!socket || !isOpen(socket)) {
			return false
		}

		const keys = Object.keys(data)
		if (keys.length !== 1) {
			return false
		}
		const [type] = keys as [keyof RendezvousPayload]
		const msg = {
			union: {
				oneofKind: type,
				...data,
			},
		} as rendezvous.RendezvousMessage

		try {
			socket.send(rendezvous.RendezvousMessage.toBinary(msg))
			return true
		} catch (error) {
			logEvent('rendezvous send failed', {
				error: error instanceof Error ? error.message : String(error),
			})
			closeSocket(socket, 1011, 'rendezvous send failed')
			return false
		}
	}

	// RustDesk clients send RelayResponse, PunchHoleRequest and OnlineRequest on
	// short-lived connections of their own, never on the registered long-lived
	// one, so none of these handlers may require a registered socket.
	async handleRelayResponse(res: rendezvous.RelayResponse, socket: WebSocket): Promise<void> {
		const isolation = accountIsolationEnabled(this.env)
		// A RelayResponse carrying a `socket_addr` is the target answering a
		// `PunchHole` we forwarded for a WebRTC request: the target had to take its
		// relay branch (`use_ws()` makes `relay` true no matter what we send), and
		// `create_relay()` piggybacks `webrtc_sdp_answer` on the response.
		const route = this.routeFor(res.socketAddr)
		if (route && !isValidSocketAddrV6(res.socketAddrV6)) {
			logEvent('relay response rejected', {
				reason: 'malformed v6 address',
				addrV6Bytes: res.socketAddrV6.length,
			})
			return
		}
		if (route) {
			const answererId = res.union?.oneofKind === 'id' ? res.union.id.trim() : ''
			if (isolation && !this.validateTargetResponse(route, socket, answererId)) {
				logEvent('relay response rejected', {
					reason: 'route or target mismatch',
					peerId: answererId,
					targetId: route.targetId,
				})
				return
			}
			// A native responder leaves `id` empty. In isolation the route already
			// names the target, so sign the real peer instead of returning an
			// unsigned response. Legacy mode keeps the historical empty pk.
			const signerId = answererId || (isolation ? route.targetId : '')
			const pk = signerId
				? await this.signedPeerPk(signerId, route.accountId)
				: new Uint8Array(0)
			if (isolation && pk.length === 0) {
				logEvent('relay response rejected', {
					reason: 'account signature unavailable',
					peerId: signerId,
				})
				return
			}

			// Deliver the answer as a `PunchHoleResponse` rather than a
			// `RelayResponse`. Both are accepted by the controller, but only the
			// punch reply leaves the punch loop immediately and hands the socket
			// to WebRTC; a `RelayResponse` enters `race_transports_prefer_webrtc`,
			// and there `WebRTCStream::is_relayed()` decides the winner. That check
			// reads the selected ICE candidate pair, which is not published the
			// instant the data channel opens, so a perfectly direct pair gets
			// classified as relayed and the RustDesk relay wins the race — exactly
			// the traffic we are trying to keep off the Worker.
			//
			// Nothing is lost by skipping the race: `Client::connect()` calls
			// `request_relay()` on its own when the WebRTC connect fails, which
			// comes back as a plain offer-less `PunchHoleRequest` and takes the
			// classic relay path below.
			if (res.webrtcSdpAnswer) {
				const delivered = this.sendRendezvous({
					punchHoleResponse: rendezvous.PunchHoleResponse.create({
						// Never empty, and must decode to a non-zero port.
						socketAddr: encodeMangledAddr(placeholderPunchIp(), randomPunchPort()),
						pk,
						relayServer: res.relayServer,
						webrtcSdpAnswer: res.webrtcSdpAnswer,
						socketAddrV6: res.socketAddrV6,
					}),
				}, route.socket)

				logEvent(delivered ? 'webrtc answer relayed' : 'webrtc answer delivery failed', {
					delivered,
					answerBytes: res.webrtcSdpAnswer.length,
					addrV6Bytes: res.socketAddrV6.length,
					traceId: relayTraceId(res.uuid),
					attemptId: route.attemptId ?? '',
					stageMs: Date.now() - route.createdAt,
				})
				return
			}

			if (isolation) {
				await this.rebrokerRelayWithoutAnswer(route, res, pk)
				return
			}

			// No answer in legacy mode: the target declined WebRTC. Fall through
			// to the relay with the uuid it generated.
			this.sendRendezvous({
				relayResponse: rendezvous.RelayResponse.create({
					uuid: res.uuid,
					relayServer: res.relayServer,
					version: res.version,
					union: { oneofKind: 'pk', pk },
				}),
			}, route.socket)

			logEvent('relay answer relayed without webrtc', {
				peerId: signerId,
				uuid: res.uuid,
				accountId: route.accountId,
			})
			return
		}

		if (isolation && res.uuid) {
			// Plain relay acknowledgement from the target. Native responders
			// leave both id and uuid empty, so an ack without a uuid is legal and
			// has nothing to validate; when the uuid is present it is the only
			// handle we have, and it must belong to an allocation for this tenant.
			if (!isValidRelayUuid(res.uuid)) {
				logEvent('relay response rejected', {
					reason: 'malformed relay uuid',
					uuid: res.uuid.slice(0, 64),
				})
				return
			}
			const allocation = this.relayAllocations.get(res.uuid)
			if (!allocation) {
				logEvent('relay response rejected', {
					reason: 'unknown relay uuid',
					uuid: res.uuid,
				})
				return
			}
			if (!this.validateRelayAllocation(allocation, socket, res)) {
				logEvent('relay response rejected', {
					reason: 'relay allocation mismatch',
					uuid: res.uuid,
					targetId: allocation.targetId,
				})
				return
			}
		}

		// Plain relay handshake: the target acknowledged our RequestRelay. Its
		// `socket_addr` is the random blob we put in that request, which is not a
		// punch route, so there is nothing to forward.
		logEvent('relay response received', { version: res.version })
	}

	/**
	 * Account-isolated WebRTC answers can arrive with no SDP answer because the
	 * answerer's encrypted relay handshake failed. In that case the target has
	 * already invented a uuid and dialled hbbr before the Worker could issue a
	 * ticket, so its uuid can never pass relay admission. Re-broker the fallback
	 * with a server-issued uuid and a real ticket instead of forwarding the
	 * unusable one.
	 */
	private async rebrokerRelayWithoutAnswer(
		route: PunchRoute,
		res: rendezvous.RelayResponse,
		pk: Uint8Array,
	): Promise<void> {
		const forward = (uuid: string, broker: 'passthrough' | 'server-issued') => {
			this.sendRendezvous({
				relayResponse: rendezvous.RelayResponse.create({
					uuid,
					relayServer: res.relayServer,
					version: res.version,
					union: { oneofKind: 'pk', pk },
				}),
			}, route.socket)
			logEvent('relay answer relayed without webrtc', {
				peerId: route.targetId,
				uuid,
				accountId: route.accountId,
				broker,
				attemptId: route.attemptId ?? '',
				stageMs: Date.now() - route.createdAt,
			})
		}

		// This is the target's acknowledgement of our RequestRelay, not a new
		// WebRTC fallback. Forward it exactly once and stop; otherwise the same
		// route would be re-brokered forever.
		if (route.relayBrokerUuid) {
			forward(res.uuid || route.relayBrokerUuid, 'passthrough')
			return
		}

		const binding = await lookupDeviceBinding(this.env, route.targetId)
		if (binding.status !== 'found'
			|| binding.binding.userId !== route.accountId
			|| (route.targetUuid && binding.binding.uuid !== route.targetUuid)) {
			logEvent('relay answer rejected', {
				reason: 'relay ticket target mismatch',
				peerId: route.targetId,
			})
			this.sendPunchFailure(
				route.socket,
				'relay ticket target mismatch',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
			return
		}
		const target = this.sessions.get(route.targetId)
		if (!target || target.accountId !== route.accountId || !isOpen(target.socket)) {
			logEvent('relay answer rejected', { reason: 'target offline', peerId: route.targetId })
			this.sendPunchFailure(
				route.socket,
				'target connection closed',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
			return
		}
		const relayServer = res.relayServer.trim()
			|| resolveRelayHost(
				this.env.RELAY_SERVER_HOST,
				this.env.HBBS_RELAY_URL,
				this.origin,
			)
		if (!relayServer) {
			logEvent('relay answer rejected', { reason: 'relay unavailable' })
			this.sendPunchFailure(
				route.socket,
				'relay unavailable',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
			return
		}

		const brokerUuid = crypto.randomUUID()
		if (!isValidRelayUuid(brokerUuid)) {
			logEvent('relay answer rejected', { reason: 'invalid brokered relay uuid' })
			this.sendPunchFailure(
				route.socket,
				'relay allocation failed',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
			return
		}

		const hbbrObjId = this.env.HBBR.idFromName(RELAY_DO_NAME)
		const hbbrStub = this.env.HBBR.get(hbbrObjId, {
			locationHint: readLocationHint(this.env.DO_LOCATION_HINT),
		})
		this.ctx.waitUntil(hbbrStub.warmup().catch((error) => {
			logEvent('relay warmup failed', {
				error: error instanceof Error ? error.message : String(error),
			})
		}))
		const registered = await this.registerRelayAllocation(
			hbbrStub,
			route.accountId,
			brokerUuid,
			route.targetId,
			binding.binding.uuid,
		)
		if (!registered) {
			logEvent('relay answer rejected', { reason: 'relay allocation failed' })
			this.sendPunchFailure(
				route.socket,
				'relay allocation failed',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
			return
		}

		route.relayBrokerUuid = brokerUuid
		const meta = readHbbsAttachment(route.socket)
		if (meta?.kind === 'punch') {
			route.socket.serializeAttachment({ ...meta, relayBrokerUuid: brokerUuid } satisfies PunchSocketAttachment)
		}
		const delivered = this.sendRendezvous({
			requestRelay: rendezvous.RequestRelay.create({
				socketAddr: res.socketAddr,
				id: route.targetId,
				uuid: brokerUuid,
				relayServer,
				secure: true,
				licenceKey: await ensureAccountKey(this.env, route.accountId),
			}),
		}, target.socket)
		if (!delivered) {
			logEvent('relay answer rejected', {
				reason: 'target connection closed',
				peerId: route.targetId,
			})
			this.sendPunchFailure(
				route.socket,
				'target connection closed',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
			return
		}
		this.rememberRelayAllocation(brokerUuid, {
			accountId: route.accountId,
			targetId: route.targetId,
			targetUuid: binding.binding.uuid,
			createdAt: Date.now(),
		})
		forward(brokerUuid, 'server-issued')
	}

	handleRegisterPeer(req: rendezvous.RegisterPeer, socket: WebSocket): void {
		const session = this.getSessionForSocket(socket, req.id.trim())
		this.sendRendezvous({
			registerPeerResponse: rendezvous.RegisterPeerResponse.create({
				requestPk: !session?.pk,
			}),
		}, socket)
	}

	async handlePunchHoleRequest(req: rendezvous.PunchHoleRequest, socket: WebSocket): Promise<void> {
		const attemptId = crypto.randomUUID()
		const attemptStartedAt = Date.now()
		const isolation = accountIsolationEnabled(this.env)
		if (isolation) {
			// A new punch request supersedes any route this socket held under a
			// previous request (possibly for another account). Do it before the
			// async account lookup so there is no window where the old route can
			// still receive answers.
			this.deleteRoutesForSocket(socket)
		}
		let requester = this.getSessionForSocket(socket)
		let accountId = ''

		if (isolation) {
			// The licence key only selects the tenant. The controller must prove
			// it is a logged-in member of that tenant: a console cookie captured
			// at upgrade, or the native access token in PunchHoleRequest.token.
			accountId = await lookupAccountId(this.env, req.licenceKey)
			if (!accountId) {
				logEvent('rendezvous authentication failed', { reason: 'account key not found' })
				this.sendPunchFailure(
					socket,
					'license mismatch',
					rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH,
				)
				return
			}
			const cookieUserId = this.socketAuthenticatedUserId(socket)
			const tokenUserId = req.token
				? await resolveAuthenticatedUserId(this.env, req.token)
				: ''
			if (cookieUserId !== accountId && tokenUserId !== accountId) {
				logEvent('rendezvous authentication failed', {
					reason: 'controller has no valid account session',
				})
				this.sendPunchFailure(
					socket,
					'controller authentication required',
					rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH,
				)
				return
			}
			requester = this.getSessionForSocket(socket)
			if (requester) {
				if (requester.accountId) {
					if (requester.accountId !== accountId) {
						logEvent('rendezvous authentication failed', {
							reason: 'registered requester belongs to another account',
							peerId: requester.id,
						})
						this.sendPunchFailure(
							socket,
							'license mismatch',
							rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH,
						)
						return
					}
				} else {
					// The device registered before login. The DB binding is the
					// authority; adopt it lazily and require the uuid to match.
					const lookup = await lookupDeviceBinding(this.env, requester.id)
					if (lookup.status === 'error') {
						this.sendPunchFailure(
							socket,
							'account lookup failed',
							rendezvous.PunchHoleResponse_Failure.OFFLINE,
						)
						return
					}
					if (lookup.status !== 'found'
						|| !lookup.binding.userId
						|| lookup.binding.userId !== accountId
						|| lookup.binding.uuid !== requester.uuid) {
						logEvent('rendezvous authentication failed', {
							reason: 'requester is not bound to the account',
							peerId: requester.id,
						})
						this.sendPunchFailure(
							socket,
							'requester is not bound',
							rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH,
						)
						return
					}
					this.adoptSessionTenant(requester, accountId)
				}
			}
		} else {
			const relayKey = resolveRelayKey(this.env.RELAY_KEY)
			if (!relayKey || !(await timingSafeSecretEqual(req.licenceKey, relayKey))) {
				logEvent('rendezvous authentication failed')
				this.sendPunchFailure(
					socket,
					'license mismatch',
					rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH,
				)
				return
			}
		}

		const targetId = req.id.trim()
		if (!isValidPeerId(targetId) || targetId === requester?.id) {
			this.sendPunchFailure(socket, 'invalid target', rendezvous.PunchHoleResponse_Failure.ID_NOT_EXIST)
			return
		}
		// Native clients fill these int32 fields from real sockets. A garbage
		// value would either be echoed to the controller or forwarded to the
		// target; neither side can do anything sane with it.
		if (!isValidPunchPort(req.udpPort) || !isValidPunchPort(req.upnpPort)
			|| !isValidSocketAddrV6(req.socketAddrV6)) {
			logEvent('punch rejected', {
				reason: 'malformed punch parameters',
				udpPort: req.udpPort,
				upnpPort: req.upnpPort,
				addrV6Bytes: req.socketAddrV6.length,
			})
			this.sendPunchFailure(socket, 'invalid punch parameters', rendezvous.PunchHoleResponse_Failure.OFFLINE)
			return
		}

		let targetUuid = ''
		if (isolation) {
			// The target must be a device bound to the same account. This check
			// runs before the in-memory session lookup so an online session that
			// was restored with a stale tenant cannot be punched across accounts.
			const lookup = await lookupDeviceBinding(this.env, targetId)
			if (lookup.status === 'error') {
				logEvent('punch rejected', { reason: 'target binding lookup failed', targetId })
				this.sendPunchFailure(
					socket,
					'target lookup failed',
					rendezvous.PunchHoleResponse_Failure.OFFLINE,
				)
				return
			}
			if (lookup.status !== 'found'
				|| !lookup.binding.userId
				|| lookup.binding.userId !== accountId
				|| !lookup.binding.uuid) {
				logEvent('punch rejected', {
					reason: 'target is not bound to the account',
					targetId,
				})
				this.sendPunchFailure(
					socket,
					'target not in account',
					rendezvous.PunchHoleResponse_Failure.ID_NOT_EXIST,
				)
				return
			}
			targetUuid = lookup.binding.uuid
		}

		const onlineSession = this.sessions.get(targetId)
		if (!onlineSession || !isOpen(onlineSession.socket)) {
			this.sendPunchFailure(socket, 'target not online', rendezvous.PunchHoleResponse_Failure.OFFLINE)
			return
		}
		if (isolation) {
			if (onlineSession.accountId && onlineSession.accountId !== accountId) {
				logEvent('punch rejected', {
					reason: 'online target belongs to another account',
					targetId,
				})
				this.sendPunchFailure(socket, 'target not online', rendezvous.PunchHoleResponse_Failure.OFFLINE)
				return
			}
			if (onlineSession.uuid !== targetUuid) {
				logEvent('punch rejected', {
					reason: 'online target uuid differs from binding',
					targetId,
				})
				this.sendPunchFailure(socket, 'target not online', rendezvous.PunchHoleResponse_Failure.OFFLINE)
				return
			}
			this.adoptSessionTenant(onlineSession, accountId)
		}

		if (isolation) {
			// The binding lookups above are async; re-check that the socket did
			// not re-register as a different account while they were in flight.
			requester = this.getSessionForSocket(socket)
			if (requester && requester.accountId !== accountId) {
				this.sendPunchFailure(
					socket,
					'license mismatch',
					rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH,
				)
				return
			}
		}

		const relayHost = resolveRelayHost(
			this.env.RELAY_SERVER_HOST,
			this.env.HBBS_RELAY_URL,
			this.origin,
		)
		if (!relayHost) {
			this.sendPunchFailure(socket, 'relay unavailable', rendezvous.PunchHoleResponse_Failure.OFFLINE)
			return
		}

		// A request carrying an SDP offer asks for a direct WebRTC pair. The
		// Worker cannot punch UDP itself (no UDP API, and Cloudflare terminates
		// the client connection so the real source port is never visible), but it
		// does not have to: ICE finds the path, and all the Worker has to do is
		// carry the offer, the answer and the trickled candidates between the two
		// peers. Media then flows peer-to-peer and never touches the relay.
		if (req.webrtcSdpOffer) {
			await this.handleWebrtcPunch(
				req,
				socket,
				targetId,
				targetUuid,
				accountId,
				onlineSession,
				relayHost,
				attemptId,
				attemptStartedAt,
			)
			return
		}

		// IPv6 punch: the only direct transport a signalling-only Worker can
		// broker. Unlike the v4 punch, the address does not have to be observed
		// by the server — the controller mangles the public IPv6 address it bound
		// itself (`get_ipv6_socket()`), and the target answers with its own. Both
		// are self-reported, so forwarding them is enough; the Worker never
		// touches the data path. The v4 punch cannot work here because its
		// address is exactly what Cloudflare hides: the Worker sees the edge, not
		// the client, and cannot see the client's source port at all.
		if (req.socketAddrV6.length > 0) {
			await this.handleIpv6Punch(
				req,
				socket,
				targetId,
				targetUuid,
				accountId,
				onlineSession,
				relayHost,
				attemptId,
				attemptStartedAt,
			)
			return
		}

		const socketAddr = crypto.getRandomValues(new Uint8Array(16))
		const locationHint = readLocationHint(this.env.DO_LOCATION_HINT)
		// All relay traffic lands on one Durable Object; the uuid only keys the
		// pairing inside it. Warm it up so the first client dial is not cold.
		const hbbrObjId = this.env.HBBR.idFromName(RELAY_DO_NAME)
		const hbbrStub = this.env.HBBR.get(hbbrObjId, {
			locationHint,
		})
		this.ctx.waitUntil(hbbrStub.warmup().catch((error) => {
			logEvent('relay warmup failed', {
				error: error instanceof Error ? error.message : String(error),
			})
		}))

		const uuid = crypto.randomUUID()
		// Bare hostname: clients compare this against their own `relay-server`
		// option in check_relay_request(), and a scheme or path never matches.
		const relayServer = relayHost
		// Sign before returning anything to the controller. In isolation an
		// unsigned relay response is a hard failure, not a compatibility mode.
		const pk = await this.signedPeerPk(targetId, accountId)
		if (isolation && pk.length === 0) {
			this.sendPunchFailure(
				socket,
				'account signature unavailable',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
			return
		}
		if (isolation) {
			const registered = await this.registerRelayAllocation(
				hbbrStub,
				accountId,
				uuid,
				targetId,
				targetUuid,
			)
			if (!registered) {
				this.sendPunchFailure(
					socket,
					'relay allocation failed',
					rendezvous.PunchHoleResponse_Failure.OFFLINE,
				)
				return
			}
		}
		// `requesterColo` / `targetColo` 是判断「绕路」的关键：两端都落在
		// HKG 却要跨到别的区域中继，延迟就白送了。
		logEvent('relay allocated', {
			traceId: relayTraceId(uuid),
			attemptId,
			stageMs: Date.now() - attemptStartedAt,
			locationHint,
			requesterColo: requester?.colo ?? '',
			targetColo: onlineSession.colo,
			// Makes the native request visible in logs even when Workers can
			// only answer it with a relay: 0 means the client had no observed
			// UDP mapping, >0 means it tried UDP punch and we must fall back.
			requestedUdpPort: req.udpPort,
			upnpPort: req.upnpPort,
			forceRelay: req.forceRelay,
			natType: req.natType,
		})
		const targetRequestSent = this.sendRendezvous({
			requestRelay: rendezvous.RequestRelay.create({
				socketAddr,
				id: targetId,
				uuid,
				relayServer,
				// 被控端拿到这条请求后会主动连 relay，并用这个 key 做准入鉴权。
				// 漏填会让 acceptor 连不上，initiator 一直等到 4008 超时(deadline elapsed)。
				licenceKey: req.licenceKey,
				connType: req.connType,
				secure: true,
			}),
		}, onlineSession.socket)

		if (!targetRequestSent) {
			this.sendPunchFailure(socket, 'target connection closed', rendezvous.PunchHoleResponse_Failure.OFFLINE)
			return
		}

		if (isolation) {
			this.rememberRelayAllocation(uuid, {
				accountId,
				targetId,
				targetUuid,
				createdAt: Date.now(),
			})
		}

		this.sendRendezvous({
			relayResponse: rendezvous.RelayResponse.create({
				socketAddr,
				uuid,
				relayServer,
				version: '1.4.3',
				union: {
					oneofKind: 'pk',
					pk,
				},
			}),
		}, socket)
		logEvent('relay response sent', {
			traceId: relayTraceId(uuid),
			attemptId,
			stageMs: Date.now() - attemptStartedAt,
			targetRequestSent,
		})
	}

	/**
	 * Native `Client::request_relay()` fallback.
	 *
	 * When WebRTC or every direct transport fails, the controller opens a fresh
	 * TCP/WS connection, sends `RequestRelay{id, uuid, token}` and waits for a
	 * `RelayResponse` before it dials the relay. The previous Worker ignored this
	 * message, so a failed WebRTC attempt left the native client with no fallback
	 * at all. Broker it with the same tenant checks and one-time ticket used by
	 * the classic `PunchHoleRequest` relay path.
	 */
	private async handleRelayRequest(
		req: rendezvous.RequestRelay,
		socket: WebSocket,
	): Promise<void> {
		const refuse = (reason: string) => {
			logEvent('native relay request rejected', { reason, targetId: req.id.trim() })
			this.sendRendezvous({
				relayResponse: rendezvous.RelayResponse.create({
					uuid: req.uuid.trim(),
					refuseReason: reason,
				}),
			}, socket)
		}

		const targetId = req.id.trim()
		const uuid = req.uuid.trim()
		if (!isValidPeerId(targetId) || !isValidRelayUuid(uuid)) {
			refuse('invalid relay request')
			return
		}

		const isolation = accountIsolationEnabled(this.env)
		let accountId = ''
		let accountKey = req.licenceKey.trim()
		let targetUuid = ''
		if (isolation) {
			// Native controllers leave `licence_key` empty here and prove their
			// identity with the access token instead. A console cookie on the
			// upgrade is accepted as before.
			accountId = await resolveAuthenticatedUserId(this.env, req.token)
				|| this.socketAuthenticatedUserId(socket)
			if (!accountId) {
				refuse('authentication required')
				return
			}
			const keyOwner = accountKey ? await findAccountByPublicKey(this.env, accountKey) : ''
			if (keyOwner && keyOwner !== accountId) {
				refuse('license mismatch')
				return
			}
			const lookup = await lookupDeviceBinding(this.env, targetId)
			if (lookup.status !== 'found'
				|| lookup.binding.userId !== accountId
				|| !lookup.binding.uuid) {
				refuse('target not in account')
				return
			}
			targetUuid = lookup.binding.uuid
			accountKey = await ensureAccountKey(this.env, accountId)
		}

		const target = this.sessions.get(targetId)
		if (!target || !isOpen(target.socket)) {
			refuse('target not online')
			return
		}
		const attemptStartedAt = Date.now()
		const traceId = relayTraceId(uuid)
		if (isolation) {
			if (target.accountId && target.accountId !== accountId) {
				refuse('target not online')
				return
			}
			if (target.uuid !== targetUuid) {
				refuse('target not online')
				return
			}
			this.adoptSessionTenant(target, accountId)
		}

		const relayHost = resolveRelayHost(
			this.env.RELAY_SERVER_HOST,
			this.env.HBBS_RELAY_URL,
			this.origin,
		)
		if (!relayHost) {
			refuse('relay unavailable')
			return
		}
		const pk = await this.signedPeerPk(targetId, accountId)
		if (isolation && pk.length === 0) {
			refuse('account signature unavailable')
			return
		}

		// The uuid in the controller's request is the one it will use when it
		// dials hbbr. Register it before the target can answer so the acceptor
		// ticket is already in place when its WebSocket arrives.
		if (isolation) {
			const hbbrObjId = this.env.HBBR.idFromName(RELAY_DO_NAME)
			const hbbrStub = this.env.HBBR.get(hbbrObjId, {
				locationHint: readLocationHint(this.env.DO_LOCATION_HINT),
			})
			this.ctx.waitUntil(hbbrStub.warmup().catch((error) => {
				logEvent('relay warmup failed', {
					error: error instanceof Error ? error.message : String(error),
				})
			}))
			const registered = await this.registerRelayAllocation(
				hbbrStub,
				accountId,
				uuid,
				targetId,
				targetUuid,
			)
			if (!registered) {
				refuse('relay allocation failed')
				return
			}
		}

		const routeAddr = accountId
			? randomRouteAddr()
			: encodeMangledAddr(placeholderPunchIp(), randomPunchPort())
		const delivered = this.sendRendezvous({
			requestRelay: rendezvous.RequestRelay.create({
				socketAddr: routeAddr,
				id: targetId,
				uuid,
				relayServer: relayHost,
				licenceKey: accountKey,
				connType: req.connType,
				// Native hbbs's `relay_request_for_peer` copies the controller's
				// request verbatim (`..request`), `secure` included. The flag is
				// `!signed_id_pk.is_empty()` on the controller: forcing true when
				// the controller has no signed id makes the target wait for a
				// PublicKey that never arrives, then close the pairing.
				secure: req.secure,
			}),
		}, target.socket)
		if (!delivered) {
			refuse('target connection closed')
			return
		}

		this.sendRendezvous({
			relayResponse: rendezvous.RelayResponse.create({
				socketAddr: routeAddr,
				uuid,
				relayServer: relayHost,
				version: '1.4.3',
				union: { oneofKind: 'pk', pk },
			}),
		}, socket)
		logEvent('native relay request brokered', {
			traceId,
			stageMs: Date.now() - attemptStartedAt,
			requesterColo: this.getSessionForSocket(socket)?.colo ?? '',
			targetColo: target.colo,
		})
	}

	/**
	 * Relay an SDP offer to the target and keep the controller's punch socket
	 * alive for the answer.
	 *
	 * Native hbbs does not answer a `PunchHoleRequest` immediately: it forwards
	 * `PunchHole` and waits for the target to react, which happens either through
	 * `RelayResponse` (the target decided to relay — what a WebSocket deployment
	 * always does) or through `PunchHoleSent`. Both carry `webrtc_sdp_answer` and
	 * both echo the mangled address we put in `PunchHole.socket_addr`, so the
	 * reply can be routed back with nothing but that value.
	 */
	private async handleWebrtcPunch(
		req: rendezvous.PunchHoleRequest,
		socket: WebSocket,
		targetId: string,
		targetUuid: string,
		accountId: string,
		target: HbbsSession,
		relayHost: string,
		attemptId: string,
		attemptStartedAt: number,
	): Promise<void> {
		if (this.punchRoutes.size >= MAX_PUNCH_ROUTES) {
			this.sendPunchFailure(
				socket,
				'too many punches in flight',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
			return
		}

		const routeAddr = accountId
			? randomRouteAddr()
			: encodeMangledAddr(placeholderPunchIp(), randomPunchPort())
		const addrHex = bytesToHex(routeAddr)
		const now = Date.now()
		const authenticatedUserId = this.socketAuthenticatedUserId(socket)
		this.punchRoutes.set(addrHex, {
			socket,
			targetId,
			targetUuid,
			accountId,
			createdAt: now,
			attemptId,
		})
		socket.serializeAttachment({
			kind: 'punch',
			connectedAt: now,
			addrHex,
			targetId,
			targetUuid,
			accountId,
			authenticatedUserId,
			attemptId,
		} satisfies PunchSocketAttachment)

		// The socket was 'pending' when it upgraded; reschedule from the
		// registration deadline to the punch deadline so a timeout below
		// PENDING_CONNECTION_TIMEOUT_MS takes effect immediately.
		await this.reconcileAlarm()

		// `force_relay` stays false on purpose. The target computes
		// `webrtc_relay_only = ph.force_relay && !offer_declares_all_ice(...)`, so
		// leaving it clear keeps the answerer gathering full ICE — the only P2P
		// path a WebSocket deployment has. It relays anyway, because its own
		// `use_ws()` makes `relay` true regardless of this flag.
		const delivered = this.sendRendezvous({
			punchHole: rendezvous.PunchHole.create({
				socketAddr: routeAddr,
				relayServer: relayHost,
				natType: req.natType,
				forceRelay: false,
				webrtcSdpOffer: req.webrtcSdpOffer,
			}),
		}, target.socket)

		logEvent('webrtc punch forwarded', {
			attemptId,
			elapsedMs: Date.now() - attemptStartedAt,
			offerBytes: req.webrtcSdpOffer.length,
			delivered,
			requesterColo: this.getSessionForSocket(socket)?.colo ?? '',
			targetColo: target.colo,
		})

		if (!delivered) {
			this.punchRoutes.delete(addrHex)
			this.sendPunchFailure(
				socket,
				'target connection closed',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
		}
	}

	/**
	 * IPv6 punch — the one direct transport a signalling-only Worker can broker.
	 *
	 * Why this works where the v4 punch does not: `PunchHole.socket_addr` for v4
	 * is the address the *server observed*, and Cloudflare terminates the client
	 * connection, so the only address the Worker could put there is its own edge.
	 * `socket_addr_v6` is different — each side mangles the public IPv6 address it
	 * bound locally (`get_ipv6_socket()`), so both values are self-reported and
	 * forwarding them verbatim is the whole job. The Worker never sees or touches
	 * the data path afterwards.
	 *
	 * `socket_addr` is still set, and still a placeholder: the target echoes it in
	 * `PunchHoleSent` and that echo is the only correlation key we have.
	 */
	private async handleIpv6Punch(
		req: rendezvous.PunchHoleRequest,
		socket: WebSocket,
		targetId: string,
		targetUuid: string,
		accountId: string,
		target: HbbsSession,
		relayHost: string,
		attemptId: string,
		attemptStartedAt: number,
	): Promise<void> {
		if (this.punchRoutes.size >= MAX_PUNCH_ROUTES) {
			this.sendPunchFailure(
				socket,
				'too many punches in flight',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
			return
		}

		const routeAddr = accountId
			? randomRouteAddr()
			: encodeMangledAddr(placeholderPunchIp(), randomPunchPort())
		const addrHex = bytesToHex(routeAddr)
		const now = Date.now()
		const authenticatedUserId = this.socketAuthenticatedUserId(socket)
		this.punchRoutes.set(addrHex, {
			socket,
			targetId,
			targetUuid,
			accountId,
			createdAt: now,
			attemptId,
		})
		socket.serializeAttachment({
			kind: 'punch',
			connectedAt: now,
			addrHex,
			targetId,
			targetUuid,
			accountId,
			authenticatedUserId,
			attemptId,
		} satisfies PunchSocketAttachment)

		// The socket was 'pending' when it upgraded; reschedule from the
		// registration deadline to the punch deadline so a timeout below
		// PENDING_CONNECTION_TIMEOUT_MS takes effect immediately.
		await this.reconcileAlarm()

		// `force_relay` is passed through rather than cleared: the target ANDs it
		// into `relay`, and a controller that asked for a relay must get one. It
		// is normally false here — a controller that wanted a relay would not have
		// bothered binding a v6 socket.
		const delivered = this.sendRendezvous({
			punchHole: rendezvous.PunchHole.create({
				socketAddr: routeAddr,
				relayServer: relayHost,
				natType: req.natType,
				forceRelay: req.forceRelay,
				socketAddrV6: req.socketAddrV6,
			}),
		}, target.socket)

		logEvent('ipv6 punch forwarded', {
			attemptId,
			elapsedMs: Date.now() - attemptStartedAt,
			addrV6Bytes: req.socketAddrV6.length,
			delivered,
			requesterColo: this.getSessionForSocket(socket)?.colo ?? '',
			targetColo: target.colo,
		})

		if (!delivered) {
			this.punchRoutes.delete(addrHex)
			this.sendPunchFailure(
				socket,
				'target connection closed',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
		}
	}

	/**
	 * Target took the direct-punch branch instead of relaying: answer the
	 * controller with a `PunchHoleResponse` that carries the SDP answer.
	 */
	private async handlePunchHoleSent(
		phs: rendezvous.PunchHoleSent,
		socket: WebSocket,
	): Promise<void> {
		const route = this.routeFor(phs.socketAddr)
		if (!route) {
			logEvent('punch hole sent without a route', { addrBytes: phs.socketAddr.length })
			return
		}
		if (!isValidSocketAddrV6(phs.socketAddrV6)
			|| phs.webrtcSdpAnswer.length > MAX_RENDEZVOUS_MESSAGE_BYTES) {
			logEvent('punch hole sent rejected', {
				reason: 'malformed answer parameters',
				addrV6Bytes: phs.socketAddrV6.length,
				answerBytes: phs.webrtcSdpAnswer.length,
			})
			return
		}

		const isolation = accountIsolationEnabled(this.env)
		const answererId = phs.id.trim()
		if (isolation && !this.validateTargetResponse(route, socket, answererId, true)) {
			logEvent('punch hole sent rejected', {
				reason: 'route or target mismatch',
				peerId: answererId,
				targetId: route.targetId,
			})
			return
		}

		const pk = await this.signedPeerPk(
			isolation ? route.targetId : answererId,
			route.accountId,
		)
		if (isolation && pk.length === 0) {
			logEvent('punch hole sent rejected', {
				reason: 'account signature unavailable',
				peerId: answererId,
			})
			return
		}

		const delivered = this.sendRendezvous({
			punchHoleResponse: rendezvous.PunchHoleResponse.create({
				// Never empty: the controller treats an empty `socket_addr` as a
				// failure and `AddrMangle::decode` must yield a non-zero port.
				socketAddr: encodeMangledAddr(placeholderPunchIp(), randomPunchPort()),
				pk,
				relayServer: phs.relayServer,
				// `nat_type` shares a oneof with `is_local`; the controller only
				// logs it, but leaving the oneof unset reads as UNKNOWN_NAT anyway.
				union: { oneofKind: 'natType', natType: phs.natType },
				webrtcSdpAnswer: phs.webrtcSdpAnswer,
				// The whole point of the v6 punch: the target's own public IPv6
				// address, which the controller connects to directly.
				socketAddrV6: phs.socketAddrV6,
			}),
		}, route.socket)

		logEvent(delivered ? 'punch answered' : 'punch answer delivery failed', {
			attemptId: route.attemptId ?? '',
			delivered,
			answerBytes: phs.webrtcSdpAnswer.length,
			addrV6Bytes: phs.socketAddrV6.length,
			elapsedMs: Date.now() - route.createdAt,
		})
	}

	/**
	 * Trickle ICE between the two peers.
	 *
	 * The controller names its peer in `id`; the answerer only has the mangled
	 * address it was handed and echoes it in `socket_addr`. `session_key` is left
	 * untouched — it is the offerer's DTLS fingerprint and both sides derive the
	 * same value, so the receiving peer matches candidates by it.
	 */
	private async handleIceCandidate(
		ice: rendezvous.IceCandidate,
		socket: WebSocket,
	): Promise<void> {
		if (!ice.candidate) {
			return
		}
		// Native answerers keep candidates small; the lab uses the same cap.
		if (ice.candidate.length > 8192) {
			logEvent('ice candidate rejected', {
				reason: 'candidate too large',
				bytes: ice.candidate.length,
			})
			return
		}

		const isolation = accountIsolationEnabled(this.env)
		const peerId = ice.id.trim()
		const direction = ice.socketAddr.length > 0 ? 'target-to-controller' : 'controller-to-target'
		const candidateMeta = summarizeIceCandidate(ice.candidate)
		let target: WebSocket | undefined
		let attemptId = ''
		if (ice.socketAddr.length > 0) {
			const route = this.routeFor(ice.socketAddr)
			attemptId = route?.attemptId ?? ''
			if (route && isolation && !this.validateTargetResponse(route, socket, peerId)) {
				logEvent('ice candidate rejected', {
					attemptId: route.attemptId ?? '',
					reason: 'route or target mismatch',
				})
				return
			}
			target = route?.socket
		} else if (peerId) {
			const route = this.findRouteForSocket(socket, peerId)
			attemptId = route?.attemptId ?? ''
			if (isolation) {
				// Controller → target candidates must come back on the exact
				// socket that created the punch, and the target must still be a
				// session of the same account.
				const targetSession = this.sessions.get(peerId)
				const sender = this.getSessionForSocket(socket)
				if (!route
					|| route.socket !== socket
					|| !route.accountId
					|| (sender && sender.accountId !== route.accountId)
					|| !targetSession
					|| !isOpen(targetSession.socket)
					|| targetSession.accountId !== route.accountId
					|| (route.targetUuid && targetSession.uuid
						&& targetSession.uuid !== route.targetUuid)) {
					logEvent('ice candidate rejected', {
						attemptId,
						reason: 'requester socket or target mismatch',
					})
					return
				}
				target = targetSession.socket
			} else {
				target = this.sessions.get(peerId)?.socket
			}
		}

		if (!target || !isOpen(target)) {
			logEvent('ice candidate dropped', {
				attemptId,
				direction,
				routedByAddr: ice.socketAddr.length > 0,
				...candidateMeta,
			})
			return
		}

		const startedAt = Date.now()
		const delivered = this.sendRendezvous({ iceCandidate: ice }, target)
		logEvent(delivered ? 'ice candidate forwarded' : 'ice candidate delivery failed', {
			attemptId,
			direction,
			delivered,
			elapsedMs: Date.now() - startedAt,
			...candidateMeta,
		})
	}

	private routeFor(addr: Uint8Array): PunchRoute | undefined {
		// Punch route tokens are `AddrMangle`-shaped: at most 16 bytes. Bounding
		// the lookup keeps a huge attacker-supplied blob from being hex-encoded
		// on every relay/ICE frame.
		if (addr.length === 0 || addr.length > 16) {
			return undefined
		}
		const addrHex = bytesToHex(addr)
		const route = this.punchRoutes.get(addrHex)
		if (!route) {
			return undefined
		}
		if (!isOpen(route.socket)) {
			this.punchRoutes.delete(addrHex)
			return undefined
		}
		if (route.createdAt + this.punchSignalTimeoutMs <= Date.now()) {
			this.punchRoutes.delete(addrHex)
			logEvent('punch route expired', {
				attemptId: route.attemptId ?? '',
				ageMs: Date.now() - route.createdAt,
			})
			return undefined
		}
		return route
	}

	private findRouteForSocket(socket: WebSocket, targetId: string): PunchRoute | undefined {
		for (const route of this.punchRoutes.values()) {
			if (route.socket === socket && route.targetId === targetId) {
				return route
			}
		}
		return undefined
	}

	/**
	 * A punch answer is only trusted when it names the target the route was
	 * created for and, if it arrives on a registered socket, that socket is the
	 * target's session in the same account. Native answerers use a short-lived
	 * TCP/WebSocket for `PunchHoleSent`, RelayResponse and trickled ICE, so an
	 * unregistered socket is expected; the random route token plus the target
	 * identity is what binds it.
	 */
	private validateTargetResponse(
		route: PunchRoute,
		socket: WebSocket,
		claimedId: string,
		requireClaim = false,
	): boolean {
		if (!route.accountId) {
			return false
		}
		if (requireClaim && claimedId !== route.targetId) {
			return false
		}
		if (claimedId && claimedId !== route.targetId) {
			return false
		}

		const target = this.sessions.get(route.targetId)
		if (target) {
			if (!isOpen(target.socket)) {
				return false
			}
			if (target.accountId !== route.accountId) {
				return false
			}
			if (route.targetUuid && target.uuid && target.uuid !== route.targetUuid) {
				return false
			}
		}
		// If the target disconnected between PunchHole and its answer, the route
		// still proves it was online and bound when the punch was authorized.

		const sender = this.getSessionForSocket(socket)
		if (sender) {
			return sender.id === route.targetId && sender.accountId === route.accountId
		}

		const meta = readHbbsAttachment(socket)
		if (meta?.kind === 'session') {
			// A session attachment whose socket is no longer the live session
			// (replaced/reconnected) must not answer an old route.
			return false
		}
		if (meta?.kind === 'punch' && meta.accountId && meta.accountId !== route.accountId) {
			return false
		}
		return true
	}

	private validateRelayAllocation(
		allocation: RelayAllocation,
		socket: WebSocket,
		res: rendezvous.RelayResponse,
	): boolean {
		const claimedId = res.union?.oneofKind === 'id' ? res.union.id.trim() : ''
		// Native responders leave id empty; a response that does name a peer must
		// name the target we allocated the relay for.
		if (claimedId && claimedId !== allocation.targetId) {
			return false
		}

		const target = this.sessions.get(allocation.targetId)
		if (target) {
			if (!isOpen(target.socket)) {
				return false
			}
			if (target.accountId !== allocation.accountId) {
				return false
			}
			if (allocation.targetUuid && target.uuid && target.uuid !== allocation.targetUuid) {
				return false
			}
		}

		const sender = this.getSessionForSocket(socket)
		if (sender) {
			return sender.id === allocation.targetId
				&& sender.accountId === allocation.accountId
		}
		const meta = readHbbsAttachment(socket)
		if (meta?.kind === 'session') {
			return false
		}
		if (meta?.kind === 'punch' && meta.accountId
			&& meta.accountId !== allocation.accountId) {
			return false
		}
		return true
	}

	private rememberRelayAllocation(uuid: string, allocation: RelayAllocation): void {
		const now = Date.now()
		for (const [key, existing] of [...this.relayAllocations]) {
			if (now - existing.createdAt >= RELAY_ALLOCATION_TTL_MS) {
				this.relayAllocations.delete(key)
			}
		}
		while (this.relayAllocations.size >= MAX_RELAY_ALLOCATIONS) {
			const oldest = this.relayAllocations.keys().next().value
			if (oldest === undefined) break
			this.relayAllocations.delete(oldest)
		}
		this.relayAllocations.set(uuid, allocation)
	}

	private deleteRoutesForSocket(socket: WebSocket): void {
		for (const [addrHex, route] of [...this.punchRoutes]) {
			if (route.socket === socket) {
				this.punchRoutes.delete(addrHex)
			}
		}
	}

	private deleteRoutesForTarget(targetId: string): void {
		for (const [addrHex, route] of [...this.punchRoutes]) {
			if (route.targetId === targetId) {
				this.punchRoutes.delete(addrHex)
			}
		}
	}

	private deleteRelayAllocationsForTarget(targetId: string): void {
		for (const [uuid, allocation] of [...this.relayAllocations]) {
			if (allocation.targetId === targetId) {
				this.relayAllocations.delete(uuid)
			}
		}
	}

	/**
	 * 给对端 pk 做服务端签名，客户端据此验证对端身份并完成加密握手。
	 * 没有这个值，客户端会弹「非安全连接 / 无法验证端到端加密」并且拿不到对端
	 * 公钥，最终黑屏。原生 hbbs 的 `get_pk()` 做的是同一件事。
	 */
	private async registerRelayAllocation(
		stub: DurableObjectStub,
		accountId: string,
		uuid: string,
		targetId: string,
		targetUuid: string,
	): Promise<boolean> {
		try {
			const rpc = stub as unknown as {
				registerRelayAllocation?: (
					accountId: string,
					uuid: string,
					targetId: string,
					targetUuid: string,
				) => Promise<boolean>
			}
			if (typeof rpc.registerRelayAllocation !== 'function') {
				logEvent('relay allocation rpc unavailable')
				return false
			}
			const registered = await rpc.registerRelayAllocation(
				accountId,
				uuid,
				targetId,
				targetUuid,
			)
			if (!registered) {
				logEvent('relay allocation registration failed', {
					error: 'conflict or invalid allocation',
				})
			}
			return registered
		} catch (error) {
			logEvent('relay allocation registration failed', {
				error: error instanceof Error ? error.message : String(error),
			})
			return false
		}
	}

	private async signerForAccount(accountId: string): Promise<ServerSigner | null> {
		if (!accountId) {
			return getServerSigner(this.env, this.env.HBBS_SIGN_SK)
		}
		try {
			// Never fall back to the global signer here: a missing per-account
			// key must fail closed, not produce a signature the account's client
			// cannot verify (or worse, one that another tenant can).
			return await accountSigner(this.env, accountId)
		} catch (error) {
			logEvent('account signer failed', {
				accountId,
				error: error instanceof Error ? error.message : String(error),
			})
			return null
		}
	}

	private async signedPeerPk(peerId: string, accountId = ''): Promise<Uint8Array> {
		const signer = await this.signerForAccount(accountId)
		if (!signer) {
			logEvent('peer pk unsigned', { reason: 'no ed25519 secret key configured' })
			return new Uint8Array(0)
		}

		const session = this.sessions.get(peerId)
		const peerPk = session?.pk
		if (!peerPk) {
			logEvent('peer pk unsigned', { reason: 'peer has no registered pk', peerId })
			return new Uint8Array(0)
		}
		if (accountId && session?.accountId !== accountId) {
			logEvent('peer pk unsigned', {
				reason: 'peer belongs to another account',
				peerId,
				accountId,
			})
			return new Uint8Array(0)
		}

		return signer.signIdPk(peerId, peerPk)
	}

	/** Returns true when the socket ended up registered. */
	async handleRegisterPk(req: rendezvous.RegisterPk, socket: WebSocket): Promise<boolean> {
		const isolation = accountIsolationEnabled(this.env)
		if (isolation) {
			// Registration makes this socket a device session; any punch route it
			// carried before must not survive the async binding lookup.
			this.deleteRoutesForSocket(socket)
		}
		const peerId = req.id.trim()
		// RegisterPk.uuid is the raw machine uuid; HTTP login/currentUser send
		// `encode64(raw)`. Canonicalise to the HTTP representation so the two
		// sides compare the same value. Legacy mode keeps its old text decode.
		const peerUuid = isolation
			? bytesToBase64(req.uuid)
			: new TextDecoder().decode(req.uuid)
		const peerPk = bytesToBase64(req.pk)
		if (!isValidPeerId(peerId)) {
			this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.INVALID_ID_FORMAT)
			closeSocket(socket, 4004, 'invalid peer id')
			return false
		}

		let accountId = ''
		if (isolation) {
			// A binding is authoritative when present. Missing is allowed: the
			// native client registers before the user signs in, and refusing here
			// deadlocks the device (it may not re-register after login). Punch and
			// signing still require a matching binding, resolved lazily there.
			const lookup = await lookupDeviceBinding(this.env, peerId)
			if (lookup.status === 'error') {
				this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.SERVER_ERROR)
				return false
			}
			if (lookup.status === 'found') {
				const binding = lookup.binding
				if (!binding.userId || !binding.uuid || binding.uuid !== peerUuid) {
					logEvent('registration rejected', {
						reason: 'device uuid does not match binding',
						peerId,
					})
					// NOT_DEPLOYED tells the native client "sign in / bind first".
					// UUID_MISMATCH would make it rotate its ID, which would
					// invalidate the very binding it still has to refresh.
					this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.NOT_DEPLOYED)
					return false
				}
				accountId = binding.userId
			} else {
				logEvent('registration without binding', { peerId })
			}
		}

		// Re-read after the async binding lookup: another registration may have
		// completed while this one was waiting on D1.
		const currentForId = this.sessions.get(peerId)
		if (currentForId && !identityMatches(currentForId, peerUuid)) {
			// Legacy mode has no binding, so a differing uuid means a second
			// device claims the id. In isolation a matching binding is
			// authoritative: a session with an older uuid is stale and may be
			// replaced (e.g. the user logged in again before reconnecting).
			if (!accountId) {
				this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.UUID_MISMATCH)
				closeSocket(socket, 4004, 'peer identity mismatch')
				return false
			}
		}
		if (accountId && currentForId?.accountId
			&& currentForId.accountId !== accountId) {
			logEvent('registration rejected', {
				reason: 'peer id belongs to another account',
				peerId,
			})
			this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.UUID_MISMATCH)
			closeSocket(socket, 4004, 'peer belongs to another account')
			return false
		}
		if (!accountId && currentForId?.accountId) {
			// An unbound request must not displace a session that already has an
			// authenticated account binding.
			logEvent('registration rejected', {
				reason: 'unbound request cannot replace a bound session',
				peerId,
			})
			this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.NOT_DEPLOYED)
			return false
		}

		const maxSessions = readPositiveInteger(
			this.env.MAX_SESSIONS,
			100,
			1,
			10_000,
		)
		if (!currentForId && this.sessions.size >= maxSessions) {
			logEvent('registration rejected because session table is full', { maxSessions })
			this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.SERVER_ERROR)
			closeSocket(socket, 4003, 'server full')
			return false
		}

		if (currentForId && currentForId.socket !== socket) {
			closeSocket(currentForId.socket, 4009, 'replaced by reconnect')
			// A reconnect is a new session; do not let stale punch/relay routes
			// authorize answers against the old socket.
			this.deleteRoutesForTarget(peerId)
			this.deleteRelayAllocationsForTarget(peerId)
		}

		// Remove any previous ID owned by this same WebSocket (ID changes).
		for (const [id, session] of this.sessions) {
			if (session.socket === socket && id !== peerId) {
				this.sessions.delete(id)
				this.deleteRoutesForTarget(id)
				this.deleteRelayAllocationsForTarget(id)
			}
		}

		const registeredAt = Date.now()
		// 连接进来时是个 `pending` 套接字，colo 记在那儿。注册时继承过来，
		// 后面 `relay allocated` 之类的日志才带得出「谁从哪儿来的」。
		const pending = readHbbsAttachment(socket)
		const attachment: SessionSocketAttachment = {
			kind: 'session',
			ip: '',
			id: peerId,
			uuid: peerUuid,
			pk: peerPk,
			registeredAt,
			colo: pending && pending.kind !== 'punch' ? pending.colo : '',
			accountId,
			authenticatedUserId: pending?.authenticatedUserId ?? '',
		}
		socket.serializeAttachment(attachment)
		this.sessions.set(peerId, {
			...attachment,
			accountId,
			authenticatedUserId: attachment.authenticatedUserId ?? '',
			socket,
		})
		if (!this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.OK)) {
			const current = this.sessions.get(peerId)
			if (current?.socket === socket) {
				this.sessions.delete(peerId)
			}
			closeSocket(socket, 1011, 'registration response failed')
			return false
		}
		return true
	}

	async handleOnlineRequest(req: rendezvous.OnlineRequest, socket: WebSocket): Promise<void> {
		const peers = req.peers.slice(0, MAX_ONLINE_QUERY_PEERS)
		const isolation = accountIsolationEnabled(this.env)
		let accountId = ''
		if (isolation) {
			// `OnlineRequest` has no token field, and the native client opens a
			// fresh socket for it without our console cookie. A self-reported
			// id is still not a credential, but it can *scope* the answer: the
			// caller already supplies every id it wants checked, so resolving
			// the tenant of `req.id` only reveals online/offline for devices the
			// caller can already name. Unbound ids and D1 errors fail closed.
			const requester = this.getSessionForSocket(socket)
			const cookieUserId = this.socketAuthenticatedUserId(socket)
			if (cookieUserId) {
				if (!requester || !requester.accountId || requester.accountId === cookieUserId) {
					accountId = cookieUserId
				}
			} else if (requester?.accountId) {
				const lookup = await lookupDeviceBinding(this.env, requester.id)
				if (lookup.status === 'error') {
					logEvent('online query rejected', {
						reason: 'binding lookup failed',
						peerId: requester.id,
					})
				} else if (lookup.status === 'found'
					&& lookup.binding.userId === requester.accountId
					&& lookup.binding.uuid === requester.uuid) {
					accountId = requester.accountId
				}
			} else {
				const requesterId = typeof req.id === 'string' ? req.id.trim() : ''
				if (requesterId && isValidPeerId(requesterId)) {
					const lookup = await lookupDeviceBinding(this.env, requesterId)
					if (lookup.status === 'error') {
						logEvent('online query rejected', {
							reason: 'binding lookup failed',
							peerId: requesterId,
						})
					} else if (lookup.status === 'found' && lookup.binding.userId) {
						accountId = lookup.binding.userId
					}
				}
			}
		}

		// A device may have registered before its binding was created. Punch
		// already adopts that tenant lazily; online queries must do the same or
		// the native address book keeps showing every bound device as offline.
		const visible = new Map<string, boolean>()
		if (isolation && accountId) {
			for (const peerId of new Set(peers)) {
				const session = this.sessions.get(peerId)
				if (!session || !isOpen(session.socket)) {
					continue
				}
				if (session.accountId === accountId) {
					visible.set(peerId, true)
					continue
				}
				const lookup = await lookupDeviceBinding(this.env, peerId)
				if (lookup.status === 'found'
					&& lookup.binding.userId === accountId
					&& lookup.binding.uuid === session.uuid) {
					this.adoptSessionTenant(session, accountId)
					visible.set(peerId, true)
				} else {
					visible.set(peerId, false)
				}
			}
		}

		const states = packOnlineStates(
			peers,
			(peerId) => {
				const session = this.sessions.get(peerId)
				if (!session || !isOpen(session.socket)) {
					return false
				}
				if (isolation) {
					return Boolean(accountId) && visible.get(peerId) === true
				}
				return true
			},
		)
		this.sendRendezvous({
			onlineResponse: rendezvous.OnlineResponse.create({ states }),
		}, socket)
	}

	private sendRegisterResponse(
		socket: WebSocket,
		result: rendezvous.RegisterPkResponse_Result,
	): boolean {
		return this.sendRendezvous({
			registerPkResponse: rendezvous.RegisterPkResponse.create({
				result,
				keepAlive: HBBS_KEEP_ALIVE_SECONDS,
			}),
		}, socket)
	}

	private sendPunchFailure(
		socket: WebSocket,
		message: string,
		failure: rendezvous.PunchHoleResponse_Failure,
	): boolean {
		return this.sendRendezvous({
			punchHoleResponse: rendezvous.PunchHoleResponse.create({
				failure,
				otherFailure: message,
			}),
		}, socket)
	}

	private socketAuthenticatedUserId(socket: WebSocket): string {
		const session = this.getSessionForSocket(socket)
		if (session) {
			return session.authenticatedUserId
		}
		const meta = readHbbsAttachment(socket)
		return meta && meta.kind !== 'session' ? meta.authenticatedUserId ?? '' : ''
	}

	/** Persist a lazily resolved tenant on an already-registered session. */
	private adoptSessionTenant(session: HbbsSession, accountId: string): void {
		if (session.accountId === accountId) return
		session.accountId = accountId
		const attachment: SessionSocketAttachment = {
			kind: 'session',
			ip: session.ip,
			id: session.id,
			uuid: session.uuid,
			pk: session.pk,
			registeredAt: session.registeredAt,
			colo: session.colo,
			accountId,
			authenticatedUserId: session.authenticatedUserId,
		}
		session.socket.serializeAttachment(attachment)
	}

	private getSessionForSocket(socket: WebSocket, expectedId?: string): HbbsSession | undefined {
		const meta = readHbbsAttachment(socket)
		if (meta?.kind !== 'session') {
			return undefined
		}
		if (expectedId && meta.id !== expectedId) {
			return undefined
		}
		const session = this.sessions.get(meta.id)
		return session?.socket === socket ? session : undefined
	}

	private countPendingSockets(): number {
		let count = 0
		for (const socket of this.ctx.getWebSockets()) {
			const meta = readHbbsAttachment(socket)
			if (socket.readyState < 2 && (meta?.kind === 'pending' || meta?.kind === 'punch')) {
				count++
			}
		}
		return count
	}

	private get maxPendingConnections(): number {
		return readPositiveInteger(
			this.env.MAX_PENDING_CONNECTIONS,
			DEFAULT_MAX_PENDING_CONNECTIONS,
			16,
			10_000,
		)
	}

	/** 控制端 signalling 等待上限，可按部署环境收紧（下限 15s，上限 120s）。 */
	private get punchSignalTimeoutMs(): number {
		return readPositiveInteger(
			this.env.PUNCH_SIGNAL_TIMEOUT_MS,
			DEFAULT_PUNCH_SIGNAL_TIMEOUT_MS,
			15_000,
			MAX_PUNCH_SIGNAL_TIMEOUT_MS,
		)
	}

	private sendHeartbeats(): void {
		for (const session of this.sessions.values()) {
			if (!isOpen(session.socket)) {
				continue
			}
			try {
				session.socket.send(HEARTBEAT_FRAME)
			} catch {
				closeSocket(session.socket, 1011, 'heartbeat failed')
			}
		}
	}

	private hasOpenSessions(): boolean {
		for (const session of this.sessions.values()) {
			if (isOpen(session.socket)) {
				return true
			}
		}
		return false
	}

	/**
	 * One alarm drives both pending-registration timeouts and heartbeats; it
	 * is set to whichever is due first, or cleared when nothing is connected.
	 */
	private async reconcileAlarm(): Promise<void> {
		let next: number | undefined
		for (const socket of this.ctx.getWebSockets()) {
			const meta = readHbbsAttachment(socket)
			if (socket.readyState >= 2 || !meta) {
				continue
			}
			let deadline: number
			if (meta.kind === 'pending') {
				deadline = meta.connectedAt + PENDING_CONNECTION_TIMEOUT_MS
			} else if (meta.kind === 'punch') {
				deadline = meta.connectedAt + this.punchSignalTimeoutMs
			} else {
				continue
			}
			if (next === undefined || deadline < next) {
				next = deadline
			}
		}

		if (this.hasOpenSessions()) {
			if (this.nextHeartbeatAt === 0) {
				const now = Date.now()
				const stored = await this.ctx.storage.getAlarm()
				this.nextHeartbeatAt = stored !== null && stored > now
					? Math.min(stored, now + HBBS_HEARTBEAT_INTERVAL_MS)
					: now + HBBS_HEARTBEAT_INTERVAL_MS
			}
			if (next === undefined || this.nextHeartbeatAt < next) {
				next = this.nextHeartbeatAt
			}
		} else {
			this.nextHeartbeatAt = 0
		}

		if (next === undefined) {
			await this.ctx.storage.deleteAlarm()
		} else {
			await this.ctx.storage.setAlarm(next)
		}
	}
}
