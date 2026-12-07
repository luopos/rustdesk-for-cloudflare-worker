/**
 * 会话层的密码学：和 RustDesk 1.5.x 的 `secure_connection` 对齐。
 *
 * 协议（`libs/base/protos/message.proto` + `hbb_common/src/tcp.rs`）：
 *
 * 1. 被控端先发 `Message.signed_id`，内容是 `sign(IdPk{id, pk, kx_version})`
 *    （sodium 的签名是 `sig(64) || message`）。`pk` 是 curve25519 box 公钥。
 * 2. 控制端生成一次性 box 密钥对，用 `box_seal(key, nonce=0)` 把随机
 *    secretbox 密钥封给对端，回 `Message.public_key`。
 * 3. 之后整条连接用 secretbox 加密，nonce = 8 字节小端序号，**从 1 开始**，
 *    收发各自独立计数。
 *
 * `kx_version`：对端 advertise 1（分方向派生密钥），但 0（单密钥）也被接受，
 * 而且省掉 blake2b 派生。这里固定回 0 —— `set_negotiated_key` 里
 * `match t.picked { 0 => set_key, 1 => set_key_split }` 两条路都通。
 */
import sodium from 'libsodium-wrappers'

export const SECRETBOX_KEY_BYTES = 32
const NONCE_BYTES = 24

export async function initCrypto(): Promise<void> {
	await sodium.ready
}

export function randomBytes(length: number): Uint8Array {
	return sodium.randombytes_buf(length)
}

export function toBase64(bytes: Uint8Array): string {
	return sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL)
}

export function fromBase64(text: string): Uint8Array {
	return sodium.from_base64(text.trim(), sodium.base64_variants.ORIGINAL)
}

/**
 * `Encrypt::get_nonce(seqnum)`：24 字节 nonce 的前 8 字节放小端序号，其余为 0。
 */
function nonceFor(seq: number): Uint8Array {
	const nonce = new Uint8Array(NONCE_BYTES)
	new DataView(nonce.buffer).setBigUint64(0, BigInt(seq), true)
	return nonce
}

/** 对应 `hbb_common::tcp::Encrypt`。收发各有一个从 0 起、用前自增的计数器。 */
export class FrameCipher {
	private sendSeq = 0
	private recvSeq = 0

	constructor(private readonly key: Uint8Array) {}

	seal(plain: Uint8Array): Uint8Array {
		this.sendSeq += 1
		return sodium.crypto_secretbox_easy(plain, nonceFor(this.sendSeq), this.key)
	}

	/** Throws when the MAC does not verify — a corrupt or replayed frame. */
	open(sealed: Uint8Array): Uint8Array {
		this.recvSeq += 1
		return sodium.crypto_secretbox_open_easy(sealed, nonceFor(this.recvSeq), this.key)
	}
}

/**
 * `create_symmetric_key_msg(their_pk_b)`：一次性 box 密钥对 + 随机 secretbox 密钥，
 * 用 nonce 全 0 把密钥封给对端。
 */
export function createSymmetricKeyMsg(theirPk: Uint8Array): {
	ourPk: Uint8Array
	sealedKey: Uint8Array
	key: Uint8Array
} {
	const pair = sodium.crypto_box_keypair()
	const key = sodium.crypto_secretbox_keygen()
	const sealedKey = sodium.crypto_box_easy(
		key,
		new Uint8Array(sodium.crypto_box_NONCEBYTES),
		theirPk,
		pair.privateKey,
	)
	return { ourPk: pair.publicKey, sealedKey, key }
}

/**
 * `sign::verify(signed, pk)`：sodium 的签名格式是 `sig || message`，
 * `crypto_sign_open` 校验并返回 message。验不过就抛，调用方不要吞。
 */
export function verifySigned(signed: Uint8Array, publicKey: Uint8Array): Uint8Array {
	const message = sodium.crypto_sign_open(signed, publicKey)
	if (!message) {
		throw new Error('签名校验失败')
	}
	return message
}

export function ed25519PublicKey(base64Key: string): Uint8Array {
	const key = fromBase64(base64Key)
	if (key.length !== sodium.crypto_sign_PUBLICKEYBYTES) {
		throw new Error('服务器公钥长度不对')
	}
	return key
}
