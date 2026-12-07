import { describe, expect, it, vi } from 'vitest'
import nacl from 'tweetnacl'
import {
	decodeAddress,
	encodeAddress,
	encodeFrame,
	FrameDecoder,
	MAX_FRAME_BYTES,
	RendezvousHandshake,
} from '../scripts/native-wire'
import { KeyExchange, KxParams, RendezvousMessage } from '../src/rendezvous'

const text = new TextEncoder()
const domain = text.encode('rdkx-params')
const signer = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x42))
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
const fromHex = (value: string) => Uint8Array.from(value.match(/../g) ?? [], (b) => parseInt(b, 16))

function join(...parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0))
	let offset = 0
	for (const part of parts) { out.set(part, offset); offset += part.length }
	return out
}

function nonce(sequence: number): Uint8Array {
	const out = new Uint8Array(24)
	new DataView(out.buffer).setBigUint64(0, BigInt(sequence), true)
	return out
}

function readOffer(bytes: Uint8Array): KeyExchange {
	const message = RendezvousMessage.fromBinary(bytes)
	if (message.union.oneofKind !== 'keyExchange') throw new Error('Not an offer')
	return message.union.keyExchange
}

function kxBytes(exchange: KeyExchange): Uint8Array {
	return RendezvousMessage.toBinary(RendezvousMessage.create({
		union: { oneofKind: 'keyExchange', keyExchange: exchange },
	}))
}

/** Independent client implementation of reference/common.rs, not a second server helper. */
function clientReply(offer: Uint8Array, key = new Uint8Array(32).fill(0x11)) {
	const ex = readOffer(offer)
	if (ex.keys.length !== 1) throw new Error('Invalid offer keys')
	const serverPk = nacl.sign.open(ex.keys[0], signer.publicKey)
	if (!serverPk || serverPk.length !== 32) throw new Error('Invalid key signature')
	if ((serverPk[31] & 0x80) !== 0 || ex.signedParams.length !== 0) {
		const signed = nacl.sign.open(ex.signedParams, signer.publicKey)
		if (!signed || !nacl.verify(signed.subarray(0, domain.length), domain)) throw new Error('Invalid signed params')
		const params = KxParams.fromBinary(signed.subarray(domain.length))
		if (!nacl.verify(params.pk, serverPk) || params.version !== ex.version) throw new Error('Params mismatch')
	}
	if (ex.version !== 0) throw new Error('Only legacy version expected')
	const client = nacl.box.keyPair.fromSecretKey(new Uint8Array(32).fill(0x23))
	const exchange = KeyExchange.create({
		keys: [client.publicKey, nacl.box(key, new Uint8Array(24), serverPk, client.secretKey)],
		version: 0,
	})
	return { exchange, reply: kxBytes(exchange), key, serverPk }
}

function connected(key?: Uint8Array) {
	const server = new RendezvousHandshake(signer.secretKey)
	const client = clientReply(server.offer(), key)
	server.receive(client.reply)
	return { server, ...client }
}

function rawHeader(length: number, width = 4): Uint8Array {
	let value = length * 4 + width - 1
	return Uint8Array.from({ length: width }, () => {
		const byte = value & 0xff
		value = Math.floor(value / 256)
		return byte
	})
}

describe('native RustDesk BytesCodec', () => {
	it.each([
		[0, '00'],
		[1, '04'],
		[63, 'fc'],
		[64, '0101'],
		[16383, 'fdff'],
		[16384, '020001'],
		[65536, '020004'],
	])('encodes the native length header for %i bytes', (length, header) => {
		const payload = new Uint8Array(length as number).fill(0x75)
		const framed = encodeFrame(payload)
		expect(hex(framed.subarray(0, (header as string).length / 2))).toBe(header)
		expect(framed.length).toBe(payload.length + (header as string).length / 2)
		expect(new FrameDecoder().push(framed)).toEqual([payload])
	})

	it('decodes headers and payload split into single-byte TCP reads, including empty frames', () => {
		const payloads = [new Uint8Array(0), new Uint8Array(64).fill(1), new Uint8Array(16384).fill(2), text.encode('tail')]
		const decoder = new FrameDecoder()
		const output: Uint8Array[] = []
		for (const byte of join(...payloads.map(encodeFrame))) output.push(...decoder.push(Uint8Array.of(byte)))
		expect(output).toEqual(payloads)
		expect(decoder.push(new Uint8Array(0))).toEqual([])
	})

	it('handles every header split and several concatenated frames', () => {
		for (const length of [64, 16384, MAX_FRAME_BYTES]) {
			const payload = new Uint8Array(length).fill(0x5a)
			const frame = encodeFrame(payload)
			const width = (frame[0] & 3) + 1
			for (let split = 1; split <= width; split++) {
				const decoder = new FrameDecoder()
				expect(decoder.push(frame.subarray(0, split))).toEqual([])
				expect(decoder.push(join(frame.subarray(split), Uint8Array.of(0), encodeFrame(text.encode('end')))))
					.toEqual([payload, new Uint8Array(0), text.encode('end')])
			}
		}
	})

	it('accepts native non-minimal four-byte headers and zero-length headers', () => {
		const decoder = new FrameDecoder()
		expect(decoder.push(join(rawHeader(0), rawHeader(2), Uint8Array.of(7, 8)))).toEqual([
			new Uint8Array(0), Uint8Array.of(7, 8),
		])
	})

	it('checks the cap as soon as the header completes and permanently closes', () => {
		const decoder = new FrameDecoder(128)
		const header = rawHeader(129)
		expect(decoder.push(header.subarray(0, 3))).toEqual([])
		expect(() => decoder.push(header.subarray(3))).toThrow(/limit/)
		expect(() => decoder.push(encodeFrame(text.encode('ok')))).toThrow(/closed/)
		expect(() => new FrameDecoder().push(fromHex('ffffffff'))).toThrow(/limit/)
	})

	it('does not allocate from an accepted giant header before receiving body bytes', () => {
		const decoder = new FrameDecoder(0x3fffffff)
		expect(decoder.push(fromHex('ffffffff'))).toEqual([])
		// Regression for eager header-sized allocations: only the 4-byte header should exist.
		expect((decoder as unknown as { body: Uint8Array }).body.byteLength).toBe(0)
		expect(decoder.push(Uint8Array.of(1))).toEqual([])
		expect((decoder as unknown as { body: Uint8Array }).body.byteLength).toBeLessThanOrEqual(256)
	})

	it('bounds individual frames, not a TCP chunk containing many frames', () => {
		const payload = new Uint8Array(100).fill(1)
		expect(new FrameDecoder(100).push(join(encodeFrame(payload), encodeFrame(payload), encodeFrame(payload))))
			.toEqual([payload, payload, payload])
		expect(new FrameDecoder(0).push(Uint8Array.of(0, 0))).toHaveLength(2)
	})

	it('does not retain caller buffers across reads or completed frames', () => {
		const decoder = new FrameDecoder()
		const frame = encodeFrame(text.encode('abcdef'))
		const first = frame.slice(0, 3)
		expect(decoder.push(first)).toEqual([])
		first.fill(0)
		const last = frame.slice(3)
		const output = decoder.push(last)
		last.fill(0)
		expect(output).toEqual([text.encode('abcdef')])
		const second = encodeFrame(text.encode('fast'))
		const complete = decoder.push(second)
		second.fill(0)
		expect(complete).toEqual([text.encode('fast')])
	})

	it('rejects oversized encoding and invalid decoder limits', () => {
		expect(() => encodeFrame(new Uint8Array(MAX_FRAME_BYTES + 1))).toThrow(/limit/)
		for (const limit of [-1, NaN, Infinity, 0.5, 0x40000000]) expect(() => new FrameDecoder(limit)).toThrow(/limit/)
	})
})

describe('native RustDesk AddrMangle', () => {
	it.each([
		['0.0.0.0', 0], ['127.0.0.1', 21116], ['192.168.16.32', 21116],
		['203.0.113.8', 1], ['255.255.255.255', 65535],
	])('round trips IPv4 %s:%i', (address, port) => {
		const encoded = encodeAddress(address as string, port as number)
		expect(encoded.length).toBeLessThanOrEqual(16)
		expect(decodeAddress(encoded)).toEqual({ address, port })
	})

	it('decodes an independently constructed timestamp-mangled Rust vector', () => {
		// v=((u32::from_le_bytes([192,168,16,32])+0x12345678)<<49)
		//   |(0x12345678<<17)|(21116+(0x12345678&0xffff)), as LE trimmed bytes.
		expect(decodeAddress(fromHex('f4a8f0ac682470fe8964'))).toEqual({ address: '192.168.16.32', port: 21116 })
		const clock = vi.spyOn(Date, 'now').mockReturnValue(0)
		try {
			expect(hex(encodeAddress('192.168.16.32', 21116))).toBe('7c520000000080512140')
			expect(encodeAddress('0.0.0.0', 0)).toHaveLength(0)
		} finally { clock.mockRestore() }
		expect(decodeAddress(new Uint8Array(0))).toEqual({ address: '0.0.0.0', port: 0 })
	})

	it.each([
		['2001:db8::1', '2001:db8::1'],
		['[2001:0DB8:0000:0001:0000:0000:0000:0001]', '2001:db8:0:1::1'],
		['::1', '::1'], ['ef::fe', 'ef::fe'],
		['2001:db8:0:1:0:0:0:0', '2001:db8:0:1::'],
		['1:0:0:2:0:0:3:4', '1::2:0:0:3:4'],
		['2001:db8::192.0.2.1', '2001:db8::c000:201'],
	])('round trips IPv6 %s using the 18-byte native format', (input, address) => {
		const encoded = encodeAddress(input, 21116)
		expect(encoded.length).toBe(18)
		expect([...encoded.subarray(16)]).toEqual([0x7c, 0x52])
		expect(decodeAddress(encoded)).toEqual({ address, port: 21116 })
	})

	it('uses native big-endian IPv6 octets and little-endian port', () => {
		expect(hex(encodeAddress('2001:db8::1', 8080))).toBe('20010db8000000000000000000000001901f')
		expect(decodeAddress(new Uint8Array(18))).toEqual({ address: '::', port: 0 })
	})

	it.each(['::ffff:127.0.0.1', '::127.0.0.1', '::ffff:7f00:1', '::7f00:1'])('normalizes IPv4-mapped/compatible %s like try_into_v4', (input) => {
		const encoded = encodeAddress(input, 8080)
		expect(encoded.length).toBeLessThanOrEqual(16)
		expect(decodeAddress(encoded)).toEqual({ address: '127.0.0.1', port: 8080 })
	})

	it('rejects malformed literal addresses and invalid ports rather than encoding a placeholder', () => {
		for (const ip of ['example.test', '1.2.3', '01.2.3.4', '256.0.0.1', '1.2.3.4 ', ':::1', '1::2::3', '12345::1', ':1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', 'fe80::1%eth0', '[::1', '::ffff:256.1.1.1']) {
			expect(() => encodeAddress(ip, 1), ip).toThrow()
		}
		for (const port of [-1, 65536, 0.1, NaN]) expect(() => encodeAddress('127.0.0.1', port)).toThrow(/port/)
		for (const length of [17, 19, 32]) expect(() => decodeAddress(new Uint8Array(length))).toThrow(/length/)
	})
})

describe('native signed rendezvous handshake and secretbox', () => {
	it('advertises exact signed version-0 params and the mandatory signed high-bit marker', () => {
		const input = signer.secretKey.slice()
		const server = new RendezvousHandshake(input)
		expect(server.ready).toBe(false)
		input.fill(0)
		const offer = server.offer()
		const exchange = readOffer(offer)
		expect(exchange.version).toBe(0)
		expect(exchange.keys).toHaveLength(1)
		expect(exchange.keys[0]).toHaveLength(96)
		const pk = nacl.sign.open(exchange.keys[0], signer.publicKey)!
		expect(pk).toHaveLength(32)
		expect(pk[31] & 0x80).toBe(0x80)
		const signed = nacl.sign.open(exchange.signedParams, signer.publicKey)!
		expect(signed.subarray(0, domain.length)).toEqual(domain)
		const params = KxParams.fromBinary(signed.subarray(domain.length))
		expect(params.pk).toEqual(pk)
		expect(params.version).toBe(exchange.version)
		// proto3 omits uint32 zero; the signature nevertheless authenticates the default value.
		expect(hex(signed.subarray(domain.length))).toBe(`0a20${hex(pk)}`)
		expect(server.publicKey).toEqual(signer.publicKey)
		const returnedPk = server.publicKey
		returnedPk.fill(0)
		expect(server.publicKey).toEqual(signer.publicKey)
		const retry = server.offer()
		expect(retry).toEqual(offer)
		offer.fill(0)
		expect(server.offer()).toEqual(retry)
	})

	it('matches the fixed Rust hbb_tcp.rs version-0 wire vector in both directions', () => {
		const { server, key } = connected()
		const rust = fromHex('3b768f827fdcc4af555b9e42533be6611e2c333481')
		expect(server.ready).toBe(true)
		expect(server.seal(text.encode('hello'))).toEqual(rust)
		expect(nacl.secretbox.open(rust, nonce(1), key)).toEqual(text.encode('hello'))
		expect(server.open(rust)).toEqual(text.encode('hello'))
	})

	it('interoperates with an independently implemented NaCl client and independent direction counters', () => {
		const { server, key } = connected()
		const request = RendezvousMessage.toBinary(RendezvousMessage.create({
			union: { oneofKind: 'testNatRequest', testNatRequest: { serial: 7 } },
		}))
		for (let seq = 1; seq <= 4; seq++) {
			expect(server.open(nacl.secretbox(request, nonce(seq), key))).toEqual(request)
		}
		for (let seq = 1; seq <= 3; seq++) {
			const response = text.encode(`response-${seq}`)
			expect(nacl.secretbox.open(server.seal(response), nonce(seq), key)).toEqual(response)
		}
		expect(server.open(nacl.secretbox(new Uint8Array(0), nonce(5), key))).toHaveLength(0)
		expect(nacl.secretbox.open(server.seal(new Uint8Array(0)), nonce(4), key)).toHaveLength(0)
	})

	it('uses a full little-endian u64 nonce across byte boundaries and refuses counter wrap', () => {
		for (const sequence of [256n, 65536n, (1n << 64n) - 1n]) {
			const { server, key } = connected()
			const internal = server as unknown as { sendCounter: bigint; receiveCounter: bigint }
			internal.sendCounter = sequence - 1n
			internal.receiveCounter = sequence - 1n
			const expectedNonce = new Uint8Array(24)
			new DataView(expectedNonce.buffer).setBigUint64(0, sequence, true)
			const plain = text.encode(`counter-${sequence}`)
			expect(nacl.secretbox.open(server.seal(plain), expectedNonce, key)).toEqual(plain)
			expect(server.open(nacl.secretbox(plain, expectedNonce, key))).toEqual(plain)
			if (sequence === (1n << 64n) - 1n) {
				expect(() => server.seal(plain)).toThrow(/counter exhausted/)
				expect(server.ready).toBe(false)
			}
		}
		const { server } = connected()
		;(server as unknown as { receiveCounter: bigint }).receiveCounter = (1n << 64n) - 1n
		expect(server.open(Uint8Array.of(0))).toEqual(Uint8Array.of(0))
		expect(() => server.open(new Uint8Array(16))).toThrow(/counter exhausted/)
		expect(server.ready).toBe(false)
	})

	it('leaves native empty and one-byte keepalives raw without incrementing receive counter', () => {
		const { server, key } = connected()
		expect(server.open(new Uint8Array(0))).toHaveLength(0)
		const heartbeat = Uint8Array.of(0)
		const returned = server.open(heartbeat)
		returned[0] = 1
		expect(heartbeat[0]).toBe(0)
		expect(server.open(Uint8Array.of(7))).toEqual(Uint8Array.of(7))
		expect(server.open(nacl.secretbox(text.encode('first'), nonce(1), key))).toEqual(text.encode('first'))
		expect(server.open(Uint8Array.of(0))).toEqual(Uint8Array.of(0))
		expect(server.open(nacl.secretbox(text.encode('second'), nonce(2), key))).toEqual(text.encode('second'))
	})

	it('rejects replay, destroys state, and never falls back to cleartext or a retry', () => {
		const { server, key } = connected()
		const encrypted = nacl.secretbox(text.encode('one'), nonce(1), key)
		expect(server.open(encrypted)).toEqual(text.encode('one'))
		expect(() => server.open(encrypted)).toThrow(/authentication/)
		expect(server.ready).toBe(false)
		expect(() => server.open(nacl.secretbox(text.encode('two'), nonce(2), key))).toThrow(/not ready/)
		expect(() => server.open(Uint8Array.of(0))).toThrow(/not ready/)
		expect(() => server.seal(text.encode('plain'))).toThrow(/not ready/)
		expect(() => server.offer()).toThrow()
	})

	it.each(['corrupt-tag', 'corrupt-body', 'skip-counter', 'plain-message', 'short-cipher'])('fails closed for %s', (kind) => {
		const { server, key } = connected()
		let encrypted = nacl.secretbox(text.encode('payload'), nonce(kind === 'skip-counter' ? 2 : 1), key)
		if (kind === 'corrupt-tag') encrypted[0] ^= 1
		if (kind === 'corrupt-body') encrypted[encrypted.length - 1] ^= 1
		if (kind === 'plain-message') encrypted = text.encode('payload')
		if (kind === 'short-cipher') encrypted = new Uint8Array(15)
		expect(() => server.open(encrypted)).toThrow()
		expect(server.ready).toBe(false)
		expect(() => server.open(nacl.secretbox(text.encode('payload'), nonce(1), key))).toThrow(/not ready/)
	})

	it.each(['version', 'missing-key', 'extra-key', 'short-pk', 'short-box', 'bad-box', 'signed-reply', 'zero-pk', 'malformed', 'wrong-message'])('rejects invalid KX reply %s', (kind) => {
		const server = new RendezvousHandshake(signer.secretKey)
		const client = clientReply(server.offer())
		const ex = KeyExchange.create(client.exchange)
		if (kind === 'version') ex.version = 1
		if (kind === 'missing-key') ex.keys.pop()
		if (kind === 'extra-key') ex.keys.push(new Uint8Array(32))
		if (kind === 'short-pk') ex.keys[0] = ex.keys[0].slice(0, 31)
		if (kind === 'short-box') ex.keys[1] = ex.keys[1].slice(0, 47)
		if (kind === 'bad-box') ex.keys[1][0] ^= 1
		if (kind === 'signed-reply') ex.signedParams = Uint8Array.of(1)
		if (kind === 'zero-pk') ex.keys = [new Uint8Array(32), new Uint8Array(48)]
		let reply = kxBytes(ex)
		if (kind === 'malformed') reply = Uint8Array.of(0xca, 1, 0xff)
		if (kind === 'wrong-message') reply = new Uint8Array(0)
		expect(() => server.receive(reply)).toThrow()
		expect(server.ready).toBe(false)
		expect(() => server.receive(client.reply)).toThrow(/Unexpected/)
	})

	it('rejects NaCl low-order all-zero DH keys even if an attacker supplies a valid secretbox', () => {
		const server = new RendezvousHandshake(signer.secretKey)
		server.offer()
		// NaCl box.before derives a public, constant key from zero DH; libsodium rejects it.
		const attackerKey = nacl.box.before(new Uint8Array(32), new Uint8Array(32).fill(1))
		const forged = nacl.box.after(new Uint8Array(32).fill(0x11), new Uint8Array(24), attackerKey)
		expect(() => server.receive(kxBytes(KeyExchange.create({ keys: [new Uint8Array(32), forged] })))).toThrow(/public key/)
		expect(server.ready).toBe(false)
	})

	it('cannot replay a completed KX or transplant it to a different ephemeral server', () => {
		const { server, reply } = connected()
		expect(() => server.receive(reply)).toThrow(/Unexpected/)
		expect(server.ready).toBe(false)
		const other = new RendezvousHandshake(signer.secretKey)
		other.offer()
		expect(() => other.receive(reply)).toThrow(/authentication/)
		expect(other.ready).toBe(false)
	})

	it('makes downgrade stripping and offer tampering detectable by the native client rules', () => {
		const server = new RendezvousHandshake(signer.secretKey)
		const offer = server.offer()
		for (const change of ['strip', 'version', 'pk', 'marker', 'params']) {
			const ex = readOffer(offer)
			if (change === 'strip') ex.signedParams = new Uint8Array(0)
			if (change === 'version') ex.version = 1
			if (change === 'pk') ex.keys[0][64] ^= 1
			if (change === 'marker') { ex.keys[0][95] &= 0x7f; ex.signedParams = new Uint8Array(0) }
			if (change === 'params') ex.signedParams[0] ^= 1
			expect(() => clientReply(kxBytes(ex)), change).toThrow()
		}
	})

	it('requires offer before reply and readiness before encryption/decryption', () => {
		const notOffered = new RendezvousHandshake(signer.secretKey)
		expect(() => notOffered.receive(new Uint8Array(0))).toThrow(/Unexpected/)
		const notReady = new RendezvousHandshake(signer.secretKey)
		expect(() => notReady.open(Uint8Array.of(0))).toThrow(/not ready/)
		const notReadyToSend = new RendezvousHandshake(signer.secretKey)
		notReadyToSend.offer()
		expect(() => notReadyToSend.seal(text.encode('hello'))).toThrow(/not ready/)
	})

	it('keeps signalling cap inclusive of secretbox overhead', () => {
		const { server, key } = connected()
		const plain = new Uint8Array(MAX_FRAME_BYTES - 16).fill(0x18)
		const encrypted = server.seal(plain)
		expect(encrypted.length).toBe(MAX_FRAME_BYTES)
		expect(new FrameDecoder().push(encodeFrame(encrypted))).toEqual([encrypted])
		expect(nacl.secretbox.open(encrypted, nonce(1), key)).toEqual(plain)
		expect(server.open(nacl.secretbox(plain, nonce(1), key))).toEqual(plain)
		expect(() => server.seal(new Uint8Array(MAX_FRAME_BYTES - 15))).toThrow(/limit/)
		const { server: tooLarge } = connected()
		expect(() => tooLarge.open(new Uint8Array(MAX_FRAME_BYTES + 1))).toThrow(/limit/)
		const oversizedReply = new RendezvousHandshake(signer.secretKey)
		oversizedReply.offer()
		expect(() => oversizedReply.receive(new Uint8Array(MAX_FRAME_BYTES + 1))).toThrow(/limit/)
	})

	it('rejects non-64-byte or inconsistent Ed25519 signing secrets', () => {
		for (const length of [0, 32, 63, 65]) expect(() => new RendezvousHandshake(new Uint8Array(length))).toThrow(/64 bytes/)
		const inconsistent = signer.secretKey.slice()
		inconsistent[63] ^= 1
		expect(() => new RendezvousHandshake(inconsistent)).toThrow(/inconsistent/)
	})
})
