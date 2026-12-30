import { env } from 'cloudflare:workers'
import { reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as rendezvous from '../src/rendezvous'

const RELAY_KEY = 'test-relay-key'

interface Client {
	socket: WebSocket
	next(): Promise<Uint8Array>
	closed: Promise<number>
}

function upgradeRequest(): Request {
	return new Request('https://relay.example.test/ws/id', {
		headers: {
			Connection: 'Upgrade',
			Upgrade: 'websocket',
			'Sec-WebSocket-Version': '13',
			'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
		},
	})
}

function hbbsStub(): DurableObjectStub {
	return env.HBBS.get(env.HBBS.idFromName('hbbs-webrtc'))
}

async function toBytes(data: unknown): Promise<Uint8Array> {
	if (typeof data === 'string') {
		return new TextEncoder().encode(data)
	}
	if (data instanceof Blob) {
		return new Uint8Array(await data.arrayBuffer())
	}
	return new Uint8Array(data as ArrayBuffer)
}

async function connect(stub: DurableObjectStub): Promise<Client> {
	const response = await stub.fetch(upgradeRequest())
	expect(response.status).toBe(101)
	const socket = response.webSocket as WebSocket
	socket.accept()

	const frames: Promise<Uint8Array>[] = []
	const waiters: ((frame: Promise<Uint8Array>) => void)[] = []
	socket.addEventListener('message', (event) => {
		const frame = toBytes(event.data)
		const waiter = waiters.shift()
		if (waiter) {
			waiter(frame)
		} else {
			frames.push(frame)
		}
	})
	const closed = new Promise<number>((resolve) => {
		socket.addEventListener('close', (event) => resolve(event.code))
	})

	return {
		socket,
		closed,
		next() {
			const frame = frames.shift()
			if (frame) {
				return frame
			}
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('timed out waiting for frame')), 2_000)
				waiters.push((value) => {
					clearTimeout(timer)
					value.then(resolve, reject)
				})
			})
		},
	}
}

function send(client: Client, union: rendezvous.RendezvousMessage['union']): void {
	client.socket.send(rendezvous.RendezvousMessage.toBinary({ union }))
}

async function receive(client: Client): Promise<rendezvous.RendezvousMessage['union']> {
	return rendezvous.RendezvousMessage.fromBinary(await client.next()).union
}

async function register(stub: DurableObjectStub, id: string): Promise<Client> {
	const client = await connect(stub)
	send(client, {
		oneofKind: 'registerPk',
		registerPk: rendezvous.RegisterPk.create({
			id,
			uuid: new TextEncoder().encode(`${id}-uuid`),
			pk: new Uint8Array(32).fill(7),
		}),
	})
	const reply = await receive(client)
	expect(reply.oneofKind).toBe('registerPkResponse')
	return client
}

/**
 * Rust's `AddrMangle::decode`, transcribed. The Worker hands out mangled
 * addresses that the clients decode themselves, and `client.rs` bails with
 * "Failed to connect via rendezvous server" when the decoded port is 0, so the
 * encoding has to survive a real decode.
 */
function decodeMangledAddr(bytes: Uint8Array): { ip: string; port: number } {
	const padded = new Uint8Array(16)
	padded.set(bytes.subarray(0, 16))
	let number = 0n
	for (let i = 15; i >= 0; i--) {
		number = (number << 8n) | BigInt(padded[i])
	}
	const tm = Number((number >> 17n) & 0xffff_ffffn)
	const ipNumber = Number((number >> 49n) - BigInt(tm)) >>> 0
	const port = (Number(number & 0xff_ffffn) - (tm & 0xffff)) & 0xffff
	const ip = [
		ipNumber & 0xff,
		(ipNumber >>> 8) & 0xff,
		(ipNumber >>> 16) & 0xff,
		(ipNumber >>> 24) & 0xff,
	].join('.')
	return { ip, port }
}

const OFFER = 'webrtc://eyJpY2VfcG9saWN5IjoiYWxsIn0='

/** Controller asks for a WebRTC punch and returns the `PunchHole` the target got. */
async function startWebrtcPunch(): Promise<{
	controller: Client
	target: Client
	punchHole: rendezvous.PunchHole
	routeAddr: Uint8Array
}> {
	const stub = hbbsStub()
	const target = await register(stub, 'device-a')
	const controller = await connect(stub)

	send(controller, {
		oneofKind: 'punchHoleRequest',
		punchHoleRequest: rendezvous.PunchHoleRequest.create({
			id: 'device-a',
			licenceKey: RELAY_KEY,
			natType: rendezvous.NatType.SYMMETRIC,
			forceRelay: true,
			webrtcSdpOffer: OFFER,
		}),
	})

	const forwarded = await receive(target)
	expect(forwarded.oneofKind).toBe('punchHole')
	if (forwarded.oneofKind !== 'punchHole') {
		throw new Error('expected punchHole')
	}
	return {
		controller,
		target,
		punchHole: forwarded.punchHole,
		routeAddr: forwarded.punchHole.socketAddr,
	}
}

afterEach(async () => {
	vi.restoreAllMocks()
	await reset()
})

describe('WebRTC hole punch signalling', () => {
	it('punch 后把 alarm 改到 signalling 上限，到期关闭 4008', async () => {
		const workerEnv = env as typeof env & { PUNCH_SIGNAL_TIMEOUT_MS?: string }
		const original = workerEnv.PUNCH_SIGNAL_TIMEOUT_MS
		Object.assign(workerEnv, { PUNCH_SIGNAL_TIMEOUT_MS: '15000' })
		try {
			const stub = hbbsStub()
			const { controller } = await startWebrtcPunch()

			// 注册时先按 PENDING_CONNECTION_TIMEOUT_MS 排的 alarm，punch 后必须改期，
			// 否则低于注册窗口的配置不会立即生效。
			const alarmAt = await runInDurableObject(stub, async (_instance, state) => state.storage.getAlarm())
			expect(alarmAt).not.toBeNull()
			const remaining = (alarmAt as number) - Date.now()
			expect(remaining).toBeGreaterThan(10_000)
			expect(remaining).toBeLessThanOrEqual(15_000)

			// 不真的等 15 秒：把 socket attachment 的 connectedAt 改到早已到期。
			await runInDurableObject(stub, async (_instance, state) => {
				for (const socket of state.getWebSockets()) {
					const meta = socket.deserializeAttachment() as { kind?: string; connectedAt?: number } | null
					if (meta?.kind === 'punch') {
						socket.serializeAttachment({ ...meta, connectedAt: Date.now() - 15_000 })
					}
				}
			})
			expect(await runDurableObjectAlarm(stub)).toBe(true)
			await expect(controller.closed).resolves.toBe(4008)
		} finally {
			Object.assign(workerEnv, { PUNCH_SIGNAL_TIMEOUT_MS: original })
		}
	})

	it('把 SDP offer 原样转给被控端，并给出可解码的路由地址', async () => {
		const { punchHole, routeAddr } = await startWebrtcPunch()

		expect(punchHole.webrtcSdpOffer).toBe(OFFER)
		// 裸主机名：客户端要拿它跟自己的 relay-server 做 check_port 比对。
		expect(punchHole.relayServer).toBe('relay.example.test')
		// 不能强制 relay：被控端据此判断 ICE 是否只能走 TURN，置位就凑不出直连。
		expect(punchHole.forceRelay).toBe(false)
		expect(punchHole.natType).toBe(rendezvous.NatType.SYMMETRIC)

		expect(routeAddr.length).toBeGreaterThan(0)
		expect(routeAddr.length).toBeLessThanOrEqual(16)
		const decoded = decodeMangledAddr(routeAddr)
		// 端口为 0 会被控制器判成失败。
		expect(decoded.port).toBeGreaterThan(0)
		expect(decoded.ip).toMatch(/^203\.0\.113\.\d+$/)
	})

	it('收到 SDP offer 时不立刻回控制器，等被控端答复', async () => {
		const { controller } = await startWebrtcPunch()
		// 控制器此刻应该还在等，不该收到任何应答帧。
		await expect(controller.next()).rejects.toThrow(/timed out/)
	})

	it('被控端的 RelayResponse 带着 answer 转成 PunchHoleResponse 回控制器', async () => {
		const { controller, target, routeAddr } = await startWebrtcPunch()
		const log = vi.spyOn(console, 'log').mockImplementation(() => {})

		const uuid = '11111111-2222-3333-4444-555555555555'
		send(target, {
			oneofKind: 'relayResponse',
			relayResponse: rendezvous.RelayResponse.create({
				socketAddr: routeAddr,
				uuid,
				relayServer: 'relay.example.test',
				version: '1.5.3',
				webrtcSdpAnswer: 'webrtc://YW5zd2Vy',
				union: { oneofKind: 'id', id: 'device-a' },
			}),
		})

		const reply = await receive(controller)
		// 必须用 PunchHoleResponse 而不是 RelayResponse：后者会把控制器送进
		// race_transports_prefer_webrtc，而那里 is_relayed() 常常把直连判成
		// relay，导致流量又回到 Worker 中转。
		expect(reply.oneofKind).toBe('punchHoleResponse')
		if (reply.oneofKind !== 'punchHoleResponse') {
			return
		}
		expect(reply.punchHoleResponse.webrtcSdpAnswer).toBe('webrtc://YW5zd2Vy')
		// 空 socket_addr 会被控制器当成失败，端口 0 也一样。
		expect(reply.punchHoleResponse.socketAddr.length).toBeGreaterThan(0)
		expect(decodeMangledAddr(reply.punchHoleResponse.socketAddr).port).toBeGreaterThan(0)
		expect(reply.punchHoleResponse.relayServer).toBe('relay.example.test')
		const answerEvent = log.mock.calls
			.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
			.find((event) => event.message === 'webrtc answer relayed')
		expect(answerEvent).toMatchObject({ delivered: true, answerBytes: 17 })
		expect(JSON.stringify(answerEvent)).not.toContain(uuid)
		// pk 是服务端签名（signature || IdPk），WebRTC 上的加密握手靠它验身份。
		expect(reply.punchHoleResponse.pk.length).toBeGreaterThan(64)
	})

	it('被控端没给 answer 时退回 RelayResponse，保住纯中转路径', async () => {
		const { controller, target, routeAddr } = await startWebrtcPunch()

		const uuid = '99999999-8888-7777-6666-555555555555'
		send(target, {
			oneofKind: 'relayResponse',
			relayResponse: rendezvous.RelayResponse.create({
				socketAddr: routeAddr,
				uuid,
				relayServer: 'relay.example.test',
				version: '1.5.3',
				union: { oneofKind: 'id', id: 'device-a' },
			}),
		})

		const reply = await receive(controller)
		expect(reply.oneofKind).toBe('relayResponse')
		if (reply.oneofKind !== 'relayResponse') {
			return
		}
		expect(reply.relayResponse.webrtcSdpAnswer).toBe('')
		expect(reply.relayResponse.socketAddr.length).toBe(0)
		expect(reply.relayResponse.uuid).toBe(uuid)
		expect(reply.relayResponse.union?.oneofKind).toBe('pk')
	})

	it('被控端走直连分支时用 PunchHoleSent 带回 answer', async () => {
		const { controller, target, routeAddr } = await startWebrtcPunch()

		send(target, {
			oneofKind: 'punchHoleSent',
			punchHoleSent: rendezvous.PunchHoleSent.create({
				socketAddr: routeAddr,
				id: 'device-a',
				relayServer: 'relay.example.test',
				version: '1.5.3',
				webrtcSdpAnswer: 'webrtc://ZGlyZWN0',
			}),
		})

		const reply = await receive(controller)
		expect(reply.oneofKind).toBe('punchHoleResponse')
		if (reply.oneofKind !== 'punchHoleResponse') {
			return
		}
		expect(reply.punchHoleResponse.webrtcSdpAnswer).toBe('webrtc://ZGlyZWN0')
		// 空 socket_addr 会被控制器当成失败。
		expect(reply.punchHoleResponse.socketAddr.length).toBeGreaterThan(0)
		expect(decodeMangledAddr(reply.punchHoleResponse.socketAddr).port).toBeGreaterThan(0)
		expect(reply.punchHoleResponse.pk.length).toBeGreaterThan(64)
	})

	it('控制器发的 ICE candidate 按 id 路由到被控端', async () => {
		const { controller, target } = await startWebrtcPunch()
		const log = vi.spyOn(console, 'log').mockImplementation(() => {})

		send(controller, {
			oneofKind: 'iceCandidate',
			iceCandidate: rendezvous.IceCandidate.create({
				id: 'device-a',
				sessionKey: 'AA:BB:CC',
				candidate: 'candidate:1 1 udp 2130706431 192.0.2.5 50000 typ host',
			}),
		})

		const forwarded = await receive(target)
		expect(forwarded.oneofKind).toBe('iceCandidate')
		if (forwarded.oneofKind === 'iceCandidate') {
			expect(forwarded.iceCandidate.sessionKey).toBe('AA:BB:CC')
			expect(forwarded.iceCandidate.candidate).toContain('192.0.2.5')
		}
		const entry = log.mock.calls
			.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
			.find((event) => event.message === 'ice candidate forwarded')
		expect(entry).toMatchObject({
			direction: 'controller-to-target',
			delivered: true,
			candidateType: 'host',
			candidateProtocol: 'udp',
		})
		expect(JSON.stringify(entry)).not.toContain('192.0.2.5')
	})

	it('被控端发的 ICE candidate 按 socket_addr 路由回控制器', async () => {
		const { controller, target, routeAddr } = await startWebrtcPunch()
		const log = vi.spyOn(console, 'log').mockImplementation(() => {})

		send(target, {
			oneofKind: 'iceCandidate',
			iceCandidate: rendezvous.IceCandidate.create({
				socketAddr: routeAddr,
				sessionKey: 'AA:BB:CC',
				candidate: 'candidate:2 1 udp 2130706431 203.0.113.9 40000 typ srflx',
			}),
		})

		const forwarded = await receive(controller)
		expect(forwarded.oneofKind).toBe('iceCandidate')
		if (forwarded.oneofKind === 'iceCandidate') {
			// session_key 必须原样保留：两端都用 offerer 的 DTLS 指纹做匹配键。
			expect(forwarded.iceCandidate.sessionKey).toBe('AA:BB:CC')
			expect(forwarded.iceCandidate.candidate).toContain('203.0.113.9')
		}
		const entry = log.mock.calls
			.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
			.find((event) => event.message === 'ice candidate forwarded')
		expect(entry).toMatchObject({
			direction: 'target-to-controller',
			delivered: true,
			candidateType: 'srflx',
			candidateProtocol: 'udp',
		})
		expect(JSON.stringify(entry)).not.toContain('203.0.113.9')
		log.mockRestore()
	})

	it('未知路由的 answer 不会被误转发', async () => {
		const stub = hbbsStub()
		await register(stub, 'device-a')
		const controller = await connect(stub)

		send(controller, {
			oneofKind: 'relayResponse',
			relayResponse: rendezvous.RelayResponse.create({
				// 普通 relay 握手用的随机 blob，不是 punch 路由。
				socketAddr: new Uint8Array(16).fill(9),
				uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
				webrtcSdpAnswer: 'webrtc://bGVhaw==',
			}),
		})

		await expect(controller.next()).rejects.toThrow(/timed out/)
	})
})

/**
 * IPv6 打洞是这套部署上唯一能成立的直连路径。
 *
 * 与 v4 的根本区别：v4 的 `socket_addr` 必须是**服务端观察到的**源地址，
 * 而 Cloudflare 终止了客户端连接，Worker 只能看到自己的边缘地址。v6 不一样 ——
 * 两端各自 mangle 自己绑定的公网 IPv6 地址，Worker 只负责原样转发。
 */
describe('IPv6 hole punch signalling', () => {
	/** 一个合法的 18 字节 v6 mangle：16 字节地址 + 2 字节小端端口。 */
	const V6_ADDR = (() => {
		const bytes = new Uint8Array(18)
		// 2001:db8::1
		bytes[0] = 0x20
		bytes[1] = 0x01
		bytes[2] = 0x0d
		bytes[3] = 0xb8
		bytes[15] = 0x01
		// 端口 21116 = 0x527C，小端
		bytes[16] = 0x7c
		bytes[17] = 0x52
		return bytes
	})()

	async function startIpv6Punch() {
		const stub = hbbsStub()
		const target = await register(stub, 'device-a')
		const controller = await connect(stub)

		send(controller, {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rendezvous.PunchHoleRequest.create({
				id: 'device-a',
				licenceKey: RELAY_KEY,
				natType: rendezvous.NatType.ASYMMETRIC,
				socketAddrV6: V6_ADDR,
			}),
		})

		const forwarded = await receive(target)
		expect(forwarded.oneofKind).toBe('punchHole')
		if (forwarded.oneofKind !== 'punchHole') {
			throw new Error('expected punchHole')
		}
		return { controller, target, punchHole: forwarded.punchHole }
	}

	it('把控制器自报的 IPv6 地址原样转给被控端', async () => {
		const { punchHole } = await startIpv6Punch()

		// 逐字节相同：这是客户端自己 bind 的地址，服务端不该做任何改写。
		expect(Array.from(punchHole.socketAddrV6)).toEqual(Array.from(V6_ADDR))
		// 不带 offer，所以不能走 WebRTC 那条分支。
		expect(punchHole.webrtcSdpOffer).toBe('')
		expect(punchHole.relayServer).toBe('relay.example.test')
	})

	it('路由地址仍然可解码且端口非 0', async () => {
		const { punchHole } = await startIpv6Punch()
		const decoded = decodeMangledAddr(punchHole.socketAddr)
		expect(decoded.port).toBeGreaterThan(0)
	})

	it('被控端用 PunchHoleSent 答复时，把它自己的 v6 地址回给控制器', async () => {
		const { controller, target, punchHole } = await startIpv6Punch()

		// 被控端的地址，与控制器那个不同。
		const targetV6 = new Uint8Array(18)
		targetV6[0] = 0x20
		targetV6[1] = 0x01
		targetV6[2] = 0x0d
		targetV6[3] = 0xb8
		targetV6[15] = 0x02
		targetV6[16] = 0x34
		targetV6[17] = 0x12

		send(target, {
			oneofKind: 'punchHoleSent',
			punchHoleSent: rendezvous.PunchHoleSent.create({
				socketAddr: punchHole.socketAddr,
				id: 'device-a',
				relayServer: 'relay.example.test',
				natType: rendezvous.NatType.ASYMMETRIC,
				socketAddrV6: targetV6,
			}),
		})

		const reply = await receive(controller)
		expect(reply.oneofKind).toBe('punchHoleResponse')
		if (reply.oneofKind !== 'punchHoleResponse') {
			return
		}
		// 没有这个字段，控制器就只拿到一个占位 v4 地址，v6 直连无从建立。
		expect(Array.from(reply.punchHoleResponse.socketAddrV6)).toEqual(Array.from(targetV6))
		expect(decodeMangledAddr(reply.punchHoleResponse.socketAddr).port).toBeGreaterThan(0)
		// pk 必须带签名，否则控制器无法验证被控端身份。
		expect(reply.punchHoleResponse.pk.length).toBeGreaterThan(64)
	})

	it('被控端走 relay 分支时，RelayResponse 里的 v6 地址也要转回去', async () => {
		const { controller, target, punchHole } = await startIpv6Punch()

		const targetV6 = new Uint8Array(18).fill(0xab)
		targetV6[16] = 0x7c
		targetV6[17] = 0x52

		send(target, {
			oneofKind: 'relayResponse',
			relayResponse: rendezvous.RelayResponse.create({
				socketAddr: punchHole.socketAddr,
				uuid: '12121212-3434-5656-7878-909090909090',
				relayServer: 'relay.example.test',
				version: '1.5.3',
				webrtcSdpAnswer: 'webrtc://YW5zd2Vy',
				socketAddrV6: targetV6,
				union: { oneofKind: 'id', id: 'device-a' },
			}),
		})

		const reply = await receive(controller)
		expect(reply.oneofKind).toBe('punchHoleResponse')
		if (reply.oneofKind !== 'punchHoleResponse') {
			return
		}
		expect(Array.from(reply.punchHoleResponse.socketAddrV6)).toEqual(Array.from(targetV6))
	})

	it('没有 v6 地址的请求仍走原来的中继路径', async () => {
		const stub = hbbsStub()
		await register(stub, 'device-a')
		const controller = await connect(stub)

		send(controller, {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rendezvous.PunchHoleRequest.create({
				id: 'device-a',
				licenceKey: RELAY_KEY,
			}),
		})

		// 纯中继路径会立刻拿到 RelayResponse，不需要等被控端。
		const reply = await receive(controller)
		expect(reply.oneofKind).toBe('relayResponse')
	})
})

describe('native punch request hardening', () => {
	it('rejects malformed v6 and port fields before forwarding', async () => {
		const stub = hbbsStub()
		await register(stub, 'device-a')
		const controller = await connect(stub)

		send(controller, {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rendezvous.PunchHoleRequest.create({
				id: 'device-a',
				licenceKey: RELAY_KEY,
				socketAddrV6: new Uint8Array(7),
			}),
		})
		let reply = await receive(controller)
		expect(reply.oneofKind).toBe('punchHoleResponse')
		if (reply.oneofKind === 'punchHoleResponse') {
			expect(reply.punchHoleResponse.failure)
				.toBe(rendezvous.PunchHoleResponse_Failure.OFFLINE)
			expect(reply.punchHoleResponse.otherFailure).toBe('invalid punch parameters')
		}

		send(controller, {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rendezvous.PunchHoleRequest.create({
				id: 'device-a',
				licenceKey: RELAY_KEY,
				udpPort: 70000,
			}),
		})
		reply = await receive(controller)
		expect(reply.oneofKind).toBe('punchHoleResponse')
		if (reply.oneofKind === 'punchHoleResponse') {
			expect(reply.punchHoleResponse.otherFailure).toBe('invalid punch parameters')
		}
	})

	it('brokers the native request_relay fallback with a target ticket', async () => {
		const stub = hbbsStub()
		const target = await register(stub, 'device-a')
		const controller = await connect(stub)
		const uuid = '11111111-2222-3333-4444-555555555555'

		send(controller, {
			oneofKind: 'requestRelay',
			requestRelay: rendezvous.RequestRelay.create({
				id: 'device-a',
				uuid,
				relayServer: 'relay.example.test',
				secure: false,
			}),
		})

		const reply = await receive(controller)
		expect(reply.oneofKind).toBe('relayResponse')
		if (reply.oneofKind !== 'relayResponse') return
		expect(reply.relayResponse.uuid).toBe(uuid)
		expect(reply.relayResponse.relayServer).toBe('relay.example.test')
		expect(reply.relayResponse.refuseReason).toBe('')
		// The controller gets a pk to verify the target; legacy mode keeps the
		// historical empty signature but the routing still has to be complete.
		expect(decodeMangledAddr(reply.relayResponse.socketAddr).port).toBeGreaterThan(0)

		const forwarded = await receive(target)
		expect(forwarded.oneofKind).toBe('requestRelay')
		if (forwarded.oneofKind === 'requestRelay') {
			expect(forwarded.requestRelay.uuid).toBe(uuid)
			expect(forwarded.requestRelay.id).toBe('device-a')
			// Native hbbs forwards the controller's `secure` verbatim. The
		// controller asked for false here; forcing true would leave the target
		// waiting for a PublicKey that never comes.
		expect(forwarded.requestRelay.secure).toBe(false)
			expect(decodeMangledAddr(forwarded.requestRelay.socketAddr).port).toBeGreaterThan(0)
		}
	})

	it('drops oversized ICE candidates', async () => {
		const stub = hbbsStub()
		await register(stub, 'device-a')
		const controller = await connect(stub)
		send(controller, {
			oneofKind: 'iceCandidate',
			iceCandidate: rendezvous.IceCandidate.create({
				id: 'device-a',
				candidate: 'x'.repeat(8193),
			}),
		})
		// No reply and no crash; the next legitimate frame still works.
		send(controller, {
			oneofKind: 'registerPeer',
			registerPeer: rendezvous.RegisterPeer.create({ id: 'device-a' }),
		})
		const reply = await receive(controller)
		expect(reply.oneofKind).toBe('registerPeerResponse')
	})
})
