import nacl from 'tweetnacl'
import { KeyExchange, KxParams, RendezvousMessage } from '../src/rendezvous'

/** Signalling only; a native relay's unbounded data stream must not use this cap. */
export const MAX_FRAME_BYTES = 64 * 1024
const MAX_WIRE_LENGTH = 0x3fffffff
const MAX_COUNTER = (1n << 64n) - 1n
const KX_PARAMS_DOMAIN = new TextEncoder().encode('rdkx-params')

/** hbb_common::bytes_codec: low two bits give the LE header width minus one. */
export function encodeFrame(payload: Uint8Array): Uint8Array {
	if (payload.length > MAX_FRAME_BYTES) throw new RangeError('Frame exceeds signalling limit')
	const width = payload.length <= 0x3f ? 1 : payload.length <= 0x3fff ? 2 : 3
	let header = payload.length * 4 + width - 1
	const frame = new Uint8Array(width + payload.length)
	for (let i = 0; i < width; i++) {
		frame[i] = header & 0xff
		header = Math.floor(header / 256)
	}
	frame.set(payload, width)
	return frame
}

/** Incremental, fail-closed decoder. Headers alone never allocate a payload buffer. */
export class FrameDecoder {
	private readonly header = new Uint8Array(4)
	private headerBytes = 0
	private headerWidth = 0
	private expected: number | undefined
	private body = new Uint8Array(0)
	private bodyBytes = 0
	private failed = false

	constructor(private readonly maxBytes = MAX_FRAME_BYTES) {
		if (!Number.isInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_WIRE_LENGTH) {
			throw new RangeError('Invalid frame limit')
		}
	}

	push(chunk: Uint8Array): Uint8Array[] {
		if (this.failed) throw new Error('Frame decoder is closed')
		const frames: Uint8Array[] = []
		let offset = 0
		while (offset < chunk.length) {
			if (this.expected === undefined) {
				if (this.headerBytes === 0) this.headerWidth = (chunk[offset] & 3) + 1
				const take = Math.min(this.headerWidth - this.headerBytes, chunk.length - offset)
				this.header.set(chunk.subarray(offset, offset + take), this.headerBytes)
				this.headerBytes += take
				offset += take
				if (this.headerBytes < this.headerWidth) break
				let encoded = 0
				for (let i = this.headerWidth - 1; i >= 0; i--) encoded = encoded * 256 + this.header[i]
				this.headerBytes = 0
				this.expected = Math.floor(encoded / 4)
				if (this.expected > this.maxBytes) {
					this.failed = true
					this.body = new Uint8Array(0)
					throw new RangeError('Frame exceeds signalling limit')
				}
				if (this.expected === 0) {
					frames.push(new Uint8Array(0))
					this.expected = undefined
					continue
				}
			}
			if (offset === chunk.length) break
			const take = Math.min(this.expected - this.bodyBytes, chunk.length - offset)
			if (this.bodyBytes === 0 && take === this.expected) {
				// Copy completed frames: callers may reuse or mutate their input buffer.
				frames.push(new Uint8Array(chunk.subarray(offset, offset + take)))
				offset += take
				this.expected = undefined
				continue
			}
			const needed = this.bodyBytes + take
			if (this.body.length < needed) {
				const next = new Uint8Array(Math.min(this.expected, Math.max(needed, this.body.length * 2, 256)))
				next.set(this.body.subarray(0, this.bodyBytes))
				this.body = next
			}
			this.body.set(chunk.subarray(offset, offset + take), this.bodyBytes)
			this.bodyBytes = needed
			offset += take
			if (this.bodyBytes === this.expected) {
				frames.push(this.body)
				this.body = new Uint8Array(0)
				this.bodyBytes = 0
				this.expected = undefined
			}
		}
		return frames
	}
}

function parseIpv4(ip: string): Uint8Array {
	const parts = ip.split('.')
	if (parts.length !== 4 || parts.some((x) => !/^(0|[1-9]\d{0,2})$/.test(x) || Number(x) > 255)) {
		throw new Error('Invalid IPv4 address')
	}
	return Uint8Array.from(parts.map(Number))
}

function parseIpv6(input: string): Uint8Array {
	let ip = input
	if (ip.includes('.')) {
		const lastColon = ip.lastIndexOf(':')
		const v4 = parseIpv4(ip.slice(lastColon + 1))
		ip = `${ip.slice(0, lastColon + 1)}${(v4[0] * 256 + v4[1]).toString(16)}:${(v4[2] * 256 + v4[3]).toString(16)}`
	}
	const halves = ip.split('::')
	if (halves.length > 2) throw new Error('Invalid IPv6 address')
	const left = halves[0] ? halves[0].split(':') : []
	const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
	if ([...left, ...right].some((x) => !/^[0-9a-f]{1,4}$/i.test(x))) throw new Error('Invalid IPv6 address')
	const missing = 8 - left.length - right.length
	if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
		throw new Error('Invalid IPv6 address')
	}
	const groups = [...left, ...Array<string>(missing).fill('0'), ...right]
	const bytes = new Uint8Array(16)
	groups.forEach((group, i) => {
		const value = parseInt(group, 16)
		bytes[i * 2] = value >>> 8
		bytes[i * 2 + 1] = value & 0xff
	})
	return bytes
}

function formatIpv6(bytes: Uint8Array): string {
	const groups = Array.from({ length: 8 }, (_, i) => bytes[i * 2] * 256 + bytes[i * 2 + 1])
	let bestStart = -1
	let bestLength = 1
	for (let start = 0; start < groups.length;) {
		if (groups[start] !== 0) { start++; continue }
		let end = start + 1
		while (end < groups.length && groups[end] === 0) end++
		if (end - start > bestLength) { bestStart = start; bestLength = end - start }
		start = end
	}
	if (bestStart < 0) return groups.map((n) => n.toString(16)).join(':')
	return `${groups.slice(0, bestStart).map((n) => n.toString(16)).join(':')}::${groups.slice(bestStart + bestLength).map((n) => n.toString(16)).join(':')}`
}

/** AddrMangle: IPv4's timestamp-mangled LE integer, or IPv6 octets + u16 LE port. */
export function encodeAddress(ip: string, port: number): Uint8Array {
	if (!Number.isInteger(port) || port < 0 || port > 0xffff) throw new RangeError('Invalid port')
	if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1)
	let bytes: Uint8Array
	if (ip.includes(':')) {
		bytes = parseIpv6(ip)
		// Match hbb_common::try_into_v4, including IPv4-compatible addresses, but not ::1.
		const loopback = bytes.subarray(0, 15).every((b) => b === 0) && bytes[15] === 1
		const compatible = bytes.subarray(0, 12).every((b) => b === 0)
		const mapped = bytes.subarray(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff
		if (!loopback && (compatible || mapped)) {
			bytes = bytes.slice(12)
		} else {
			const out = new Uint8Array(18)
			out.set(bytes)
			out[16] = port & 0xff
			out[17] = port >>> 8
			return out
		}
	} else {
		bytes = parseIpv4(ip)
	}
	const addr = BigInt(bytes[0]) | (BigInt(bytes[1]) << 8n) | (BigInt(bytes[2]) << 16n) | (BigInt(bytes[3]) << 24n)
	const tm = (BigInt(Date.now()) * 1000n) & 0xffffffffn
	let value = ((addr + tm) << 49n) | (tm << 17n) | (BigInt(port) + (tm & 0xffffn))
	const out: number[] = []
	while (value > 0n) { out.push(Number(value & 0xffn)); value >>= 8n }
	return Uint8Array.from(out)
}

export function decodeAddress(bytes: Uint8Array): { address: string; port: number } {
	if (bytes.length === 18) return { address: formatIpv6(bytes), port: bytes[16] | (bytes[17] << 8) }
	if (bytes.length > 16) throw new Error('Invalid encoded address length')
	let value = 0n
	for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i])
	const tm = (value >> 17n) & 0xffffffffn
	const ip = ((value >> 49n) - tm) & 0xffffffffn
	const address = [0n, 8n, 16n, 24n].map((shift) => Number((ip >> shift) & 0xffn)).join('.')
	// Rust narrows to u16 after subtracting. Masking also matches release-mode wrapping.
	const port = Number(((value & 0xffffffn) - (tm & 0xffffn)) & 0xffffn)
	return { address, port }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length + b.length)
	out.set(a)
	out.set(b, a.length)
	return out
}

function counterNonce(counter: bigint): Uint8Array {
	const nonce = new Uint8Array(nacl.secretbox.nonceLength)
	for (let i = 0; i < 8; i++) { nonce[i] = Number(counter & 0xffn); counter >>= 8n }
	return nonce
}

/**
 * Server side of RustDesk's signed version-0 rendezvous key exchange.
 * offer/receive use unframed RendezvousMessage protobufs; seal/open use unframed payloads.
 * Version 0 intentionally retains the native single key for both directions. We do not
 * advertise split-key version 1: Node's createHash BLAKE2 options are not libsodium KDFs.
 * Authentication/state errors permanently close this object; callers must close the socket.
 */
export class RendezvousHandshake {
	private state: 'new' | 'offered' | 'ready' | 'failed' = 'new'
	private readonly signingPublic: Uint8Array
	private readonly ephemeralSecret: Uint8Array
	private readonly offerBytes: Uint8Array
	private symmetric: Uint8Array | undefined
	private sendCounter = 0n
	private receiveCounter = 0n

	constructor(signSecret: Uint8Array) {
		if (signSecret.length !== nacl.sign.secretKeyLength) throw new Error('Signing secret must be 64 bytes')
		const signer = nacl.sign.keyPair.fromSeed(signSecret.subarray(0, nacl.sign.seedLength))
		if (!nacl.verify(signer.publicKey, signSecret.subarray(nacl.sign.seedLength))) {
			signer.secretKey.fill(0)
			throw new Error('Signing secret contains an inconsistent public key')
		}
		this.signingPublic = signer.publicKey
		const ephemeral = nacl.box.keyPair()
		this.ephemeralSecret = ephemeral.secretKey
		// X25519 ignores bit 255. Signing that bit makes signedParams mandatory to new clients.
		ephemeral.publicKey[31] |= 0x80
		const params = KxParams.toBinary(KxParams.create({ pk: ephemeral.publicKey, version: 0 }))
		const exchange = KeyExchange.create({
			keys: [nacl.sign(ephemeral.publicKey, signer.secretKey)],
			version: 0,
			signedParams: nacl.sign(concat(KX_PARAMS_DOMAIN, params), signer.secretKey),
		})
		this.offerBytes = RendezvousMessage.toBinary(RendezvousMessage.create({
			union: { oneofKind: 'keyExchange', keyExchange: exchange },
		}))
		signer.secretKey.fill(0)
	}

	/** Ed25519 server public key, not the ephemeral X25519 key. */
	get publicKey(): Uint8Array { return this.signingPublic.slice() }
	get ready(): boolean { return this.state === 'ready' }

	offer(): Uint8Array {
		if (this.state !== 'new' && this.state !== 'offered') this.fail('Unexpected handshake offer')
		this.state = 'offered'
		return this.offerBytes.slice()
	}

	receive(frame: Uint8Array): void {
		if (this.state !== 'offered') this.fail('Unexpected key exchange reply')
		if (frame.length > MAX_FRAME_BYTES) this.fail('Key exchange exceeds signalling limit')
		let message: RendezvousMessage
		try { message = RendezvousMessage.fromBinary(frame) } catch { this.fail('Malformed key exchange reply') }
		if (message.union.oneofKind !== 'keyExchange') this.fail('Expected key exchange reply')
		const exchange = message.union.keyExchange
		if (exchange.version !== 0 || exchange.keys.length !== 2 || exchange.signedParams.length !== 0
			|| exchange.keys[0].length !== nacl.box.publicKeyLength
			|| exchange.keys[1].length !== nacl.secretbox.keyLength + nacl.box.overheadLength) {
			this.fail('Invalid key exchange parameters')
		}
		// nacl.box accepts low-order public keys; libsodium rejects their all-zero DH result.
		if (nacl.scalarMult(this.ephemeralSecret, exchange.keys[0]).every((b) => b === 0)) {
			this.fail('Invalid key exchange public key')
		}
		const key = nacl.box.open(exchange.keys[1], new Uint8Array(nacl.box.nonceLength), exchange.keys[0], this.ephemeralSecret)
		if (!key || key.length !== nacl.secretbox.keyLength) this.fail('Key exchange authentication failed')
		this.symmetric = key
		this.ephemeralSecret.fill(0)
		this.state = 'ready'
	}

	seal(plain: Uint8Array): Uint8Array {
		const key = this.requireKey()
		if (plain.length > MAX_FRAME_BYTES - nacl.secretbox.overheadLength) this.fail('Message exceeds signalling limit')
		if (this.sendCounter === MAX_COUNTER) this.fail('Send counter exhausted')
		return nacl.secretbox(plain, counterNonce(++this.sendCounter), key)
	}

	open(sealed: Uint8Array): Uint8Array {
		const key = this.requireKey()
		if (sealed.length > MAX_FRAME_BYTES) this.fail('Message exceeds signalling limit')
		// Native Encrypt::dec leaves raw keepalives alone without consuming a sequence number.
		if (sealed.length <= 1) return sealed.slice()
		if (sealed.length < nacl.secretbox.overheadLength) this.fail('Truncated encrypted message')
		if (this.receiveCounter === MAX_COUNTER) this.fail('Receive counter exhausted')
		const plain = nacl.secretbox.open(sealed, counterNonce(++this.receiveCounter), key)
		if (!plain) this.fail('Message authentication failed')
		return plain
	}

	private requireKey(): Uint8Array {
		if (this.state !== 'ready' || !this.symmetric) this.fail('Handshake is not ready')
		return this.symmetric
	}

	private fail(message: string): never {
		this.state = 'failed'
		this.ephemeralSecret.fill(0)
		this.symmetric?.fill(0)
		this.symmetric = undefined
		throw new Error(message)
	}
}
