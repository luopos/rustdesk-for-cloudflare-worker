/**
 * 设备密码的可逆加密（网页客户端「一键连」用）。
 *
 * 账号密码走 PBKDF2 单向 hash（见 `auth.ts`），设备密码不行：服务端要拿原文
 * 去跟设备握手，所以只能加密存。这里用 AES-256-GCM，全部走 WebCrypto，
 * 不引第三方库。
 *
 * 密钥不从 secret 直接用，而是过一遍 HKDF：secret 是给中继准入用的（可能被
 * 复用、可能被换），HKDF 把它摊成一把只属于「设备密码」这个用途的 32 字节
 * key。用途串写进 `info`，以后要再加别的加密字段就换 info，互不牵连。
 *
 * 每条密文额外绑定 AAD = `${userId}:${peerId}`：GCM 会把它算进 tag，换用户
 * 或换设备都解不开。所以即使有人把 A 行（同账号另一台设备）的密文搬到 B 行，
 * 也只会得到解密失败，而不是别人的密码。
 *
 * 密文格式：`v1.<base64url(iv)>.<base64url(ciphertext)>`
 */
import type { WorkerEnv } from './env'

/** 派生用的盐。改这个值等于让库里所有已存密码失效，别乱动。 */
const HKDF_SALT = 'rd-peer-cred-v1'
/** 用途串。同样：改了就是全库失效。 */
const HKDF_INFO = 'aes-gcm-256'
const IV_BYTES = 12
const SEALED_VERSION = 'v1'

/**
 * 取出加密用的主 secret。
 *
 * 优先级 `CRED_KEY` → `RELAY_KEY`：专门配了 CRED_KEY 就用它；没配就退回
 * RELAY_KEY，这样老部署升级上来不至于直接把「存密码」功能打死。
 * 两个都没有就抛——宁可 500 也不能用空串派生出一把人人可算的密钥。
 */
export function credentialSecret(env: Pick<WorkerEnv, 'CRED_KEY' | 'RELAY_KEY'>): string {
	const dedicated = env.CRED_KEY?.trim()
	if (dedicated) {
		return dedicated
	}
	const fallback = env.RELAY_KEY?.trim()
	if (fallback) {
		return fallback
	}
	throw new Error('缺少 CRED_KEY / RELAY_KEY，无法加密设备密码')
}

// --- base64url -------------------------------------------------------------
//
// Workers 有 btoa/atob，但没有 Buffer。手写转换，顺便保证输出是不带 padding
// 的 base64url（能直接塞进 URL、日志、JSON 都不用转义）。

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/

function bytesToBase64Url(bytes: Uint8Array): string {
	// 分块拼接：一次 fromCharCode(...bytes) 在长数据上会爆调用栈。
	let binary = ''
	const chunk = 0x8000
	for (let offset = 0; offset < bytes.length; offset += chunk) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** 非法输入返回 null，不抛——调用方一律当作「解不开」。 */
function base64UrlToBytes(value: string): Uint8Array | null {
	if (!BASE64URL_PATTERN.test(value)) {
		return null
	}
	const padded = value.replace(/-/g, '+').replace(/_/g, '/')
		+ '='.repeat((4 - (value.length % 4)) % 4)
	try {
		const binary = atob(padded)
		const bytes = new Uint8Array(binary.length)
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i)
		}
		return bytes
	} catch {
		return null
	}
}

// --- 密钥派生 --------------------------------------------------------------

async function deriveKey(secret: string): Promise<CryptoKey> {
	const encoder = new TextEncoder()
	const ikm = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		'HKDF',
		false,
		['deriveKey'],
	)
	return crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: encoder.encode(HKDF_SALT),
			info: encoder.encode(HKDF_INFO),
		},
		ikm,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt'],
	)
}

// --- 对外接口 --------------------------------------------------------------

/**
 * 加密设备密码。`aad` 由调用方传 `${userId}:${peerId}`，参与 GCM 认证。
 * 空明文也能加密（格式合法），但 API 层不允许存空密码。
 */
export async function sealPassword(secret: string, aad: string, plaintext: string): Promise<string> {
	const key = await deriveKey(secret)
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
	const ciphertext = await crypto.subtle.encrypt(
		{
			name: 'AES-GCM',
			iv,
			additionalData: new TextEncoder().encode(aad),
		},
		key,
		new TextEncoder().encode(plaintext),
	)
	return [
		SEALED_VERSION,
		bytesToBase64Url(iv),
		bytesToBase64Url(new Uint8Array(ciphertext)),
	].join('.')
}

/**
 * 解密。任何异常（格式不对、AAD 不匹配、secret 换了、数据被改）都返回
 * `null`，绝不抛：调用方只需要区分「解开了」和「解不开」两种情况，
 * 抛异常会把一条脏数据变成 500 雪崩。
 */
export async function openPassword(
	secret: string,
	aad: string,
	sealed: string,
): Promise<string | null> {
	if (typeof sealed !== 'string' || sealed.length === 0) {
		return null
	}
	const parts = sealed.split('.')
	if (parts.length !== 3 || parts[0] !== SEALED_VERSION) {
		return null
	}
	const iv = base64UrlToBytes(parts[1])
	const ciphertext = base64UrlToBytes(parts[2])
	if (!iv || iv.length !== IV_BYTES || !ciphertext || ciphertext.length === 0) {
		return null
	}
	try {
		const key = await deriveKey(secret)
		const plaintext = await crypto.subtle.decrypt(
			{
				name: 'AES-GCM',
				iv,
				additionalData: new TextEncoder().encode(aad),
			},
			key,
			ciphertext,
		)
		return new TextDecoder().decode(plaintext)
	} catch {
		return null
	}
}

/**
 * AAD 的唯一构造点，别在别处手拼字符串——拼法一变，全库密码都解不开。
 *
 * 两侧都是服务端生成的 UUID，不会出现 `:`，所以直接拼不存在歧义。
 */
export function peerCredentialAad(userId: string, peerRowId: string): string {
	return `${userId}:${peerRowId}`
}
