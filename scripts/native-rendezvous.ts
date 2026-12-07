/** Native RustDesk rendezvous compatibility lab. Not a Cloudflare Worker.
 * TCP/UDP source ports are observed at their actual sockets, never via HTTP headers.
 * Default bind is loopback; no changes to the installed RustDesk client are made.
 */
import net from 'node:net'
import dgram from 'node:dgram'
import fs from 'node:fs'
import path from 'node:path'
import nacl from 'tweetnacl'
import * as rv from '../src/rendezvous'
import { FrameDecoder, encodeFrame, encodeAddress, RendezvousHandshake } from './native-wire'

export interface Endpoint {
	key: string
	address: string
	port: number
	kind: 'tcp' | 'udp'
	secure: boolean
	send(message: rv.RendezvousMessage): void
}
interface Peer { id: string; uuid: Uint8Array; pk: Uint8Array; endpoint: Endpoint; seen: number }
interface Route {
	controller: Endpoint; targetId: string; targetAddress: string; created: number
	token: Uint8Array; iceKey: string; answer: boolean; iceCount: number; answerEndpoint?: Endpoint
}
const MAX_PEERS = 1024
const MAX_ROUTES = 2048
const TTL = 90_000
const ROUTE_TTL = 60_000
const normalize = (ip: string) => ip.replace(/^::ffff:/, '')
const tokenKey = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const validId = (id: string) => /^[a-zA-Z0-9_-]{6,64}$/.test(id)
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && nacl.verify(a, b)
const MAX_SDP = 128 * 1024

export class NativeRendezvous {
	readonly publicKey: string
	private readonly peers = new Map<string, Peer>()
	private readonly routes = new Map<string, Route>()
	private readonly iceRoutes = new Map<string, Route>()
	private readonly rates = new Map<string, { start: number; count: number }>()

	constructor(private readonly secret: Uint8Array, private readonly relay: string,
		private readonly allowedIds = new Set<string>(), private readonly now = Date.now) {
		if (secret.length !== 64) throw Error('Native signing key must be 64 bytes')
		this.publicKey = Buffer.from(nacl.sign.keyPair.fromSecretKey(secret).publicKey).toString('base64')
	}

	stats() { return { peers: this.peers.size, routes: this.routes.size, iceRoutes: this.iceRoutes.size } }
	private send(to: Endpoint, union: rv.RendezvousMessage['union']) {
		to.send(rv.RendezvousMessage.create({ union }))
	}
	private idAllowed(id: string) { return validId(id) && (!this.allowedIds.size || this.allowedIds.has(id)) }
	private signedPeer(id: string) {
		const p = this.peers.get(id)
		return p ? nacl.sign(rv.IdPk.toBinary(rv.IdPk.create({ id, pk: p.pk })), this.secret) : new Uint8Array()
	}
	private alive(id: string): Peer | undefined {
		const p = this.peers.get(id)
		return p && this.now() - p.seen < TTL ? p : undefined
	}
	private rate(ip: string): boolean {
		const key = normalize(ip)
		let state = this.rates.get(key)
		if (!state || this.now() - state.start >= 1000) {
			if (!state && this.rates.size >= 2048) return false
			state = { start: this.now(), count: 0 }; this.rates.set(key, state)
		}
		return ++state.count <= 120
	}
	cleanup() {
		for (const [id, p] of this.peers) if (this.now() - p.seen >= TTL) this.peers.delete(id)
		for (const [key, r] of this.routes) if (this.now() - r.created >= ROUTE_TTL) {
			this.routes.delete(key)
			if (r.iceKey) this.iceRoutes.delete(r.iceKey)
		}
		for (const [key, value] of this.rates) if (this.now() - value.start > 10_000) this.rates.delete(key)
	}
	private routeByToken(token: Uint8Array): Route | undefined {
		const r = this.routes.get(tokenKey(token))
		return r && this.now() - r.created < ROUTE_TTL ? r : undefined
	}
	private routeFor(token: Uint8Array, id: string, endpoint: Endpoint): Route | undefined {
		const r = this.routes.get(tokenKey(token))
		if (!r || this.now() - r.created >= ROUTE_TTL || id !== r.targetId
			|| normalize(endpoint.address) !== r.targetAddress) return undefined
		return r
	}
	private failure(endpoint: Endpoint, otherFailure: string) {
		this.send(endpoint, { oneofKind: 'punchHoleResponse', punchHoleResponse: rv.PunchHoleResponse.create({ otherFailure }) })
	}
	private newRoute(endpoint: Endpoint, target: Peer, iceKey = ''): Route {
		if (this.routes.size >= MAX_ROUTES) throw Error('Native rendezvous route capacity reached')
		// Actual observed source address, also used as the original client's correlation key.
		const token = encodeAddress(endpoint.address, endpoint.port)
		const r: Route = { controller: endpoint, targetId: target.id, targetAddress: normalize(target.endpoint.address),
			created: this.now(), token, iceKey, answer: false, iceCount: 0 }
		this.routes.set(tokenKey(token), r)
		if (iceKey) this.iceRoutes.set(iceKey, r)
		return r
	}
	private offerKey(offer: string): string {
		if (!offer.startsWith('webrtc://') || offer.length > MAX_SDP) throw Error('Invalid WebRTC offer')
		const envelope = JSON.parse(Buffer.from(offer.slice(9), 'base64').toString('utf8'))
		if (envelope.type !== 'offer' || typeof envelope.sdp !== 'string'
			|| (envelope.ice_policy !== undefined && !['all', 'relay'].includes(envelope.ice_policy))) throw Error('Invalid WebRTC offer envelope')
		const fps: string[] = [...envelope.sdp.matchAll(/^a=fingerprint:(sha-256 [0-9a-fA-F:]+)\r?$/gm)].map((m: RegExpMatchArray) => m[1])
		if (!fps.length || fps.some(fp => !/^sha-256 (?:[a-fA-F0-9]{2}:){31}[a-fA-F0-9]{2}$/.test(fp))
			|| fps.some(fp => fp.toUpperCase() !== fps[0].toUpperCase())) throw Error('Invalid WebRTC fingerprint')
		return fps[0]
	}

	handle(msg: rv.RendezvousMessage, endpoint: Endpoint): void {
		if (!this.rate(endpoint.address)) return
		const u = msg.union
		switch (u.oneofKind) {
			case 'testNatRequest':
				// UDP reply goes only to the observed sender, not a supplied destination.
				this.send(endpoint, { oneofKind: 'testNatResponse', testNatResponse: rv.TestNatResponse.create({ port: endpoint.port }) })
				return
			case 'registerPeer': {
				if (!this.idAllowed(u.registerPeer.id)) return
				const p = this.peers.get(u.registerPeer.id)
				const trusted = !!p && normalize(p.endpoint.address) === normalize(endpoint.address)
				if (p && trusted) { p.endpoint = endpoint; p.seen = this.now() }
				this.send(endpoint, { oneofKind: 'registerPeerResponse', registerPeerResponse: rv.RegisterPeerResponse.create({ requestPk: !trusted }) })
				return
			}
			case 'registerPk': {
				const r = u.registerPk
				if (!this.idAllowed(r.id) || r.pk.length !== 32 || r.uuid.length < 8 || r.uuid.length > 128) return
				const old = this.peers.get(r.id)
				const mismatch = !!old && (!equal(old.uuid, r.uuid) || !equal(old.pk, r.pk))
				const full = !old && this.peers.size >= MAX_PEERS
				if (!mismatch && !full) this.peers.set(r.id, { id: r.id, uuid: r.uuid.slice(), pk: r.pk.slice(), endpoint, seen: this.now() })
				this.send(endpoint, { oneofKind: 'registerPkResponse', registerPkResponse: rv.RegisterPkResponse.create({
					result: mismatch ? rv.RegisterPkResponse_Result.UUID_MISMATCH : full ? rv.RegisterPkResponse_Result.SERVER_ERROR : rv.RegisterPkResponse_Result.OK,
					keepAlive: 15,
				}) })
				return
			}
			case 'punchHoleRequest': {
				// Native controllers initiate over TCP; never allow UDP reflection requests.
				if (endpoint.kind !== 'tcp') return
				const req = u.punchHoleRequest
				if (req.licenceKey !== this.publicKey) { this.failure(endpoint, 'Native rendezvous key mismatch'); return }
				const target = this.alive(req.id)
				if (!target) { this.failure(endpoint, 'Peer offline or not registered at native endpoint'); return }
				if (req.udpPort < 0 || req.udpPort > 65535 || (req.socketAddrV6.length !== 0 && req.socketAddrV6.length !== 18)) return
				let iceKey = ''
				if (req.webrtcSdpOffer) {
					if (!endpoint.secure) { this.failure(endpoint, 'WebRTC signalling requires encrypted KX'); return }
					iceKey = this.offerKey(req.webrtcSdpOffer)
					if (this.iceRoutes.has(iceKey)) { this.failure(endpoint, 'Duplicate active ICE session'); return }
				}
				const route = this.newRoute(endpoint, target, iceKey)
				if (!iceKey && req.udpPort === 0 && !req.forceRelay && normalize(endpoint.address) === route.targetAddress) {
					this.send(target.endpoint, { oneofKind: 'fetchLocalAddr', fetchLocalAddr: rv.FetchLocalAddr.create({
						socketAddr: route.token, relayServer: this.relay, socketAddrV6: req.socketAddrV6,
					}) })
					return
				}
				this.send(target.endpoint, { oneofKind: 'punchHole', punchHole: rv.PunchHole.create({
					socketAddr: route.token, relayServer: this.relay, natType: req.natType, udpPort: req.udpPort,
					forceRelay: req.forceRelay, upnpPort: req.upnpPort, socketAddrV6: req.socketAddrV6, webrtcSdpOffer: req.webrtcSdpOffer,
				}) })
				return
			}
			case 'punchHoleSent': {
				const sent = u.punchHoleSent
				const route = this.routeFor(sent.socketAddr, sent.id, endpoint)
				if (!route || route.answer || (sent.webrtcSdpAnswer && !endpoint.secure)
					|| sent.webrtcSdpAnswer.length > MAX_SDP || ![0, 18].includes(sent.socketAddrV6.length)) return
				this.send(route.controller, { oneofKind: 'punchHoleResponse', punchHoleResponse: rv.PunchHoleResponse.create({
					socketAddr: encodeAddress(endpoint.address, endpoint.port), pk: this.signedPeer(sent.id), relayServer: this.relay,
					union: { oneofKind: 'natType', natType: sent.natType }, isUdp: endpoint.kind === 'udp',
					upnpPort: sent.upnpPort, socketAddrV6: sent.socketAddrV6, webrtcSdpAnswer: sent.webrtcSdpAnswer,
				}) })
				route.answer = true; route.answerEndpoint = endpoint
				return
			}
			case 'localAddr': {
				if (endpoint.kind !== 'tcp') return
				const a = u.localAddr, r = this.routeFor(a.socketAddr, a.id, endpoint)
				if (!r || r.answer || normalize(endpoint.address) !== r.targetAddress
					|| ![0, 18].includes(a.socketAddrV6.length) || a.localAddr.length > 18) return
				this.send(r.controller, { oneofKind: 'punchHoleResponse', punchHoleResponse: rv.PunchHoleResponse.create({
					socketAddr: a.localAddr, pk: this.signedPeer(a.id), relayServer: this.relay,
					union: { oneofKind: 'isLocal', isLocal: true }, socketAddrV6: a.socketAddrV6,
				}) }); r.answer = true
				return
			}
			case 'iceCandidate': {
				if (endpoint.kind !== 'tcp' || !endpoint.secure) return
				const ice = u.iceCandidate, r = this.iceRoutes.get(ice.sessionKey)
				if (!r || this.now() - r.created >= ROUTE_TTL || ++r.iceCount > 256 || ice.candidate.length > 8192) return
				const candidate = JSON.parse(ice.candidate)
				if (!candidate || typeof candidate.candidate !== 'string') return
				if (endpoint.key === r.controller.key) {
					const peer = this.alive(r.targetId)
					// The native mediator consumes inbound ICE on its registration endpoint
					// (UDP by default). Its dedicated encrypted TCP socket is send-only.
					if (peer) this.send(peer.endpoint, { oneofKind: 'iceCandidate', iceCandidate: ice })
				} else if (normalize(endpoint.address) === r.targetAddress && equal(ice.socketAddr, r.token)) {
					r.answerEndpoint = endpoint
					this.send(r.controller, { oneofKind: 'iceCandidate', iceCandidate: ice })
				}
				return
			}
			case 'requestRelay': {
				if (endpoint.kind !== 'tcp') return
				const rr = u.requestRelay
				// A blank relay is the native default when hbbr shares hbbs' host.
				if (!this.relay || rr.licenceKey !== this.publicKey || !/^[a-fA-F0-9-]{36}$/.test(rr.uuid)) return
				const target = this.alive(rr.id)
				if (!target) return
				const r = this.newRoute(endpoint, target)
				this.send(target.endpoint, { oneofKind: 'requestRelay', requestRelay: rv.RequestRelay.create({
					...rr, socketAddr: r.token, relayServer: this.relay,
				}) })
				return
			}
			case 'relayResponse': {
				if (endpoint.kind !== 'tcp') return
				const res = u.relayResponse
				const r = this.routeByToken(res.socketAddr)
				// The acceptor's own response carries no union. If it does carry an id it must be
				// the routed target, and a client-supplied pk is never relayed: the server signs
				// the peer identity itself.
				const union = res.union
				if (!r || r.answer || normalize(endpoint.address) !== r.targetAddress
					|| union.oneofKind === 'pk'
					|| (union.oneofKind === 'id' && union.id !== r.targetId)
					|| res.webrtcSdpAnswer.length > MAX_SDP || ![0, 18].includes(res.socketAddrV6.length)
					|| (res.webrtcSdpAnswer && !endpoint.secure)) return
				this.send(r.controller, { oneofKind: 'relayResponse', relayResponse: rv.RelayResponse.create({
					...res, relayServer: this.relay, union: { oneofKind: 'pk', pk: this.signedPeer(r.targetId) },
				}) }); r.answer = true
				return
			}
			case 'onlineRequest': {
				// Native clients send OnlineRequest to the UDP port below the
				// rendezvous port; TCP and UDP are both legal for this query.
				if (u.onlineRequest.peers.length > 1024) return
				const states = new Uint8Array(Math.ceil(u.onlineRequest.peers.length / 8))
				u.onlineRequest.peers.forEach((id, i) => { if (this.alive(id)) states[i >> 3] |= 1 << (7 - (i & 7)) })
				this.send(endpoint, { oneofKind: 'onlineResponse', onlineResponse: rv.OnlineResponse.create({ states }) })
				return
			}
		}
	}
}

export async function startNative(options: { host: string; port: number; secret: Uint8Array; relay: string; allowedIds?: Set<string> }) {
	const { host, port, secret, relay, allowedIds } = options
	if (!Number.isInteger(port) || port < 1026 || port > 65533) throw Error('Invalid native port')
	if (!['127.0.0.1', '::1'].includes(host)) throw Error('Lab binds loopback only; deploy a reviewed public native service separately')
	const core = new NativeRendezvous(secret, relay, allowedIds)
	const udpType = host === '::1' ? 'udp6' : 'udp4'
	const udp = dgram.createSocket(udpType)
	const natUdp = dgram.createSocket(udpType)
	const sockets = new Set<net.Socket>()
	const bindUdp = (socket: dgram.Socket, listenPort: number) => new Promise<void>((resolve, reject) => {
		socket.once('error', reject)
		socket.bind(listenPort, host, () => { socket.removeListener('error', reject); resolve() })
	})
	const serveUdp = (socket: dgram.Socket) => {
		socket.on('message', (data, rinfo) => {
			if (data.length > 8192) return
			const endpoint: Endpoint = { key: `udp-${rinfo.address}:${rinfo.port}`, address: rinfo.address, port: rinfo.port, kind: 'udp', secure: false,
				send(msg) { const bytes = rv.RendezvousMessage.toBinary(msg); if (bytes.length <= 8192) socket.send(bytes, rinfo.port, rinfo.address) } }
			try { core.handle(rv.RendezvousMessage.fromBinary(data), endpoint) } catch { /* Invalid datagrams get no reflected response. */ }
		})
	}
	serveUdp(udp)
	serveUdp(natUdp)
	let sequence = 0
	const tcp = net.createServer(socket => {
		if (sockets.size >= 128) { socket.destroy(); return }
		sockets.add(socket); socket.setNoDelay(true); socket.setTimeout(35_000, () => socket.destroy())
		const decoder = new FrameDecoder(128 * 1024)
		const handshake = new RendezvousHandshake(secret)
		let first = true, secure = false
		const endpoint: Endpoint = {
			key: `tcp-${++sequence}`, address: normalize(socket.remoteAddress ?? ''), port: socket.remotePort ?? 0, kind: 'tcp', secure: false,
			send(msg) {
				let bytes: Uint8Array = rv.RendezvousMessage.toBinary(msg)
				if (secure) bytes = handshake.seal(bytes)
				if (socket.destroyed || socket.writableLength + bytes.length > 512 * 1024) { socket.destroy(); return }
				socket.write(encodeFrame(bytes))
			},
		}
		socket.write(encodeFrame(handshake.offer()))
		socket.on('data', chunk => {
			try {
				const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk)
				for (let frame of decoder.push(bytes)) {
					if (first) {
						first = false
						const initial = rv.RendezvousMessage.fromBinary(frame)
						if (initial.union.oneofKind === 'keyExchange') {
							handshake.receive(frame); secure = true; endpoint.secure = true; continue
						}
						// Native clients deliberately send the plain TCP punch reply
						// (rendezvous_mediator.rs:1228) and the LAN LocalAddr reply
						// (:890) without KX, on one-shot sockets whose source port
						// carries the punch. Requiring KX here rejected every real
						// TCP punch. WebRTC answers are still gated on encryption.
						const kind = initial.union.oneofKind
						const answer = kind === 'punchHoleSent'
							? initial.union.punchHoleSent.webrtcSdpAnswer
							: kind === 'relayResponse'
								? initial.union.relayResponse.webrtcSdpAnswer
								: ''
						if ((kind !== 'punchHoleSent' && kind !== 'localAddr' && kind !== 'relayResponse')
							|| answer) { socket.destroy(); return }
						core.handle(initial, endpoint); continue
					}
					if (secure) frame = handshake.open(frame)
					if (!frame.length) { socket.write(encodeFrame(new Uint8Array())); continue }
					core.handle(rv.RendezvousMessage.fromBinary(frame), endpoint)
				}
			} catch { socket.destroy() }
		})
		socket.on('error', () => socket.destroy())
		socket.on('close', () => sockets.delete(socket))
	})
	try {
		await bindUdp(udp, port)
		// Native hbbs opens the UDP nat-test/online socket on port-1. Without it
		// test_udp_uat() never gets an observed mapping and never starts UDP punch.
		await bindUdp(natUdp, port - 1)
	} catch (error) { udp.close(); natUdp.close(); throw error }
	try {
		await new Promise<void>((resolve, reject) => { tcp.once('error', reject); tcp.listen(port, host, () => { tcp.removeListener('error', reject); resolve() }) })
	} catch (error) { udp.close(); natUdp.close(); throw error }
	udp.on('error', error => console.error('native UDP error:', error.message))
	natUdp.on('error', error => console.error('native nat-test UDP error:', error.message))
	const cleanup = setInterval(() => core.cleanup(), 10_000)
	return { core, async close() {
		clearInterval(cleanup)
		for (const socket of sockets) socket.destroy()
		await Promise.all([
			new Promise<void>(resolve => tcp.close(() => resolve())),
			new Promise<void>(resolve => udp.close(() => resolve())),
			new Promise<void>(resolve => natUdp.close(() => resolve())),
		])
	} }
}

export async function nativeMain() {
	const dir = path.resolve('.native-lab/state')
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
	const filename = path.join(dir, 'native-sign.key')
	let secret: Uint8Array
	if (fs.existsSync(filename)) secret = new Uint8Array(fs.readFileSync(filename))
	else { secret = nacl.sign.keyPair().secretKey; fs.writeFileSync(filename, secret, { flag: 'wx', mode: 0o600 }) }
	const port = Number(process.env.RD_NATIVE_PORT ?? 22116)
	const host = process.env.RD_NATIVE_BIND ?? '127.0.0.1'
	const server = await startNative({ host, port, secret, relay: process.env.RD_NATIVE_RELAY ?? '' })
	console.log(JSON.stringify({ status: 'native-lab-ready', host, port, publicKey: server.core.publicKey,
		warning: 'Loopback protocol lab only. No production client settings were changed; no relay is configured unless RD_NATIVE_RELAY is set.' }))
	const timer = setTimeout(() => void server.close(), 300_000)
	const stop = () => { clearTimeout(timer); void server.close() }
	process.once('SIGINT', stop); process.once('SIGTERM', stop)
}
