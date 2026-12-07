import { Buffer } from 'node:buffer'
import nacl from 'tweetnacl'
import { describe, expect, it } from 'vitest'
import { NativeRendezvous, type Endpoint } from '../scripts/native-rendezvous'
import { encodeAddress } from '../scripts/native-wire'
import * as rv from '../src/rendezvous'

// Synthetic keys only. These tests never read state files or start native sockets.
const SIGNER = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x42))
const TARGET_ID = 'target-001'
const PEER_PK = new Uint8Array(32).fill(7)
const PEER_UUID = new TextEncoder().encode('native-device-uuid-001')
const RELAY = 'relay.native.example.test:21117'
const RELAY_UUID = '11111111-2222-4333-8444-555555555555'
const FINGERPRINT = `sha-256 ${Array<string>(32).fill('AB').join(':')}`
const OFFER = `webrtc://${Buffer.from(JSON.stringify({
	type: 'offer',
	ice_policy: 'all',
	sdp: `v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\na=fingerprint:${FINGERPRINT}\r\n`,
})).toString('base64')}`
const ANSWER = `webrtc://${Buffer.from(JSON.stringify({
	type: 'answer',
	sdp: `v=0\r\na=fingerprint:sha-256 ${Array<string>(32).fill('CD').join(':')}\r\n`,
})).toString('base64')}`
const CANDIDATE = JSON.stringify({
	candidate: 'candidate:1 1 udp 2130706431 192.0.2.33 52123 typ host',
	sdpMid: '0',
	sdpMLineIndex: 0,
})

type Union = rv.RendezvousMessage['union']
type MessageKind = Exclude<Union['oneofKind'], undefined>
type MockEndpoint = Endpoint & { outbox: Uint8Array[] }
let sequence = 0

function endpoint(address = '203.0.113.20', port = 52001, kind: Endpoint['kind'] = 'udp', secure = false): MockEndpoint {
	const outbox: Uint8Array[] = []
	return {
		key: `mock-${++sequence}`,
		address,
		port,
		kind,
		secure,
		outbox,
		send(message) { outbox.push(rv.RendezvousMessage.toBinary(message)) },
	}
}

function harness(allowedIds = new Set<string>()) {
	let clock = 1_700_000_000_000
	return {
		core: new NativeRendezvous(SIGNER.secretKey.slice(), RELAY, allowedIds, () => clock),
		target: endpoint(),
		controller: endpoint('198.51.100.10', 40123, 'tcp'),
		advance(ms: number) { clock += ms },
	}
}
type Harness = ReturnType<typeof harness>

/** Both directions cross the real generated protobuf boundary, not object-only mocks. */
function deliver(core: NativeRendezvous, to: Endpoint, union: Union): void {
	const message = rv.RendezvousMessage.create({ union })
	core.handle(rv.RendezvousMessage.fromBinary(rv.RendezvousMessage.toBinary(message)), to)
}

function take<K extends MessageKind>(from: MockEndpoint, kind: K): Extract<Union, { oneofKind: K }> {
	const bytes = from.outbox.shift()
	expect(bytes, `${from.key}: expected ${kind}`).toBeDefined()
	if (!bytes) throw new Error(`No ${kind} received at ${from.key}`)
	const union = rv.RendezvousMessage.fromBinary(bytes).union
	expect(union.oneofKind).toBe(kind)
	if (union.oneofKind !== kind) throw new Error(`Expected ${kind}, received ${union.oneofKind}`)
	return union as Extract<Union, { oneofKind: K }>
}

function register(h: Harness, at = h.target, id = TARGET_ID): void {
	deliver(h.core, at, { oneofKind: 'registerPk', registerPk: rv.RegisterPk.create({ id, uuid: PEER_UUID, pk: PEER_PK }) })
	const response = take(at, 'registerPkResponse').registerPkResponse
	expect(response.result).toBe(rv.RegisterPkResponse_Result.OK)
	expect(response.keepAlive).toBeGreaterThan(0)
}

function punch(h: Harness, overrides: Partial<rv.PunchHoleRequest> = {}): rv.PunchHole {
	deliver(h.core, h.controller, {
		oneofKind: 'punchHoleRequest',
		punchHoleRequest: rv.PunchHoleRequest.create({ id: TARGET_ID, licenceKey: h.core.publicKey, natType: rv.NatType.ASYMMETRIC, ...overrides }),
	})
	return take(h.target, 'punchHole').punchHole
}

function sent(h: Harness, route: Uint8Array, from: Endpoint, overrides: Partial<rv.PunchHoleSent> = {}): void {
	deliver(h.core, from, {
		oneofKind: 'punchHoleSent',
		punchHoleSent: rv.PunchHoleSent.create({ socketAddr: route, id: TARGET_ID, natType: rv.NatType.ASYMMETRIC, ...overrides }),
	})
}

function ice(h: Harness, from: Endpoint, overrides: Partial<rv.IceCandidate> = {}): void {
	deliver(h.core, from, {
		oneofKind: 'iceCandidate',
		iceCandidate: rv.IceCandidate.create({ sessionKey: FINGERPRINT, candidate: CANDIDATE, ...overrides }),
	})
}

function relayRequest(h: Harness, overrides: Partial<rv.RequestRelay> = {}): rv.RequestRelay {
	deliver(h.core, h.controller, {
		oneofKind: 'requestRelay',
		requestRelay: rv.RequestRelay.create({ id: TARGET_ID, uuid: RELAY_UUID, licenceKey: h.core.publicKey, secure: true, ...overrides }),
	})
	return take(h.target, 'requestRelay').requestRelay
}

function relayResponse(h: Harness, from: Endpoint, route: Uint8Array, overrides: Partial<rv.RelayResponse> = {}): void {
	deliver(h.core, from, {
		oneofKind: 'relayResponse',
		relayResponse: rv.RelayResponse.create({ socketAddr: route, union: { oneofKind: 'id', id: TARGET_ID }, ...overrides }),
	})
}

/** Independent transcription of Rust AddrMangle::decode for observed IPv4 addresses. */
function rustIpv4(bytes: Uint8Array): { address: string; port: number } {
	expect(bytes.length).toBeGreaterThan(0)
	expect(bytes.length).toBeLessThanOrEqual(16)
	const padded = new Uint8Array(16)
	padded.set(bytes)
	let value = 0n
	for (let i = 15; i >= 0; i--) value = (value << 8n) | BigInt(padded[i])
	const tm = (value >> 17n) & 0xffff_ffffn
	const ip = Number((value >> 49n) - tm) >>> 0
	return {
		address: [ip & 255, (ip >>> 8) & 255, (ip >>> 16) & 255, (ip >>> 24) & 255].join('.'),
		port: Number(((value & 0xff_ffffn) - (tm & 0xffffn)) & 0xffffn),
	}
}

function ipv6(last: number, port: number): Uint8Array {
	const bytes = new Uint8Array(18)
	bytes.set([0x20, 0x01, 0x0d, 0xb8])
	bytes[15] = last
	bytes[16] = port & 255
	bytes[17] = port >>> 8
	return bytes
}

function assertSignedPeer(signed: Uint8Array, id = TARGET_ID, pk = PEER_PK): void {
	const opened = nacl.sign.open(signed, SIGNER.publicKey)
	expect(opened, 'server must sign the protobuf IdPk, not pass through an unsigned key').not.toBeNull()
	if (!opened) throw new Error('Invalid signed peer identity')
	const identity = rv.IdPk.fromBinary(opened)
	expect(identity.id).toBe(id)
	expect(identity.pk).toEqual(pk)
}

describe('native rendezvous registration and heartbeat', () => {
	it('derives the advertised key from the isolated test signer and rejects short secrets', () => {
		expect(harness().core.publicKey).toBe(Buffer.from(SIGNER.publicKey).toString('base64'))
		expect(() => new NativeRendezvous(new Uint8Array(32), RELAY)).toThrow(/64/)
	})

	it('registers a real protobuf UUID/pk and returns a positive heartbeat interval', () => {
		const h = harness()
		register(h)
		expect(h.core.stats()).toEqual({ peers: 1, routes: 0, iceRoutes: 0 })
		expect(h.target.outbox).toHaveLength(0)
	})

	it.each([
		{ name: 'UUID', uuid: new Uint8Array(24).fill(9), pk: PEER_PK },
		{ name: 'pk', uuid: PEER_UUID, pk: new Uint8Array(32).fill(8) },
		{ name: 'UUID and pk', uuid: new Uint8Array(24).fill(9), pk: new Uint8Array(32).fill(8) },
	])('rejects a conflicting $name without replacing the registered endpoint', ({ uuid, pk }) => {
		const h = harness()
		register(h)
		const impostor = endpoint('192.0.2.99', 55555)
		deliver(h.core, impostor, { oneofKind: 'registerPk', registerPk: rv.RegisterPk.create({ id: TARGET_ID, uuid, pk }) })
		expect(take(impostor, 'registerPkResponse').registerPkResponse.result).toBe(rv.RegisterPkResponse_Result.UUID_MISMATCH)
		punch(h)
		expect(impostor.outbox).toHaveLength(0)
		expect(h.core.stats().peers).toBe(1)
	})

	it('allows the same UUID and pk to re-register at a new observed source port', () => {
		const h = harness()
		register(h)
		const old = h.target
		h.target = endpoint(old.address, 59001)
		register(h)
		punch(h)
		expect(old.outbox).toHaveLength(0)
		expect(h.core.stats().peers).toBe(1)
	})

	it.each([
		{ name: 'short pk', patch: { pk: new Uint8Array(31) } },
		{ name: 'long pk', patch: { pk: new Uint8Array(33) } },
		{ name: 'short UUID', patch: { uuid: new Uint8Array(7) } },
		{ name: 'long UUID', patch: { uuid: new Uint8Array(129) } },
		{ name: 'path-like ID', patch: { id: 'target/001' } },
		{ name: 'short ID', patch: { id: 'abc' } },
	])('does not store an invalid $name', ({ patch }) => {
		const h = harness()
		deliver(h.core, h.target, { oneofKind: 'registerPk', registerPk: rv.RegisterPk.create({ id: TARGET_ID, uuid: PEER_UUID, pk: PEER_PK, ...patch }) })
		expect(h.target.outbox).toHaveLength(0)
		expect(h.core.stats().peers).toBe(0)
	})

	it('enforces the optional ID allow-list for registration and heartbeat', () => {
		const h = harness(new Set([TARGET_ID]))
		deliver(h.core, h.target, { oneofKind: 'registerPk', registerPk: rv.RegisterPk.create({ id: 'other-001', uuid: PEER_UUID, pk: PEER_PK }) })
		deliver(h.core, h.target, { oneofKind: 'registerPeer', registerPeer: rv.RegisterPeer.create({ id: 'other-001' }) })
		expect(h.target.outbox).toHaveLength(0)
		register(h)
	})

	it('asks unknown heartbeat senders for their public key without registering them', () => {
		const h = harness()
		deliver(h.core, h.target, { oneofKind: 'registerPeer', registerPeer: rv.RegisterPeer.create({ id: TARGET_ID, serial: 17 }) })
		expect(take(h.target, 'registerPeerResponse').registerPeerResponse.requestPk).toBe(true)
		expect(h.core.stats().peers).toBe(0)
	})

	it('refreshes a trusted heartbeat endpoint/TTL, including IPv4-mapped source normalization', () => {
		const h = harness()
		register(h)
		const old = h.target
		h.target = endpoint(`::ffff:${old.address}`, 60001)
		h.advance(89_000)
		deliver(h.core, h.target, { oneofKind: 'registerPeer', registerPeer: rv.RegisterPeer.create({ id: TARGET_ID }) })
		expect(take(h.target, 'registerPeerResponse').registerPeerResponse.requestPk).toBe(false)
		h.advance(1_001)
		h.core.cleanup()
		expect(h.core.stats().peers).toBe(1)
		punch(h)
		expect(old.outbox).toHaveLength(0)
	})

	it('does not let a heartbeat from another address steal or refresh a registration', () => {
		const h = harness()
		register(h)
		h.advance(89_000)
		const impostor = endpoint('192.0.2.99', 60001)
		deliver(h.core, impostor, { oneofKind: 'registerPeer', registerPeer: rv.RegisterPeer.create({ id: TARGET_ID }) })
		expect(take(impostor, 'registerPeerResponse').registerPeerResponse.requestPk).toBe(true)
		punch(h)
		expect(impostor.outbox).toHaveLength(0)
		h.advance(1_000)
		h.core.cleanup()
		expect(h.core.stats().peers).toBe(0)
	})
})

describe('native UDP/TCP NAT and punch routing', () => {
	it.each([21116, 51337, 64001])('answers UDP TestNat with observed source port %i', (port) => {
		const h = harness()
		const probe = endpoint('192.0.2.55', port)
		deliver(h.core, probe, { oneofKind: 'testNatRequest', testNatRequest: rv.TestNatRequest.create({ serial: 123456 }) })
		expect(take(probe, 'testNatResponse').testNatResponse.port).toBe(port)
		expect(h.core.stats()).toEqual({ peers: 0, routes: 0, iceRoutes: 0 })
	})

	it.each([false, true])('forwards observed TCP source, udpPort, NAT/UPnP and forceRelay=%s unchanged', (forceRelay) => {
		const h = harness()
		register(h)
		const forwarded = punch(h, { udpPort: 62222, forceRelay, natType: rv.NatType.SYMMETRIC, upnpPort: 53333 })
		expect(rustIpv4(forwarded.socketAddr)).toEqual({ address: h.controller.address, port: h.controller.port })
		expect(forwarded.udpPort).toBe(62222)
		expect(forwarded.forceRelay).toBe(forceRelay)
		expect(forwarded.natType).toBe(rv.NatType.SYMMETRIC)
		expect(forwarded.upnpPort).toBe(53333)
		expect(forwarded.relayServer).toBe(RELAY)
		expect(h.controller.outbox).toHaveLength(0)
	})

	it('does not accept a UDP PunchHoleRequest or create a reflection route', () => {
		const h = harness()
		register(h)
		const udpController = endpoint(h.controller.address, 44444)
		deliver(h.core, udpController, { oneofKind: 'punchHoleRequest', punchHoleRequest: rv.PunchHoleRequest.create({ id: TARGET_ID, licenceKey: h.core.publicKey }) })
		expect(udpController.outbox).toHaveLength(0)
		expect(h.target.outbox).toHaveLength(0)
		expect(h.core.stats().routes).toBe(0)
	})

	it.each(['', 'wrong-server-public-key'])('rejects the mismatched rendezvous licence key %j', (licenceKey) => {
		const h = harness()
		register(h)
		deliver(h.core, h.controller, { oneofKind: 'punchHoleRequest', punchHoleRequest: rv.PunchHoleRequest.create({ id: TARGET_ID, licenceKey }) })
		expect(take(h.controller, 'punchHoleResponse').punchHoleResponse.otherFailure).toMatch(/key mismatch/i)
		expect(h.target.outbox).toHaveLength(0)
		expect(h.core.stats().routes).toBe(0)
	})

	it.each([
		{ udpPort: -1 }, { udpPort: 65536 }, { socketAddrV6: new Uint8Array(17) }, { socketAddrV6: new Uint8Array(19) },
	])('rejects invalid punch endpoint fields %#', (patch) => {
		const h = harness()
		register(h)
		deliver(h.core, h.controller, { oneofKind: 'punchHoleRequest', punchHoleRequest: rv.PunchHoleRequest.create({ id: TARGET_ID, licenceKey: h.core.publicKey, ...patch }) })
		expect(h.target.outbox).toHaveLength(0)
		expect(h.core.stats().routes).toBe(0)
	})

	it('returns the actual UDP PunchHoleSent source port with isUdp=true and a verifiable peer pk', () => {
		const h = harness()
		register(h)
		const forwarded = punch(h, { udpPort: 62222 })
		const answerSocket = endpoint(h.target.address, 61345)
		sent(h, forwarded.socketAddr, answerSocket, { upnpPort: 53333, relayServer: 'untrusted-packet-relay.example.test' })
		const response = take(h.controller, 'punchHoleResponse').punchHoleResponse
		expect(rustIpv4(response.socketAddr)).toEqual({ address: answerSocket.address, port: answerSocket.port })
		expect(response.isUdp).toBe(true)
		expect(response.union).toEqual({ oneofKind: 'natType', natType: rv.NatType.ASYMMETRIC })
		expect(response.upnpPort).toBe(53333)
		expect(response.relayServer).toBe(RELAY)
		assertSignedPeer(response.pk)
		expect(answerSocket.outbox).toHaveLength(0)
		expect(h.target.outbox).toHaveLength(0)
		sent(h, forwarded.socketAddr, answerSocket)
		expect(h.controller.outbox).toHaveLength(0)
	})

	it('returns the actual dedicated TCP punch source with isUdp=false', () => {
		const h = harness()
		register(h)
		const forwarded = punch(h)
		const answerSocket = endpoint(`::ffff:${h.target.address}`, 61234, 'tcp')
		sent(h, forwarded.socketAddr, answerSocket)
		const response = take(h.controller, 'punchHoleResponse').punchHoleResponse
		expect(response.isUdp).toBe(false)
		expect(rustIpv4(response.socketAddr)).toEqual({ address: h.target.address, port: answerSocket.port })
		assertSignedPeer(response.pk)
	})

	it.each(['unknown token', 'wrong target id', 'wrong source address'])('drops %s without reflecting a packet or consuming the legitimate route', (attack) => {
		const h = harness()
		register(h)
		const forwarded = punch(h)
		const victim = endpoint('192.0.2.200', 42424)
		const from = attack === 'wrong source address' ? victim : endpoint(h.target.address, 61345)
		sent(h, attack === 'unknown token' ? encodeAddress(victim.address, victim.port) : forwarded.socketAddr, from,
			attack === 'wrong target id' ? { id: 'other-001' } : {})
		expect(h.controller.outbox).toHaveLength(0)
		expect(h.target.outbox).toHaveLength(0)
		expect(victim.outbox).toHaveLength(0)
		expect(from.outbox).toHaveLength(0)
		sent(h, forwarded.socketAddr, endpoint(h.target.address, 61346))
		expect(take(h.controller, 'punchHoleResponse').punchHoleResponse.isUdp).toBe(true)
	})

	it('ignores unsolicited PunchHoleSent even when its packet names another address', () => {
		const h = harness()
		register(h)
		const source = endpoint(h.target.address, 61345)
		sent(h, encodeAddress('192.0.2.200', 42424), source)
		expect(source.outbox).toHaveLength(0)
		expect(h.controller.outbox).toHaveLength(0)
		expect(h.target.outbox).toHaveLength(0)
		expect(h.core.stats().routes).toBe(0)
	})

	it('passes each peer-provided IPv6 socket address through without rewriting it', () => {
		const h = harness()
		register(h)
		const controllerV6 = ipv6(1, 62222)
		const targetV6 = ipv6(2, 63333)
		const forwarded = punch(h, { socketAddrV6: controllerV6 })
		expect(forwarded.socketAddrV6).toEqual(controllerV6)
		sent(h, forwarded.socketAddr, endpoint(h.target.address, 61345), { socketAddrV6: targetV6 })
		const response = take(h.controller, 'punchHoleResponse').punchHoleResponse
		expect(response.socketAddrV6).toEqual(targetV6)
		expect(rustIpv4(response.socketAddr).port).toBe(61345)
	})

	it('encodes real IPv6 source endpoints as 16 octets plus little-endian source port', () => {
		const h = harness()
		h.target = endpoint('2001:db8::20', 52001)
		h.controller = endpoint('2001:db8::10', 40123, 'tcp')
		register(h)
		const forwarded = punch(h)
		expect(forwarded.socketAddr).toEqual(ipv6(0x10, h.controller.port))
		const answer = endpoint(h.target.address, 61345)
		sent(h, forwarded.socketAddr, answer)
		expect(take(h.controller, 'punchHoleResponse').punchHoleResponse.socketAddr).toEqual(ipv6(0x20, answer.port))
	})

	it('returns an authenticated TCP LocalAddr as a local punch result', () => {
		const h = harness()
		register(h)
		const forwarded = punch(h)
		const localAddr = encodeAddress('192.168.1.22', 21118)
		deliver(h.core, endpoint(h.target.address, 61345, 'tcp'), {
			oneofKind: 'localAddr', localAddr: rv.LocalAddr.create({ id: TARGET_ID, socketAddr: forwarded.socketAddr, localAddr, socketAddrV6: ipv6(2, 21118) }),
		})
		const response = take(h.controller, 'punchHoleResponse').punchHoleResponse
		expect(response.socketAddr).toEqual(localAddr)
		expect(response.union).toEqual({ oneofKind: 'isLocal', isLocal: true })
		expect(response.isUdp).toBe(false)
		assertSignedPeer(response.pk)
	})
})

describe('native WebRTC SDP and encrypted trickle ICE', () => {
	function startWebrtc() {
		const h = harness()
		register(h)
		h.controller.secure = true
		const forwarded = punch(h, { webrtcSdpOffer: OFFER, forceRelay: true })
		return { h, forwarded }
	}

	it('passes a KX-protected offer and forceRelay policy through, without inventing success', () => {
		const { h, forwarded } = startWebrtc()
		expect(forwarded.webrtcSdpOffer).toBe(OFFER)
		expect(forwarded.forceRelay).toBe(true)
		expect(rustIpv4(forwarded.socketAddr)).toEqual({ address: h.controller.address, port: h.controller.port })
		expect(h.controller.outbox).toHaveLength(0)
		expect(h.core.stats()).toEqual({ peers: 1, routes: 1, iceRoutes: 1 })
	})

	it('requires encrypted KX for an offer even when the licence key matches', () => {
		const h = harness()
		register(h)
		deliver(h.core, h.controller, { oneofKind: 'punchHoleRequest', punchHoleRequest: rv.PunchHoleRequest.create({ id: TARGET_ID, licenceKey: h.core.publicKey, webrtcSdpOffer: OFFER }) })
		expect(take(h.controller, 'punchHoleResponse').punchHoleResponse.otherFailure).toMatch(/encrypted KX/i)
		expect(h.target.outbox).toHaveLength(0)
		expect(h.core.stats().routes).toBe(0)
	})

	it('accepts a protected answer on a separate target TCP connection', () => {
		const { h, forwarded } = startWebrtc()
		const answer = endpoint(h.target.address, 61345, 'tcp', true)
		sent(h, forwarded.socketAddr, answer, { webrtcSdpAnswer: ANSWER, socketAddrV6: ipv6(2, 21118) })
		const response = take(h.controller, 'punchHoleResponse').punchHoleResponse
		expect(response.webrtcSdpAnswer).toBe(ANSWER)
		expect(response.isUdp).toBe(false)
		expect(response.socketAddrV6).toEqual(ipv6(2, 21118))
		assertSignedPeer(response.pk)
	})

	it.each(['tcp', 'udp'] as const)('rejects an unencrypted %s WebRTC answer without consuming the route', (kind) => {
		const { h, forwarded } = startWebrtc()
		sent(h, forwarded.socketAddr, endpoint(h.target.address, 61345, kind), { webrtcSdpAnswer: ANSWER })
		expect(h.controller.outbox).toHaveLength(0)
		sent(h, forwarded.socketAddr, endpoint(h.target.address, 61346, 'tcp', true), { webrtcSdpAnswer: ANSWER })
		expect(take(h.controller, 'punchHoleResponse').punchHoleResponse.webrtcSdpAnswer).toBe(ANSWER)
	})

	it('sends controller ICE to the target UDP registration, not the answer/send-only TCP socket', () => {
		const { h, forwarded } = startWebrtc()
		const targetAnswer = endpoint(h.target.address, 61345, 'tcp', true)
		const targetIce = endpoint(h.target.address, 61346, 'tcp', true)
		sent(h, forwarded.socketAddr, targetAnswer, { webrtcSdpAnswer: ANSWER })
		take(h.controller, 'punchHoleResponse')
		// rendezvous_mediator.rs:988 omits id and returns the original socket_addr.
		ice(h, targetIce, { socketAddr: forwarded.socketAddr })
		expect(take(h.controller, 'iceCandidate').iceCandidate.id).toBe('')
		ice(h, h.controller, { id: TARGET_ID })
		const received = take(h.target, 'iceCandidate').iceCandidate
		expect(received.id).toBe(TARGET_ID)
		expect(received.sessionKey).toBe(FINGERPRINT)
		expect(received.candidate).toBe(CANDIDATE)
		expect(h.target.kind).toBe('udp')
		expect(targetAnswer.outbox).toHaveLength(0)
		expect(targetIce.outbox).toHaveLength(0)
	})

	it('associates id-less target ICE by socketAddr on its dedicated encrypted TCP socket', () => {
		const { h, forwarded } = startWebrtc()
		const targetIce = endpoint(`::ffff:${h.target.address}`, 61346, 'tcp', true)
		ice(h, targetIce, { socketAddr: forwarded.socketAddr })
		const received = take(h.controller, 'iceCandidate').iceCandidate
		expect(received.id).toBe('')
		expect(received.socketAddr).toEqual(forwarded.socketAddr)
		expect(received.sessionKey).toBe(FINGERPRINT)
		expect(received.candidate).toBe(CANDIDATE)
		expect(h.target.outbox).toHaveLength(0)
	})

	it.each(['id only', 'wrong token', 'wrong session', 'wrong source'])('does not route target ICE with %s', (attack) => {
		const { h, forwarded } = startWebrtc()
		const source = endpoint(attack === 'wrong source' ? '192.0.2.99' : h.target.address, 61346, 'tcp', true)
		ice(h, source, {
			id: TARGET_ID,
			socketAddr: attack === 'id only' ? new Uint8Array() : attack === 'wrong token' ? encodeAddress('192.0.2.99', 44444) : forwarded.socketAddr,
			sessionKey: attack === 'wrong session' ? 'unknown-fingerprint' : FINGERPRINT,
		})
		expect(h.controller.outbox).toHaveLength(0)
		expect(h.target.outbox).toHaveLength(0)
		expect(source.outbox).toHaveLength(0)
		ice(h, endpoint(h.target.address, 61347, 'tcp', true), { socketAddr: forwarded.socketAddr })
		expect(take(h.controller, 'iceCandidate').iceCandidate.candidate).toBe(CANDIDATE)
	})

	it.each(['plaintext controller', 'plaintext target', 'UDP target'])('rejects ICE from a %s', (mode) => {
		const { h, forwarded } = startWebrtc()
		const source = mode === 'plaintext controller' ? h.controller : endpoint(h.target.address, 61346, mode === 'UDP target' ? 'udp' : 'tcp')
		source.secure = false
		ice(h, source, { id: TARGET_ID, socketAddr: forwarded.socketAddr })
		expect(h.controller.outbox).toHaveLength(0)
		expect(h.target.outbox).toHaveLength(0)
	})

	it('does not let a duplicate offer fingerprint replace another active controller route', () => {
		const { h, forwarded } = startWebrtc()
		const first = h.controller
		h.controller = endpoint(first.address, 40124, 'tcp', true)
		deliver(h.core, h.controller, { oneofKind: 'punchHoleRequest', punchHoleRequest: rv.PunchHoleRequest.create({ id: TARGET_ID, licenceKey: h.core.publicKey, webrtcSdpOffer: OFFER }) })
		expect(take(h.controller, 'punchHoleResponse').punchHoleResponse.otherFailure).toMatch(/duplicate/i)
		expect(h.target.outbox).toHaveLength(0)
		ice(h, endpoint(h.target.address, 61346, 'tcp', true), { socketAddr: forwarded.socketAddr })
		expect(take(first, 'iceCandidate').iceCandidate.sessionKey).toBe(FINGERPRINT)
		expect(h.controller.outbox).toHaveLength(0)
		expect(h.core.stats().routes).toBe(1)
	})

	it('limits trickled ICE per session independently of one-second source-IP bursts', () => {
		const { h } = startWebrtc()
		for (let i = 0; i < 256; i++) {
			if (i % 64 === 0) h.advance(1_000)
			ice(h, h.controller, { id: TARGET_ID })
		}
		expect(h.target.outbox).toHaveLength(256)
		h.target.outbox.length = 0
		ice(h, h.controller, { id: TARGET_ID })
		expect(h.target.outbox).toHaveLength(0)
	})
})

describe('native relay requests and signed responses', () => {
	it('forwards the request UUID/security flags but replaces a packet-supplied route/relay with observed/configured values', () => {
		const h = harness()
		register(h)
		const forwarded = relayRequest(h, { socketAddr: encodeAddress('192.0.2.200', 42424), relayServer: 'packet-selected.example.test', connType: rv.ConnType.FILE_TRANSFER })
		expect(forwarded.uuid).toBe(RELAY_UUID)
		expect(forwarded.id).toBe(TARGET_ID)
		expect(forwarded.secure).toBe(true)
		expect(forwarded.connType).toBe(rv.ConnType.FILE_TRANSFER)
		expect(forwarded.relayServer).toBe(RELAY)
		expect(rustIpv4(forwarded.socketAddr)).toEqual({ address: h.controller.address, port: h.controller.port })
		expect(h.controller.outbox).toHaveLength(0)
	})

	it('replaces a target id in RelayResponse with a verifiable signed pk and preserves native answer fields', () => {
		const h = harness()
		register(h)
		const forwarded = punch(h, { forceRelay: true })
		const source = endpoint(h.target.address, 61345, 'tcp', true)
		relayResponse(h, source, forwarded.socketAddr, { uuid: RELAY_UUID, relayServer: 'packet-selected.example.test', version: '1.5.3', socketAddrV6: ipv6(2, 21118), upnpPort: 53333, webrtcSdpAnswer: ANSWER })
		const response = take(h.controller, 'relayResponse').relayResponse
		expect(response.uuid).toBe(RELAY_UUID)
		expect(response.relayServer).toBe(RELAY)
		expect(response.version).toBe('1.5.3')
		expect(response.socketAddrV6).toEqual(ipv6(2, 21118))
		expect(response.upnpPort).toBe(53333)
		expect(response.webrtcSdpAnswer).toBe(ANSWER)
		expect(response.union.oneofKind).toBe('pk')
		if (response.union.oneofKind !== 'pk') throw new Error('Expected signed relay pk')
		assertSignedPeer(response.union.pk)
		expect(source.outbox).toHaveLength(0)
		relayResponse(h, source, forwarded.socketAddr, { uuid: RELAY_UUID })
		expect(h.controller.outbox).toHaveLength(0)
	})

	it('accepts the native RequestRelay acknowledgement with empty id/UUID/relay fields by its saved route', () => {
		const h = harness()
		register(h)
		const forwarded = relayRequest(h)
		// create_relay(initiate=false), rendezvous_mediator.rs:726-789: only
		// socket_addr/version are set; id, uuid and relay_server remain empty.
		relayResponse(h, endpoint(h.target.address, 61345, 'tcp'), forwarded.socketAddr, { union: { oneofKind: undefined }, version: '1.5.3' })
		const response = take(h.controller, 'relayResponse').relayResponse
		expect(response.relayServer).toBe(RELAY)
		expect(response.union.oneofKind).toBe('pk')
		if (response.union.oneofKind !== 'pk') throw new Error('Native relay acknowledgement lost its signed identity')
		assertSignedPeer(response.union.pk)
	})

	it.each(['wrong source', 'wrong id', 'untrusted pk', 'UDP'])('rejects a relay response with %s without consuming the saved route', (attack) => {
		const h = harness()
		register(h)
		const forwarded = relayRequest(h)
		const source = endpoint(attack === 'wrong source' ? '192.0.2.99' : h.target.address, 61345, attack === 'UDP' ? 'udp' : 'tcp')
		relayResponse(h, source, forwarded.socketAddr, attack === 'wrong id' ? { union: { oneofKind: 'id', id: 'other-001' } } : attack === 'untrusted pk' ? { union: { oneofKind: 'pk', pk: new Uint8Array(32).fill(9) } } : {})
		expect(h.controller.outbox).toHaveLength(0)
		expect(source.outbox).toHaveLength(0)
		relayResponse(h, endpoint(h.target.address, 61346, 'tcp'), forwarded.socketAddr)
		const response = take(h.controller, 'relayResponse').relayResponse
		expect(response.union.oneofKind).toBe('pk')
	})

	it.each(['wrong key', 'malformed UUID', 'UDP'])('does not forward a relay request with %s', (attack) => {
		const h = harness()
		register(h)
		if (attack === 'UDP') h.controller.kind = 'udp'
		deliver(h.core, h.controller, {
			oneofKind: 'requestRelay', requestRelay: rv.RequestRelay.create({ id: TARGET_ID, uuid: attack === 'malformed UUID' ? 'not-a-uuid' : RELAY_UUID, licenceKey: attack === 'wrong key' ? 'wrong' : h.core.publicKey }),
		})
		expect(h.target.outbox).toHaveLength(0)
		expect(h.core.stats().routes).toBe(0)
	})
})

describe('native rendezvous expiry and rate bounds', () => {
	it('treats peers as offline at the TTL boundary before cleanup and removes them during cleanup', () => {
		const h = harness()
		register(h)
		h.advance(90_000)
		deliver(h.core, h.controller, { oneofKind: 'onlineRequest', onlineRequest: rv.OnlineRequest.create({ peers: [TARGET_ID, 'missing-001'] }) })
		expect(take(h.controller, 'onlineResponse').onlineResponse.states).toEqual(new Uint8Array([0]))
		deliver(h.core, h.controller, { oneofKind: 'punchHoleRequest', punchHoleRequest: rv.PunchHoleRequest.create({ id: TARGET_ID, licenceKey: h.core.publicKey }) })
		expect(take(h.controller, 'punchHoleResponse').punchHoleResponse.otherFailure).toMatch(/offline/i)
		expect(h.target.outbox).toHaveLength(0)
		h.core.cleanup()
		expect(h.core.stats()).toEqual({ peers: 0, routes: 0, iceRoutes: 0 })
	})

	it('packs live online states across byte boundaries using native MSB-first order', () => {
		const h = harness()
		register(h)
		const ids = Array.from({ length: 10 }, (_, i) => i === 0 || i === 7 || i === 8 ? TARGET_ID : `missing-${i}`)
		deliver(h.core, h.controller, { oneofKind: 'onlineRequest', onlineRequest: rv.OnlineRequest.create({ peers: ids }) })
		expect(take(h.controller, 'onlineResponse').onlineResponse.states).toEqual(new Uint8Array([0x81, 0x80]))
	})

	it('expires punch routes at 60 seconds without routing a late UDP answer', () => {
		const h = harness()
		register(h)
		const forwarded = punch(h)
		h.advance(60_000)
		sent(h, forwarded.socketAddr, endpoint(h.target.address, 61345))
		expect(h.controller.outbox).toHaveLength(0)
		h.core.cleanup()
		expect(h.core.stats()).toEqual({ peers: 1, routes: 0, iceRoutes: 0 })
	})

	it('expires ICE routes together with their punch route and never routes late ICE', () => {
		const h = harness()
		register(h)
		h.controller.secure = true
		const forwarded = punch(h, { webrtcSdpOffer: OFFER })
		h.advance(60_000)
		ice(h, h.controller, { id: TARGET_ID })
		ice(h, endpoint(h.target.address, 61346, 'tcp', true), { socketAddr: forwarded.socketAddr })
		expect(h.controller.outbox).toHaveLength(0)
		expect(h.target.outbox).toHaveLength(0)
		h.core.cleanup()
		expect(h.core.stats()).toEqual({ peers: 1, routes: 0, iceRoutes: 0 })
	})

	it('rate-limits 120 messages per normalized source IP, not per ephemeral source port, and resets at one second', () => {
		const h = harness()
		const source = endpoint('192.0.2.55', 50123)
		const probe = { oneofKind: 'testNatRequest' as const, testNatRequest: rv.TestNatRequest.create() }
		for (let i = 0; i < 120; i++) deliver(h.core, source, probe)
		expect(source.outbox).toHaveLength(120)
		source.outbox.length = 0
		const mapped = endpoint('::ffff:192.0.2.55', 50124)
		deliver(h.core, mapped, probe)
		expect(mapped.outbox).toHaveLength(0)
		h.advance(999)
		deliver(h.core, source, probe)
		expect(source.outbox).toHaveLength(0)
		const independent = endpoint('192.0.2.56', 50123)
		deliver(h.core, independent, probe)
		expect(take(independent, 'testNatResponse').testNatResponse.port).toBe(independent.port)
		h.advance(1)
		deliver(h.core, mapped, probe)
		expect(take(mapped, 'testNatResponse').testNatResponse.port).toBe(mapped.port)
	})
})
