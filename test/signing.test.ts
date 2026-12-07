import { describe, expect, it } from 'vitest'
import { encodeIdPk, ServerSigner } from '../src/signing'

/**
 * 生成一个真实的 Ed25519 密钥对，导出成原生 hbbs 使用的 64 字节 secret key 格式
 * (32 字节 seed + 32 字节公钥)。用假数据会导致验签失败，因为公钥必须是 seed 推导出来的。
 */
async function realKeyPair(): Promise<{ secretBase64: string; publicBase64: string }> {
	const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
		'sign',
		'verify',
	])) as CryptoKeyPair
	const pkcs8 = new Uint8Array(
		(await crypto.subtle.exportKey('pkcs8', kp.privateKey)) as ArrayBuffer,
	)
	// PKCS#8 末尾 32 字节就是 seed
	const seed = pkcs8.subarray(pkcs8.length - 32)
	const pub = new Uint8Array((await crypto.subtle.exportKey('raw', kp.publicKey)) as ArrayBuffer)

	const secret = new Uint8Array(64)
	secret.set(seed, 0)
	secret.set(pub, 32)

	const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
	return { secretBase64: toB64(secret), publicBase64: toB64(pub) }
}

describe('encodeIdPk', () => {
	it('编码 id 和 pk 两个字段', () => {
		const pk = new Uint8Array([1, 2, 3])
		const encoded = encodeIdPk('abc', pk)

		// field1 tag | len | "abc" | field2 tag | len | pk
		expect([...encoded]).toEqual([
			0x0a, 0x03, 0x61, 0x62, 0x63,
			0x12, 0x03, 0x01, 0x02, 0x03,
		])
	})

	it('空 pk 时省略第二个字段', () => {
		const encoded = encodeIdPk('ab', new Uint8Array(0))
		expect([...encoded]).toEqual([0x0a, 0x02, 0x61, 0x62])
	})

	it('长度超过 127 的 pk 使用多字节 varint', () => {
		const pk = new Uint8Array(200).fill(9)
		const encoded = encodeIdPk('x', pk)
		// [0x0a, 0x01, 'x'] 之后是 pk 字段: tag(0x12) + varint(200)=0xc8 0x01
		expect(encoded[0]).toBe(0x0a)
		expect(encoded[1]).toBe(0x01)
		expect(encoded[2]).toBe(0x78) // 'x'
		expect(encoded[3]).toBe(0x12)
		expect(encoded[4]).toBe(0xc8)
		expect(encoded[5]).toBe(0x01)
		expect(encoded.length).toBe(6 + 200)
	})
})

describe('ServerSigner', () => {
	it('非 base64 或长度不对的 secret 返回 null', async () => {
		expect(await ServerSigner.fromSecret(undefined)).toBeNull()
		expect(await ServerSigner.fromSecret('')).toBeNull()
		expect(await ServerSigner.fromSecret('plain-shared-secret')).toBeNull()
	})

	it('从 64 字节 secret 推导出的公钥就是后 32 字节', async () => {
		const { secretBase64, publicBase64 } = await realKeyPair()
		const signer = await ServerSigner.fromSecret(secretBase64)
		expect(signer).not.toBeNull()
		expect(signer!.publicKeyBase64).toBe(publicBase64)
	})

	it('签名能被对应公钥验证通过', async () => {
		const { secretBase64 } = await realKeyPair()
		const signer = await ServerSigner.fromSecret(secretBase64)
		expect(signer).not.toBeNull()

		const peerPk = btoa(String.fromCharCode(...new Uint8Array(32).fill(0xab)))
		const signed = await signer!.signIdPk('123456789', peerPk)

		// sodiumoxide 语义: signature(64) || message
		const payload = encodeIdPk('123456789', new Uint8Array(32).fill(0xab))
		expect(signed.length).toBe(64 + payload.length)
		expect(await signer!.verify(signed)).toBe(true)
	})

	it('返回值必须是 signature||message 形式，客户端靠这个直接 verify', async () => {
		const { secretBase64 } = await realKeyPair()
		const signer = await ServerSigner.fromSecret(secretBase64)

		const peerId = '1959756361'
		const peerPkBytes = new Uint8Array(32).fill(0x77)
		const peerPk = btoa(String.fromCharCode(...peerPkBytes))
		const signed = await signer!.signIdPk(peerId, peerPk)

		// 模拟客户端 decode_id_pk: 拆分后 message 必须是合法 IdPk 且 id 正确
		const message = signed.subarray(64)
		expect([...message]).toEqual([...encodeIdPk(peerId, peerPkBytes)])

		// 且前 64 字节签名对该 message 有效
		const pubBytes = Uint8Array.from(atob(signer!.publicKeyBase64), (c) => c.charCodeAt(0))
		const pubKey = await crypto.subtle.importKey(
			'raw',
			pubBytes,
			{ name: 'Ed25519' },
			false,
			['verify'],
		)
		expect(
			await crypto.subtle.verify({ name: 'Ed25519' }, pubKey, signed.subarray(0, 64), message),
		).toBe(true)
	})

	it('篡改的 message 无法通过验证', async () => {
		const { secretBase64 } = await realKeyPair()
		const signer = await ServerSigner.fromSecret(secretBase64)
		const peerPk = btoa(String.fromCharCode(...new Uint8Array(32).fill(0xcd)))
		const signed = await signer!.signIdPk('123456789', peerPk)

		// 改动 message 最后一个字节
		const tampered = new Uint8Array(signed)
		tampered[tampered.length - 1] ^= 0xff
		expect(await signer!.verify(tampered)).toBe(false)
	})
})
