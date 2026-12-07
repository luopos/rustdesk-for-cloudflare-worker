/**
 * 用服务端 Ed25519 私钥给对端 pk 签名。
 *
 * 原生 hbbs 在 RelayResponse / PunchHoleResponse 里回填 `pk` 字段，内容是
 * `sign::sign(IdPk{ id, pk }.write_to_bytes(), server_sk)` 的结果。客户端拿到后
 * 用配置里的 Key(服务端公钥) 验证签名，确认对端身份真实，才会走加密握手。
 *
 * 不做这一步，客户端会弹出「非安全连接 / 无法验证端到端加密」，并且因为拿不到
 * 对端公钥而无法协商会话密钥，画面就黑屏。
 *
 * 参考 rustdesk-server/src/rendezvous_server.rs 的 `get_pk()`。
 */
import { base64ToBytes, bytesToBase64 } from './protocol-utils'

/** PKCS#8 前缀，把 32 字节 Ed25519 seed 包装成 importKey 能吃的格式。 */
const PKCS8_ED25519_PREFIX = new Uint8Array([
	0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70,
	0x04, 0x22, 0x04, 0x20,
])

function varint(value: number): Uint8Array {
	const bytes: number[] = []
	let remaining = value
	while (remaining >= 0x80) {
		bytes.push((remaining & 0x7f) | 0x80)
		remaining >>>= 7
	}
	bytes.push(remaining)
	return new Uint8Array(bytes)
}

/**
 * 手写 `IdPk` 的 protobuf 序列化。
 *
 *    message IdPk { string id = 1; bytes pk = 2; }
 *
 * 引入 485KB 的 hbbs-message.ts 只为了两个字段不划算。
 */
export function encodeIdPk(id: string, pk: Uint8Array): Uint8Array {
	const idBytes = new TextEncoder().encode(id)
	const chunks: Uint8Array[] = []

	// field 1, wire type 2 (length-delimited)
	chunks.push(new Uint8Array([0x0a]), varint(idBytes.length), idBytes)
	// field 2, wire type 2
	if (pk.length > 0) {
		chunks.push(new Uint8Array([0x12]), varint(pk.length), pk)
	}

	const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
	const out = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		out.set(chunk, offset)
		offset += chunk.length
	}
	return out
}

/**
 * 从配置的 secret 里解析出可用的 Ed25519 私钥和对应的公钥。
 *
 * 只有 64 字节的 base64 secret key（32 字节 seed + 32 字节公钥）才能签名；
 * 普通的共享字符串没有私钥，返回 null，调用方应当跳过签名（客户端会走
 * 非加密路径，和原生 hbbs 在 key 是共享字符串时的行为一致）。
 */
export class ServerSigner {
	private constructor(
		private readonly privateKey: CryptoKey,
		readonly publicKeyBase64: string,
	) { }

	static async fromSecret(secret: string | undefined): Promise<ServerSigner | null> {
		const trimmed = secret?.trim()
		if (!trimmed) {
			return null
		}

		const bytes = base64ToBytes(trimmed)
		if (!bytes || bytes.length !== 64) {
			return null
		}

		const seed = bytes.subarray(0, 32)
		const publicKey = bytes.subarray(32)

		const pkcs8 = new Uint8Array(PKCS8_ED25519_PREFIX.length + seed.length)
		pkcs8.set(PKCS8_ED25519_PREFIX, 0)
		pkcs8.set(seed, PKCS8_ED25519_PREFIX.length)

		try {
			const privateKey = await crypto.subtle.importKey(
				'pkcs8',
				pkcs8,
				{ name: 'Ed25519' },
				false,
				['sign'],
			)
			return new ServerSigner(privateKey, bytesToBase64(publicKey))
		} catch {
			return null
		}
	}

	/**
	 * 生成 `IdPk{ id, pk }` 的签名，和原生 hbbs 的 `get_pk()` 字节级一致。
	 *
	 * 关键：返回的是 **签名 || 消息**(64 + len 字节)，不是单独 64 字节签名。
	 * sodiumoxide 的 `sign::sign()` 就是这个语义，客户端用 `sign::verify(signed, pk)`
	 * 直接吃这个拼接串，自己拆不开。只发 64 字节签名客户端会报
	 * "invalid public key from rendezvous server"。
	 *
	 * @param peerId 被控端 ID
	 * @param peerPkBase64 被控端公钥(base64)，来自 RegisterPk 时上报的 pk
	 */
	async signIdPk(peerId: string, peerPkBase64: string): Promise<Uint8Array> {
		const peerPk = base64ToBytes(peerPkBase64) ?? new Uint8Array(0)
		const payload = encodeIdPk(peerId, peerPk)
		const signature = new Uint8Array(
			await crypto.subtle.sign({ name: 'Ed25519' }, this.privateKey, payload),
		)

		// sodiumoxide 兼容：signature || message
		const out = new Uint8Array(signature.length + payload.length)
		out.set(signature, 0)
		out.set(payload, signature.length)
		return out
	}

	/** 验证签名，仅用于自测与排障。input 为 signature||message 的拼接串。 */
	async verify(input: Uint8Array): Promise<boolean> {
		if (input.length <= 64) {
			return false
		}
		const signature = input.subarray(0, 64)
		const payload = input.subarray(64)
		const rawPublicKey = base64ToBytes(this.publicKeyBase64)
		if (!rawPublicKey) {
			return false
		}
		const verifyKey = await crypto.subtle.importKey(
			'raw',
			rawPublicKey,
			{ name: 'Ed25519' },
			false,
			['verify'],
		)
		return crypto.subtle.verify({ name: 'Ed25519' }, verifyKey, signature, payload)
	}
}

const cache = new WeakMap<object, Promise<ServerSigner | null>>()

/**
 * 按 env 对象缓存 signer，避免每个连接都重新 importKey。
 * Workers 的 isolate 复用特性让这个缓存很有效。
 */
export function getServerSigner(
	env: object,
	secret: string | undefined,
): Promise<ServerSigner | null> {
	let pending = cache.get(env)
	if (!pending) {
		pending = ServerSigner.fromSecret(secret)
		cache.set(env, pending)
	}
	return pending
}
