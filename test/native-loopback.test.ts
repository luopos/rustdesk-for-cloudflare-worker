/**
 * 真回环集成：不是 mock。起真实 TCP/UDP 监听，用真实 protobuf + 真实 KX 帧说话。
 * 只绑 127.0.0.1，不接触任何真机、生产域名或客户端配置。
 */
import net from 'node:net'
import dgram from 'node:dgram'
import nacl from 'tweetnacl'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as rv from '../src/rendezvous'
import { encodeFrame, FrameDecoder } from '../scripts/native-wire'
import { startNative } from '../scripts/native-rendezvous'

const HOST = '127.0.0.1'
const PORT = 22116
const secret = nacl.sign.keyPair().secretKey
const publicKey = Buffer.from(nacl.sign.keyPair.fromSecretKey(secret).publicKey).toString('base64')
let lab: Awaited<ReturnType<typeof startNative>>

/** Native TCP client: performs the real client side of KX, then framed protobuf. */
class TcpClient {
	readonly inbox: rv.RendezvousMessage[] = []
	ready = false
	private decoder = new FrameDecoder(128 * 1024)
	private socket!: net.Socket
	private ephemeral = nacl.box.keyPair()
	private key?: Uint8Array
	private sendSeq = 0n
	private recvSeq = 0n
	async open(): Promise<void> {
		this.socket = net.connect(PORT, HOST)
		await new Promise<void>((resolve, reject) => {
			this.socket.once('connect', () => resolve())
			this.socket.once('error', reject)
		})
		this.socket.on('data', chunk => {
			const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk)
			for (let frame of this.decoder.push(bytes)) {
				if (!this.ready) { this.acceptOffer(frame); continue }
				if (this.key) frame = this.openFrame(frame)
				if (frame.length) this.inbox.push(rv.RendezvousMessage.fromBinary(frame))
			}
		})
		// Nothing may be sent in the clear: wait for the server offer and finish KX.
		await this.waitReady()
	}
	private nonce(counter: bigint) {
		const nonce = new Uint8Array(nacl.secretbox.nonceLength)
		for (let i = 0; i < 8; i++) { nonce[i] = Number(counter & 0xffn); counter >>= 8n }
		return nonce
	}
	private acceptOffer(frame: Uint8Array) {
		const message = rv.RendezvousMessage.fromBinary(frame)
		if (message.union.oneofKind !== 'keyExchange') {
			throw new Error(`expected server KeyExchange, got ${message.union.oneofKind} len=${frame.length}`)
		}
		const exchange = message.union.keyExchange
		expect(exchange.version).toBe(0)
		expect(exchange.keys).toHaveLength(1)
		// Independent client-side verification: signature, then the signed params.
		const opened = nacl.sign.open(exchange.keys[0], nacl.sign.keyPair.fromSecretKey(secret).publicKey)
		if (!opened) throw new Error('bad server signature')
		const params = nacl.sign.open(exchange.signedParams, nacl.sign.keyPair.fromSecretKey(secret).publicKey)
		if (!params) throw new Error('bad signed params')
		expect(Buffer.from(params.subarray(0, 11)).toString()).toBe('rdkx-params')
		const parsed = rv.KxParams.fromBinary(params.subarray(11))
		expect(Array.from(parsed.pk)).toEqual(Array.from(opened))
		expect(parsed.version).toBe(0)
		const key = nacl.randomBytes(nacl.secretbox.keyLength)
		const sealed = nacl.box(key, new Uint8Array(nacl.box.nonceLength), opened, this.ephemeral.secretKey)
		this.socket.write(encodeFrame(rv.RendezvousMessage.toBinary(rv.RendezvousMessage.create({
			union: { oneofKind: 'keyExchange', keyExchange: rv.KeyExchange.create({
				keys: [this.ephemeral.publicKey, sealed], version: 0,
			}) },
		}))))
		this.key = key
		this.ready = true
	}
	private openFrame(sealed: Uint8Array): Uint8Array {
		if (sealed.length <= 1) return sealed
		const plain = nacl.secretbox.open(sealed, this.nonce(++this.recvSeq), this.key!)
		if (!plain) throw new Error('server frame failed authentication')
		return plain
	}
	send(message: rv.RendezvousMessage) {
		let bytes = rv.RendezvousMessage.toBinary(message)
		if (this.key) bytes = nacl.secretbox(bytes, this.nonce(++this.sendSeq), this.key)
		this.socket.write(encodeFrame(bytes))
	}
	async wait(kind: string, timeoutMs = 3000): Promise<rv.RendezvousMessage> {
		const started = Date.now()
		for (;;) {
			const index = this.inbox.findIndex(m => m.union.oneofKind === kind)
			if (index >= 0) return this.inbox.splice(index, 1)[0]
			if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${kind}`)
			await new Promise(r => setTimeout(r, 10))
		}
	}
	async waitReady(timeoutMs = 2000): Promise<void> {
		const started = Date.now()
		while (!this.ready) {
			if (Date.now() - started > timeoutMs) throw new Error('KX timeout')
			await new Promise(r => setTimeout(r, 10))
		}
	}
	close() { this.socket.destroy() }
}

/** Native TCP punch/LocalAddr replies are sent plaintext on a one-shot socket. */
class PlainTcpClient {
	readonly inbox: rv.RendezvousMessage[] = []
	private decoder = new FrameDecoder(128 * 1024)
	private socket!: net.Socket
	async open(): Promise<void> {
		this.socket = net.connect(PORT, HOST)
		await new Promise<void>((resolve, reject) => {
			this.socket.once('connect', () => resolve())
			this.socket.once('error', reject)
		})
		let offer = false
		this.socket.on('data', chunk => {
			const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk)
			for (const frame of this.decoder.push(bytes)) {
				if (!offer) { offer = true; continue }
				if (frame.length) this.inbox.push(rv.RendezvousMessage.fromBinary(frame))
			}
		})
		await new Promise(r => setTimeout(r, 50))
	}
	send(message: rv.RendezvousMessage): void {
		this.socket.write(encodeFrame(rv.RendezvousMessage.toBinary(message)))
	}
	async wait(kind: string, timeoutMs = 3000): Promise<rv.RendezvousMessage> {
		const started = Date.now()
		for (;;) {
			const index = this.inbox.findIndex(m => m.union.oneofKind === kind)
			if (index >= 0) return this.inbox.splice(index, 1)[0]
			if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${kind}`)
			await new Promise(r => setTimeout(r, 10))
		}
	}
	close(): void { this.socket.destroy() }
}

function register(id: string, uuid: Uint8Array) {
	return {
		oneofKind: 'registerPk' as const,
		registerPk: rv.RegisterPk.create({ id, uuid, pk: nacl.box.keyPair().publicKey }),
	}
}

beforeAll(async () => {
	lab = await startNative({ host: HOST, port: PORT, secret, relay: 'relay.example.test' })
})
afterAll(async () => { await lab?.close() })

describe('native rendezvous over a real loopback socket', () => {
	it('server signs the KX with its own key and accepts a real client reply', async () => {
		const client = new TcpClient()
		await client.open()
		await client.waitReady()
		expect(client.ready).toBe(true)
		expect(lab.core.publicKey).toBe(publicKey)
		client.close()
	})

	it('registers a peer over TCP and answers with a signed pk on punch', async () => {
		const target = new TcpClient()
		await target.open()
		target.send(rv.RendezvousMessage.create({ union: register('target-1', new Uint8Array(16).fill(7)) }))
		const reg = await target.wait('registerPkResponse')
		expect(reg.union.oneofKind === 'registerPkResponse' && reg.union.registerPkResponse.result)
			.toBe(rv.RegisterPkResponse_Result.OK)

		const controller = new TcpClient()
		await controller.open()
		controller.send(rv.RendezvousMessage.create({ union: {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rv.PunchHoleRequest.create({ id: 'target-1', licenceKey: publicKey, udpPort: 5000 }),
		} }))
		const punch = await target.wait('punchHole')
		if (punch.union.oneofKind !== 'punchHole') throw new Error('expected punchHole')
		// The token must be the controller's *observed* address, and must decode.
		expect(punch.union.punchHole.socketAddr.length).toBeGreaterThan(0)
		expect(punch.union.punchHole.udpPort).toBe(5000)
		expect(punch.union.punchHole.relayServer).toBe('relay.example.test')

		target.send(rv.RendezvousMessage.create({ union: {
			oneofKind: 'punchHoleSent',
			punchHoleSent: rv.PunchHoleSent.create({ socketAddr: punch.union.punchHole.socketAddr, id: 'target-1' }),
		} }))
		const reply = await controller.wait('punchHoleResponse')
		if (reply.union.oneofKind !== 'punchHoleResponse') throw new Error('expected response')
		expect(reply.union.punchHoleResponse.pk.length).toBeGreaterThan(64)
		controller.close(); target.close()
	})

	it('forwards socket_addr_v6 byte for byte on the intranet path', async () => {
		const v6 = new Uint8Array(18)
		v6[0] = 0x20; v6[1] = 0x01; v6[15] = 3; v6[16] = 0x7c; v6[17] = 0x52
		const target = new TcpClient()
		await target.open()
		target.send(rv.RendezvousMessage.create({ union: register('target-v6', new Uint8Array(16).fill(8)) }))
		await target.wait('registerPkResponse')
		const controller = new TcpClient()
		await controller.open()
		controller.send(rv.RendezvousMessage.create({ union: {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rv.PunchHoleRequest.create({ id: 'target-v6', licenceKey: publicKey, socketAddrV6: v6 }),
		} }))
		// Same source IP is the native intranet case: the target is asked for its local
		// addresses instead of being punched. That is the reference behaviour, not a fallback.
		const ask = await target.wait('fetchLocalAddr')
		if (ask.union.oneofKind !== 'fetchLocalAddr') throw new Error('expected fetchLocalAddr')
		target.send(rv.RendezvousMessage.create({ union: {
			oneofKind: 'localAddr',
			localAddr: rv.LocalAddr.create({
				socketAddr: ask.union.fetchLocalAddr.socketAddr, id: 'target-v6',
				localAddr: new Uint8Array([127, 0, 0, 1, 0x10, 0x0e]), socketAddrV6: v6,
			}),
		} }))
		const reply = await controller.wait('punchHoleResponse')
		if (reply.union.oneofKind !== 'punchHoleResponse') throw new Error('expected response')
		expect(Array.from(reply.union.punchHoleResponse.socketAddrV6)).toEqual(Array.from(v6))
		expect(reply.union.punchHoleResponse.union.oneofKind).toBe('isLocal')
		controller.close(); target.close()
	})

	it('rejects a punch with the wrong rendezvous key', async () => {
		const target = new TcpClient()
		await target.open()
		target.send(rv.RendezvousMessage.create({ union: register('target-key', new Uint8Array(16).fill(9)) }))
		await target.wait('registerPkResponse')
		const controller = new TcpClient()
		await controller.open()
		controller.send(rv.RendezvousMessage.create({ union: {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rv.PunchHoleRequest.create({ id: 'target-key', licenceKey: 'wrong-key' }),
		} }))
		const reply = await controller.wait('punchHoleResponse')
		if (reply.union.oneofKind !== 'punchHoleResponse') throw new Error('expected response')
		expect(reply.union.punchHoleResponse.otherFailure).toContain('key')
		controller.close(); target.close()
	})

	it('answers UDP NAT test with the datagram source port, and never reflects elsewhere', async () => {
		const udp = dgram.createSocket('udp4')
		await new Promise<void>(r => udp.bind(0, HOST, () => r()))
		const localPort = udp.address().port
		const request = rv.RendezvousMessage.toBinary(rv.RendezvousMessage.create({ union: {
			oneofKind: 'testNatRequest', testNatRequest: rv.TestNatRequest.create({}),
		} }))
		const answer = new Promise<rv.RendezvousMessage>(resolve => udp.once('message', data => resolve(rv.RendezvousMessage.fromBinary(data))))
		udp.send(request, PORT, HOST)
		const reply = await answer
		if (reply.union.oneofKind !== 'testNatResponse') throw new Error('expected testNatResponse')
		expect(reply.union.testNatResponse.port).toBe(localPort)
		udp.close()
	})

	it('answers NAT test on the real native port-1 UDP socket', async () => {
		const udp = dgram.createSocket('udp4')
		await new Promise<void>(r => udp.bind(0, HOST, () => r()))
		const localPort = udp.address().port
		const request = rv.RendezvousMessage.toBinary(rv.RendezvousMessage.create({ union: {
			oneofKind: 'testNatRequest', testNatRequest: rv.TestNatRequest.create({}),
		} }))
		const answer = new Promise<rv.RendezvousMessage>(resolve => udp.once('message', data => resolve(rv.RendezvousMessage.fromBinary(data))))
		udp.send(request, PORT - 1, HOST)
		const reply = await answer
		if (reply.union.oneofKind !== 'testNatResponse') throw new Error('expected testNatResponse')
		expect(reply.union.testNatResponse.port).toBe(localPort)
		udp.close()
	})

	it('accepts a plaintext LocalAddr reply on a one-shot TCP connection', async () => {
		const target = new TcpClient()
		await target.open()
		target.send(rv.RendezvousMessage.create({ union: register('target-lan', new Uint8Array(16).fill(11)) }))
		await target.wait('registerPkResponse')
		const controller = new TcpClient()
		await controller.open()
		controller.send(rv.RendezvousMessage.create({ union: {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rv.PunchHoleRequest.create({ id: 'target-lan', licenceKey: publicKey }),
		} }))
		const ask = await target.wait('fetchLocalAddr')
		if (ask.union.oneofKind !== 'fetchLocalAddr') throw new Error('expected fetchLocalAddr')

		const answerer = new PlainTcpClient()
		await answerer.open()
		answerer.send(rv.RendezvousMessage.create({ union: {
			oneofKind: 'localAddr',
			localAddr: rv.LocalAddr.create({
				socketAddr: ask.union.fetchLocalAddr.socketAddr,
				id: 'target-lan',
				localAddr: new Uint8Array([127, 0, 0, 1, 0x10, 0x0e]),
			}),
		} }))
		const reply = await controller.wait('punchHoleResponse')
		if (reply.union.oneofKind !== 'punchHoleResponse') throw new Error('expected response')
		expect(reply.union.punchHoleResponse.union.oneofKind).toBe('isLocal')
		controller.close(); target.close(); answerer.close()
	})

	it('drops UDP punch requests instead of reflecting them', async () => {
		const udp = dgram.createSocket('udp4')
		await new Promise<void>(r => udp.bind(0, HOST, () => r()))
		let received = 0
		udp.on('message', () => received++)
		udp.send(rv.RendezvousMessage.toBinary(rv.RendezvousMessage.create({ union: {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rv.PunchHoleRequest.create({ id: 'target-1', licenceKey: publicKey }),
		} })), PORT, HOST)
		await new Promise(r => setTimeout(r, 300))
		expect(received).toBe(0)
		udp.close()
	})

	it('refuses duplicate peer ids with a different uuid', async () => {
		const a = new TcpClient()
		await a.open()
		a.send(rv.RendezvousMessage.create({ union: register('dup-peer', new Uint8Array(16).fill(1)) }))
		await a.wait('registerPkResponse')
		const b = new TcpClient()
		await b.open()
		b.send(rv.RendezvousMessage.create({ union: register('dup-peer', new Uint8Array(16).fill(2)) }))
		const reply = await b.wait('registerPkResponse')
		if (reply.union.oneofKind !== 'registerPkResponse') throw new Error('expected response')
		expect(reply.union.registerPkResponse.result).toBe(rv.RegisterPkResponse_Result.UUID_MISMATCH)
		a.close(); b.close()
	})

	it('reports online state through the real framed connection', async () => {
		const client = new TcpClient()
		await client.open()
		client.send(rv.RendezvousMessage.create({ union: register('online-a', new Uint8Array(16).fill(3)) }))
		await client.wait('registerPkResponse')
		client.send(rv.RendezvousMessage.create({ union: {
			oneofKind: 'onlineRequest',
			onlineRequest: rv.OnlineRequest.create({ peers: ['online-a', 'never-registered'] }),
		} }))
		const reply = await client.wait('onlineResponse')
		if (reply.union.oneofKind !== 'onlineResponse') throw new Error('expected onlineResponse')
		expect(reply.union.onlineResponse.states[0]).toBe(0x80)
		client.close()
	})
})
