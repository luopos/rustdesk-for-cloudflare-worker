/**
 * 设备密码的挑战响应。
 *
 * 被控端不会直接比对明文。它在登录前先发一条 `Message.hash`，带着两个字段：
 *
 *   salt      —— 该设备永久密码的盐值
 *   challenge —— 每次连接新生成的随机串
 *
 * 客户端要回的是一个**两次 SHA-256** 的结果（`client.rs::handle_login_from_ui`）：
 *
 *   h1  = SHA256(UTF8(password) ++ UTF8(hash.salt))
 *   res = SHA256(h1 的 32 字节原始值 ++ UTF8(hash.challenge))
 *
 * 两个容易踩的点：
 *
 * 1. 中间结果**不能**转成 hex/base64 再参与第二次哈希，必须是 32 字节裸值。
 *    拿去当字符串哈希是最常见的错法，表现就是「密码明明对却被拒」。
 * 2. `salt` / `challenge` 是 UTF-8 字符串，空串也照常参与拼接。
 *
 * 空密码不走这套：原协议里空密码表示「让对方人工点接受」，直接发空字节。
 */
export interface PasswordChallenge {
	salt: string
	challenge: string
}

const encoder = new TextEncoder()

async function sha256(input: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', input as unknown as ArrayBuffer))
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length + b.length)
	out.set(a)
	out.set(b, a.length)
	return out
}

/** 服务端存的是 `h1`；这里单独导出，方便测试和「记住密码」这类场景复用。 */
export async function permanentPasswordH1(password: string, salt: string): Promise<Uint8Array> {
	return sha256(concat(encoder.encode(password), encoder.encode(salt)))
}

/**
 * 算出应该塞进 `LoginRequest.password` 的字节。
 *
 * `password` 必须是用户输入的**明文**；设备上存的哈希不适用于这里，
 * 因为我们不知道它的 salt（salt 只有被控端知道，随 `Message.hash` 下发）。
 */
export async function passwordProof(
	password: string,
	challenge: PasswordChallenge,
): Promise<Uint8Array> {
	if (password === '') {
		return new Uint8Array(0)
	}
	const h1 = await permanentPasswordH1(password, challenge.salt)
	return sha256(concat(h1, encoder.encode(challenge.challenge)))
}
