import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, describe, expect, it } from 'vitest'
import * as rendezvous from '../src/rendezvous'
import { RELAY_DO_NAME } from '../src/protocol-utils'

const RELAY_KEY = 'test-relay-key'

function upgradeRequest(path = '/ws/relay'): Request {
	return new Request(`https://relay.example.test${path}`, {
		headers: {
			Connection: 'Upgrade',
			Upgrade: 'websocket',
			'Sec-WebSocket-Version': '13',
			'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
		},
	})
}

interface Client {
	socket: WebSocket
	next(ms?: number): Promise<Uint8Array>
	closed(): Promise<{ code: number; reason: string }>
}

function sharedRelay(): DurableObjectStub {
	// 生产环境所有客户端都连同一个 `/ws/relay` 端点，DO 只有一个。
	return env.HBBR.get(env.HBBR.idFromName(RELAY_DO_NAME))
}

async function openRelay(): Promise<Client> {
	const response = await sharedRelay().fetch(upgradeRequest())
	expect(response.status).toBe(101)
	const socket = response.webSocket as WebSocket
	socket.accept()

	const frames: Promise<Uint8Array>[] = []
	const waiters: ((frame: Promise<Uint8Array>) => void)[] = []
	let closeInfo: { code: number; reason: string } | undefined
	const closeWaiters: ((info: { code: number; reason: string }) => void)[] = []

	const toBytes = async (data: unknown): Promise<Uint8Array> => {
		if (data instanceof Blob) {
			return new Uint8Array(await data.arrayBuffer())
		}
		if (data instanceof ArrayBuffer) {
			return new Uint8Array(data)
		}
		return new TextEncoder().encode(String(data))
	}

	socket.addEventListener('message', (event) => {
		const frame = toBytes(event.data)
		if (waiters.length) {
			waiters.shift()!(frame)
		} else {
			frames.push(frame)
		}
	})
	socket.addEventListener('close', (event) => {
		const info = { code: event.code, reason: event.reason || '' }
		closeInfo = info
		if (closeWaiters.length) {
			closeWaiters.shift()!(info)
		}
	})

	return {
		socket,
		next(ms = 4000): Promise<Uint8Array> {
			if (frames.length) {
				return frames.shift()!
			}
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('frame timeout')), ms)
				waiters.push((frame) => {
					clearTimeout(timer)
					resolve(frame)
				})
			}).then((frame) => frame as Promise<Uint8Array>) as Promise<Uint8Array>
		},
		closed(ms = 4000): Promise<{ code: number; reason: string }> {
			if (closeInfo) {
				return Promise.resolve(closeInfo)
			}
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('close timeout')), ms)
				closeWaiters.push((info) => {
					clearTimeout(timer)
					resolve(info)
				})
			})
		},
	}
}

function requestRelay(uuid: string, licenceKey = RELAY_KEY): Uint8Array {
	return rendezvous.RendezvousMessage.toBinary({
		union: {
			oneofKind: 'requestRelay',
			requestRelay: rendezvous.RequestRelay.create({
				id: 'peer',
				uuid,
				socketAddr: new Uint8Array(16),
				relayServer: '',
				secure: false,
				licenceKey,
				connType: 0,
				token: '',
			}),
		},
	})
}

// Inspect the relay algorithm with deterministic sockets: workerd does not
// expose a portable way to force its native WebSocket send buffer to fill.
interface QueueSession {
	relayId: string
	initiator?: WebSocket
	acceptor?: WebSocket
	pendingFromInitiator: ArrayBuffer[]
	pendingFromAcceptor: ArrayBuffer[]
	pendingFromInitiatorBytes: number
	pendingFromAcceptorBytes: number
	deadlineAt: number
	drainTimer?: ReturnType<typeof setTimeout>
	stalledFromInitiatorAt?: number
}
interface RelayInternals {
	sessions: Map<string, QueueSession>
	forwardMessage(session: QueueSession, message: ArrayBuffer, direction: 'initiator' | 'acceptor'): void
	flushQueue(target: WebSocket, session: QueueSession, direction: 'initiator' | 'acceptor'): string
	trySend(target: WebSocket, message: ArrayBuffer): string
	closeSession(session: QueueSession, code: number, reason: string): void
}
function queueFixture(relay: RelayInternals, onSend: (data: ArrayBuffer) => void = () => {}) {
	const target = { readyState: 1, bufferedAmount: 10 * 1024 * 1024, send: onSend, close() {} }
	const source = { readyState: 1, bufferedAmount: 0, send() {}, close() {} }
	const session: QueueSession = {
		relayId: 'drain-test', initiator: source as unknown as WebSocket,
		acceptor: target as unknown as WebSocket,
		pendingFromInitiator: [], pendingFromAcceptor: [],
		pendingFromInitiatorBytes: 0, pendingFromAcceptorBytes: 0, deadlineAt: 0,
	}
	relay.sessions.set(session.relayId, session)
	return { target, session }
}

afterEach(async () => {
	await reset()
})

describe('relay backpressure drain', () => {
	it('drains queued bytes in FIFO order without another incoming message', async () => {
		await runInDurableObject(sharedRelay(), async (instance) => {
			const relay = instance as unknown as RelayInternals
			const sent: number[] = []
			let resolveDrain!: () => void
			const drained = new Promise<void>((resolve) => { resolveDrain = resolve })
			const { target, session } = queueFixture(relay, (data) => {
				sent.push(new Uint8Array(data)[0])
				if (sent.length === 2) resolveDrain()
			})
			try {
				relay.forwardMessage(session, new Uint8Array([1]).buffer, 'initiator')
				relay.forwardMessage(session, new Uint8Array([2]).buffer, 'initiator')
				expect(sent).toEqual([])
				expect(session.drainTimer).toBeDefined()
				target.bufferedAmount = 0
				await drained
				expect(sent).toEqual([1, 2])
				expect(session.pendingFromInitiatorBytes).toBe(0)
				expect(session.drainTimer).toBeUndefined()
			} finally {
				relay.closeSession(session, 1000, 'test complete')
			}
		})
	})

	it('checks projected bytes but permits a large frame on an empty buffer', async () => {
		await runInDurableObject(sharedRelay(), (instance) => {
			const relay = instance as unknown as RelayInternals
			const { target, session } = queueFixture(relay)
			try {
				target.bufferedAmount = 1
				expect(relay.trySend(target as unknown as WebSocket, new ArrayBuffer(3 * 1024 * 1024))).toBe('busy')
				target.bufferedAmount = 0
				expect(relay.trySend(target as unknown as WebSocket, new ArrayBuffer(3 * 1024 * 1024))).toBe('ok')
			} finally { relay.closeSession(session, 1000, 'test complete') }
		})
	})

	it('keeps the queue bounded while a slow peer remains blocked', async () => {
		await runInDurableObject(sharedRelay(), (instance) => {
			const relay = instance as unknown as RelayInternals
			const { session } = queueFixture(relay)
			for (let index = 0; index < 64; index++) {
				relay.forwardMessage(session, new ArrayBuffer(1), 'initiator')
			}
			expect(session.pendingFromInitiator.length).toBe(64)
			relay.forwardMessage(session, new ArrayBuffer(1), 'initiator')
			expect(relay.sessions.has(session.relayId)).toBe(false)
			expect(session.pendingFromInitiator.length).toBe(0)
			expect(session.drainTimer).toBeUndefined()
		})
	})

	it('reaps a direction that makes no progress and clears its drain timer', async () => {
		await runInDurableObject(sharedRelay(), (instance) => {
			const relay = instance as unknown as RelayInternals
			const { target, session } = queueFixture(relay)
			relay.forwardMessage(session, new ArrayBuffer(8), 'initiator')
			session.stalledFromInitiatorAt = Date.now() - 16_000
			expect(relay.flushQueue(target as unknown as WebSocket, session, 'initiator')).toBe('failed')
			expect(relay.sessions.has(session.relayId)).toBe(false)
			expect(session.drainTimer).toBeUndefined()
			expect(session.pendingFromInitiatorBytes).toBe(0)
		})
	})
})

describe('uuid-keyed relay pairing', () => {
	it('两个不同 uuid 的会话在同一个 DO 里同时转发，互不串流', async () => {
		const a1 = await openRelay()
		const a2 = await openRelay()
		const b1 = await openRelay()
		const b2 = await openRelay()

		a1.socket.send(requestRelay('uuid-a'))
		a2.socket.send(requestRelay('uuid-a'))
		b1.socket.send(requestRelay('uuid-b'))
		b2.socket.send(requestRelay('uuid-b'))

		await new Promise((r) => setTimeout(r, 150))

		// uuid-a 的方向
		a1.socket.send(new TextEncoder().encode('A-TO-B'))
		expect(new TextDecoder().decode(await a2.next())).toBe('A-TO-B')

		// uuid-b 的方向，必须在同一 DO 里独立转发
		b1.socket.send(new TextEncoder().encode('B-TO-B'))
		expect(new TextDecoder().decode(await b2.next())).toBe('B-TO-B')

		// 反向
		a2.socket.send(new TextEncoder().encode('B-TO-A'))
		expect(new TextDecoder().decode(await a1.next())).toBe('B-TO-A')

		const socketCount = await runInDurableObject(
			sharedRelay(),
			(_instance, state) => state.getWebSockets().length,
		)
		expect(socketCount).toBe(4)
	})

	it('先到的端发的帧必须缓存给后到的端（顺序不能弄反）', async () => {
		const first = await openRelay()
		first.socket.send(requestRelay('uuid-buffer'))
		await new Promise((r) => setTimeout(r, 120))

		// 第二端还没来，这帧应该被缓存
		first.socket.send(new TextEncoder().encode('BUFFERED-FRAME'))

		await new Promise((r) => setTimeout(r, 120))

		const second = await openRelay()
		second.socket.send(requestRelay('uuid-buffer'))

		// 后到的一端必须原样收到先到那端缓存的帧，而不是被回送给发送方
		expect(new TextDecoder().decode(await second.next())).toBe('BUFFERED-FRAME')
	})

	it('同一个 uuid 的第三个连接会被 4002 关闭', async () => {
		const first = await openRelay()
		const second = await openRelay()
		const third = await openRelay()

		first.socket.send(requestRelay('uuid-full'))
		second.socket.send(requestRelay('uuid-full'))
		await new Promise((r) => setTimeout(r, 100))

		third.socket.send(requestRelay('uuid-full'))
		const info = await third.closed()
		expect(info.code).toBe(4002)
	})

	it('licence key 错误会被 4001 关闭', async () => {
		const client = await openRelay()
		client.socket.send(requestRelay('uuid-auth', 'wrong-key'))
		const info = await client.closed()
		expect(info.code).toBe(4001)
	})

	it('缺 uuid 会被 4003 关闭', async () => {
		const client = await openRelay()
		client.socket.send(requestRelay(''))
		const info = await client.closed()
		expect(info.code).toBe(4003)
	})

	it('/ws/relay 与 /ws/relay/:session 落到同一个 DO', async () => {
		const response = await sharedRelay().fetch(upgradeRequest('/ws/relay/legacy-legacy-legacy'))
		expect(response.status).toBe(101)
		;(response.webSocket as WebSocket).accept()
	})
})
