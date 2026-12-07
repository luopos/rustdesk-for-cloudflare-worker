import { DurableObject } from 'cloudflare:workers'
import * as rendezvous from './rendezvous'
import type { WorkerEnv } from './env'
import { getServerSigner } from './signing'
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
	| { iceCandidate: rendezvous.IceCandidate }
	| { onlineResponse: rendezvous.OnlineResponse }

type RelayRole = 'pending' | 'initiator' | 'acceptor'
type RelayEndpointRole = Exclude<RelayRole, 'pending'>

interface RelaySocketAttachment {
	role: RelayRole
	/**
	 * Relay uuid taken from `RequestRelay.uuid`. Empty while the socket has not
	 * completed its handshake. Persisted so hibernation can rebuild sessions.
	 */
	relayId: string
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

interface HbbsSession {
	ip: string
	id: string
	uuid: string
	pk: string
	registeredAt: number
	/** Cloudflare 边缘节点（IATA 码，如 `HKG`）。仅用于诊断延迟，不参与任何逻辑。 */
	colo: string
	socket: WebSocket
}

interface PendingSocketAttachment {
	kind: 'pending'
	connectedAt: number
	/** 客户端接入的边缘节点；注册时继承到 session 上。 */
	colo: string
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
}

interface SessionSocketAttachment {
	kind: 'session'
	ip: string
	id: string
	uuid: string
	pk: string
	registeredAt: number
	colo: string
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
// A punch socket has to outlive the whole ICE trickle + DTLS handshake, which is
// far longer than the registration window but still bounded: nothing legitimate
// stays on it once the media path is up.
const PUNCH_SIGNAL_TIMEOUT_MS = 120_000
const MAX_PUNCH_ROUTES = 512

function logEvent(message: string, fields: Record<string, string | number | boolean> = {}): void {
	console.log(JSON.stringify({ message, ...fields }))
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
		}
	}

	if (record.kind === 'punch'
		&& typeof record.connectedAt === 'number'
		&& Number.isFinite(record.connectedAt)
		&& typeof record.addrHex === 'string'
		&& record.addrHex.length > 0) {
		return {
			kind: 'punch',
			connectedAt: record.connectedAt,
			addrHex: record.addrHex,
			targetId: typeof record.targetId === 'string' ? record.targetId : '',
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

		const webSocketPair = new WebSocketPair()
		const [client, server] = Object.values(webSocketPair)
		this.ctx.acceptWebSocket(server)
		const connectedAt = Date.now()
		server.serializeAttachment({
			role: 'pending',
			relayId: '',
			connectedAt,
		} satisfies RelaySocketAttachment)
		this.socketIndex.set(server, { role: 'pending', relayId: '', connectedAt })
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
		const existing = this.resolveSocketBinding(socket)
		if (existing && existing.role !== 'pending') {
			// Already bound to a pairing; a second handshake on the same socket
			// is a protocol error, not a new session.
			return
		}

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

		const relayId = req.uuid.trim()
		if (!relayId) {
			logEvent('relay rejected because uuid is missing')
			closeSocket(socket, 4003, 'relay uuid missing')
			return
		}

		const session = this.getOrCreateSession(relayId)
		this.pruneSessionEndpoints(session)

		let role: RelayEndpointRole
		if (!session.initiator) {
			role = 'initiator'
			session.initiator = socket
		} else if (!session.acceptor) {
			role = 'acceptor'
			session.acceptor = socket
		} else {
			closeSocket(socket, 4002, 'relay session is full')
			return
		}

		const connectedAt = Date.now()
		const attachment: RelaySocketAttachment = { role, relayId, connectedAt }
		socket.serializeAttachment(attachment)
		this.socketIndex.set(socket, attachment)
		logEvent('relay socket assigned', { role, relayId })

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
				this.punchRoutes.set(meta.addrHex, {
					socket: webSocket,
					targetId: meta.targetId,
					createdAt: meta.connectedAt,
				})
				continue
			}
			if (meta.kind !== 'session') {
				continue
			}

			const existing = this.sessions.get(meta.id)
			if (!existing || existing.registeredAt <= meta.registeredAt) {
				this.sessions.set(meta.id, {
					...meta,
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
	private handleInternalRequest(req: Request): Response {
		const url = new URL(req.url)
		if (req.method !== 'GET') {
			return new Response('Method not allowed', { status: 405 })
		}
		if (url.pathname !== '/peers') {
			return new Response('Not found', { status: 404 })
		}

		const now = Date.now()
		const peers: { id: string; ip: string; registeredAt: number }[] = []
		for (const session of this.sessions.values()) {
			if (!isOpen(session.socket)) {
				continue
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
				if (this.handleRegisterPk(msg.union.registerPk, ws)) {
					// The socket is now a session and needs heartbeats.
					await this.reconcileAlarm()
				}
				break
			case 'registerPeer':
				this.handleRegisterPeer(msg.union.registerPeer, ws)
				break
			case 'onlineRequest':
				this.handleOnlineRequest(msg.union.onlineRequest, ws)
				break
			case 'punchHoleRequest':
				await this.handlePunchHoleRequest(msg.union.punchHoleRequest, ws)
				break
			case 'punchHoleSent':
				await this.handlePunchHoleSent(msg.union.punchHoleSent)
				break
			case 'iceCandidate':
				this.handleIceCandidate(msg.union.iceCandidate)
				break
			case 'relayResponse':
				await this.handleRelayResponse(msg.union.relayResponse, ws)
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
				if (meta.connectedAt + PUNCH_SIGNAL_TIMEOUT_MS <= now) {
					this.punchRoutes.delete(meta.addrHex)
					closeSocket(socket, 4008, 'punch signalling timeout')
				}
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
	async handleRelayResponse(res: rendezvous.RelayResponse, _socket: WebSocket): Promise<void> {
		// A RelayResponse carrying a `socket_addr` is the target answering a
		// `PunchHole` we forwarded for a WebRTC request: the target had to take its
		// relay branch (`use_ws()` makes `relay` true no matter what we send), and
		// `create_relay()` piggybacks `webrtc_sdp_answer` on the response.
		const route = this.routeFor(res.socketAddr)
		if (route) {
			const answererId = res.union?.oneofKind === 'id' ? res.union.id.trim() : ''
			const pk = answererId ? await this.signedPeerPk(answererId) : new Uint8Array(0)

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
				this.sendRendezvous({
					punchHoleResponse: rendezvous.PunchHoleResponse.create({
						// Never empty, and must decode to a non-zero port.
						socketAddr: encodeMangledAddr(placeholderPunchIp(), randomPunchPort()),
						pk,
						relayServer: res.relayServer,
						webrtcSdpAnswer: res.webrtcSdpAnswer,
						socketAddrV6: res.socketAddrV6,
					}),
				}, route.socket)

				logEvent('webrtc answer relayed', {
					answerBytes: res.webrtcSdpAnswer.length,
					addrV6Bytes: res.socketAddrV6.length,
					peerId: answererId,
					uuid: res.uuid,
				})
				return
			}

			// No answer: the target declined WebRTC. Fall through to the relay.
			this.sendRendezvous({
				relayResponse: rendezvous.RelayResponse.create({
					uuid: res.uuid,
					relayServer: res.relayServer,
					version: res.version,
					union: { oneofKind: 'pk', pk },
				}),
			}, route.socket)

			logEvent('relay answer relayed without webrtc', {
				peerId: answererId,
				uuid: res.uuid,
			})
			return
		}

		// Plain relay handshake: the target acknowledged our RequestRelay. Its
		// `socket_addr` is the random blob we put in that request, which is not a
		// punch route, so there is nothing to forward.
		logEvent('relay response received', { version: res.version })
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
		const requester = this.getSessionForSocket(socket)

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

		const targetId = req.id.trim()
		if (!isValidPeerId(targetId) || targetId === requester?.id) {
			this.sendPunchFailure(socket, 'invalid target', rendezvous.PunchHoleResponse_Failure.ID_NOT_EXIST)
			return
		}

		const onlineSession = this.sessions.get(targetId)
		if (!onlineSession || !isOpen(onlineSession.socket)) {
			this.sendPunchFailure(socket, 'target not online', rendezvous.PunchHoleResponse_Failure.OFFLINE)
			return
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
			this.handleWebrtcPunch(req, socket, targetId, onlineSession, relayHost)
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
			this.handleIpv6Punch(req, socket, targetId, onlineSession, relayHost)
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
		// `requesterColo` / `targetColo` 是判断「绕路」的关键：两端都落在
		// HKG 却要跨到别的区域中继，延迟就白送了。
		logEvent('relay allocated', {
			relayId: uuid,
			locationHint,
			requesterColo: requester?.colo ?? '',
			targetColo: onlineSession.colo,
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

		this.sendRendezvous({
			relayResponse: rendezvous.RelayResponse.create({
				socketAddr,
				uuid,
				relayServer,
				version: '1.4.3',
				union: {
					oneofKind: 'pk',
					pk: await this.signedPeerPk(targetId),
				},
			}),
		}, socket)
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
	private handleWebrtcPunch(
		req: rendezvous.PunchHoleRequest,
		socket: WebSocket,
		targetId: string,
		target: HbbsSession,
		relayHost: string,
	): void {
		if (this.punchRoutes.size >= MAX_PUNCH_ROUTES) {
			this.sendPunchFailure(
				socket,
				'too many punches in flight',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
			return
		}

		const routeAddr = encodeMangledAddr(placeholderPunchIp(), randomPunchPort())
		const addrHex = bytesToHex(routeAddr)
		const now = Date.now()
		this.punchRoutes.set(addrHex, { socket, targetId, createdAt: now })
		socket.serializeAttachment({
			kind: 'punch',
			connectedAt: now,
			addrHex,
			targetId,
		} satisfies PunchSocketAttachment)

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
			targetId,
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
	private handleIpv6Punch(
		req: rendezvous.PunchHoleRequest,
		socket: WebSocket,
		targetId: string,
		target: HbbsSession,
		relayHost: string,
	): void {
		if (this.punchRoutes.size >= MAX_PUNCH_ROUTES) {
			this.sendPunchFailure(
				socket,
				'too many punches in flight',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
			return
		}

		const routeAddr = encodeMangledAddr(placeholderPunchIp(), randomPunchPort())
		const addrHex = bytesToHex(routeAddr)
		const now = Date.now()
		this.punchRoutes.set(addrHex, { socket, targetId, createdAt: now })
		socket.serializeAttachment({
			kind: 'punch',
			connectedAt: now,
			addrHex,
			targetId,
		} satisfies PunchSocketAttachment)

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
			targetId,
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
	private async handlePunchHoleSent(phs: rendezvous.PunchHoleSent): Promise<void> {
		const route = this.routeFor(phs.socketAddr)
		if (!route) {
			logEvent('punch hole sent without a route', { addrBytes: phs.socketAddr.length })
			return
		}

		this.sendRendezvous({
			punchHoleResponse: rendezvous.PunchHoleResponse.create({
				// Never empty: the controller treats an empty `socket_addr` as a
				// failure and `AddrMangle::decode` must yield a non-zero port.
				socketAddr: encodeMangledAddr(placeholderPunchIp(), randomPunchPort()),
				pk: await this.signedPeerPk(phs.id.trim()),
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

		logEvent('punch answered', {
			answerBytes: phs.webrtcSdpAnswer.length,
			addrV6Bytes: phs.socketAddrV6.length,
			peerId: phs.id,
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
	private handleIceCandidate(ice: rendezvous.IceCandidate): void {
		if (!ice.candidate) {
			return
		}

		let target: WebSocket | undefined
		if (ice.socketAddr.length > 0) {
			target = this.routeFor(ice.socketAddr)?.socket
		} else {
			const peerId = ice.id.trim()
			if (peerId) {
				target = this.sessions.get(peerId)?.socket
			}
		}

		if (!target || !isOpen(target)) {
			logEvent('ice candidate dropped', {
				routedByAddr: ice.socketAddr.length > 0,
				peerId: ice.id,
			})
			return
		}

		this.sendRendezvous({ iceCandidate: ice }, target)
	}

	private routeFor(addr: Uint8Array): PunchRoute | undefined {
		if (addr.length === 0) {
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
		return route
	}

	private deleteRoutesForSocket(socket: WebSocket): void {
		for (const [addrHex, route] of [...this.punchRoutes]) {
			if (route.socket === socket) {
				this.punchRoutes.delete(addrHex)
			}
		}
	}

	/**
	 * 给对端 pk 做服务端签名，客户端据此验证对端身份并完成加密握手。
	 * 没有这个值，客户端会弹「非安全连接 / 无法验证端到端加密」并且拿不到对端
	 * 公钥，最终黑屏。原生 hbbs 的 `get_pk()` 做的是同一件事。
	 */
	private async signedPeerPk(peerId: string): Promise<Uint8Array> {
		const signer = await getServerSigner(this.env, this.env.HBBS_SIGN_SK)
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

		return signer.signIdPk(peerId, peerPk)
	}

	/** Returns true when the socket ended up registered. */
	handleRegisterPk(req: rendezvous.RegisterPk, socket: WebSocket): boolean {
		const peerId = req.id.trim()
		const peerUuid = new TextDecoder().decode(req.uuid)
		const peerPk = bytesToBase64(req.pk)
		if (!isValidPeerId(peerId)) {
			this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.INVALID_ID_FORMAT)
			closeSocket(socket, 4004, 'invalid peer id')
			return false
		}

		const currentForId = this.sessions.get(peerId)
		if (currentForId && !identityMatches(currentForId, peerUuid)) {
			this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.UUID_MISMATCH)
			closeSocket(socket, 4004, 'peer identity mismatch')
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
		}

		// Remove any previous ID owned by this same WebSocket (ID changes).
		for (const [id, session] of this.sessions) {
			if (session.socket === socket && id !== peerId) {
				this.sessions.delete(id)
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
		}
		socket.serializeAttachment(attachment)
		this.sessions.set(peerId, {
			...attachment,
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

	handleOnlineRequest(req: rendezvous.OnlineRequest, socket: WebSocket): void {
		const peers = req.peers.slice(0, MAX_ONLINE_QUERY_PEERS)
		const states = packOnlineStates(
			peers,
			(peerId) => {
				const session = this.sessions.get(peerId)
				return Boolean(session && isOpen(session.socket))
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
				deadline = meta.connectedAt + PUNCH_SIGNAL_TIMEOUT_MS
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
