/**
 * 账号系统的密码学与 Cookie 处理。
 *
 * 只用 WebCrypto，不引依赖：
 * - 密码：PBKDF2-HMAC-SHA256，每用户独立 16 字节 salt，迭代次数写在 hash 串里，
 *   以后调高迭代次数不影响老用户登录。
 * - 会话：32 字节随机 token 放 Cookie，数据库只存它的 SHA-256。
 *   这样即使 D1 被拖走，也无法拿库里的值直接冒充登录。
 */
import { base64ToBytes, bytesToBase64 } from './protocol-utils'

export const SESSION_COOKIE = 'rd_console_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const DEFAULT_PBKDF2_ITERATIONS = 100_000
const MAX_PBKDF2_ITERATIONS = 1_000_000
const PASSWORD_HASH_PREFIX = 'pbkdf2-sha256'
const SALT_BYTES = 16
const DERIVED_BITS = 256

/**
 * 密码策略：最低 6 位，且必须同时含小写、大写、数字。
 *
 * 6 位混合字符的熵并不高（远低于 10 位纯随机），这里只是按需求实现；
 * 真正的强度靠 PBKDF2 10 万次迭代拖慢离线爆破。
 */
export const MIN_PASSWORD_LENGTH = 6
export const MAX_PASSWORD_LENGTH = 200
export const MIN_USERNAME_LENGTH = 2
export const MAX_USERNAME_LENGTH = 24
export const MAX_DISPLAY_NAME_LENGTH = 60

/** 字母（任意语种）、数字、下划线、点、短横线；不含空白和符号。 */
const USERNAME_PATTERN = /^[\p{L}\p{N}_.-]+$/u
const HAS_LOWER = /\p{Ll}/u
const HAS_UPPER = /\p{Lu}/u
const HAS_DIGIT = /[0-9]/

/** 用户名大小写不敏感：统一小写后再比对和入库。 */
export function normalizeUsername(value: string): string {
	return value.trim().toLowerCase()
}

export function isValidUsername(value: string): boolean {
	return value.length >= MIN_USERNAME_LENGTH
		&& value.length <= MAX_USERNAME_LENGTH
		&& USERNAME_PATTERN.test(value)
}

/** Returns a human-readable problem, or null when the password is acceptable. */
export function passwordProblem(password: string): string | null {
	if (password.length < MIN_PASSWORD_LENGTH) {
		return `密码至少 ${MIN_PASSWORD_LENGTH} 位`
	}
	if (password.length > MAX_PASSWORD_LENGTH) {
		return `密码最多 ${MAX_PASSWORD_LENGTH} 位`
	}
	if (!HAS_LOWER.test(password)) {
		return '密码要包含小写字母'
	}
	if (!HAS_UPPER.test(password)) {
		return '密码要包含大写字母'
	}
	if (!HAS_DIGIT.test(password)) {
		return '密码要包含数字'
	}
	return null
}

export function readPbkdf2Iterations(configured: string | undefined): number {
	const parsed = Number(configured)
	if (!Number.isInteger(parsed) || parsed < 10_000 || parsed > MAX_PBKDF2_ITERATIONS) {
		return DEFAULT_PBKDF2_ITERATIONS
	}
	return parsed
}

async function derivePasswordHash(
	password: string,
	salt: Uint8Array,
	iterations: number,
): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(password),
		'PBKDF2',
		false,
		['deriveBits'],
	)
	const bits = await crypto.subtle.deriveBits(
		{ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
		key,
		DERIVED_BITS,
	)
	return new Uint8Array(bits)
}

export async function hashPassword(
	password: string,
	iterations: number = DEFAULT_PBKDF2_ITERATIONS,
): Promise<string> {
	const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES))
	const derived = await derivePasswordHash(password, salt, iterations)
	return [
		PASSWORD_HASH_PREFIX,
		String(iterations),
		bytesToBase64(salt),
		bytesToBase64(derived),
	].join('$')
}

/**
 * Constant-time verification. Returns false for any malformed stored value
 * rather than throwing, so a corrupted row cannot turn into a 500 on login.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
	const parts = stored.split('$')
	if (parts.length !== 4 || parts[0] !== PASSWORD_HASH_PREFIX) {
		return false
	}
	const iterations = Number(parts[1])
	if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_PBKDF2_ITERATIONS) {
		return false
	}
	const salt = base64ToBytes(parts[2])
	const expected = base64ToBytes(parts[3])
	if (!salt || !expected || expected.length === 0) {
		return false
	}

	const actual = await derivePasswordHash(password, salt, iterations)
	if (actual.length !== expected.length) {
		return false
	}
	let difference = 0
	for (let i = 0; i < actual.length; i++) {
		difference |= actual[i] ^ expected[i]
	}
	return difference === 0
}

export function newSessionToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32))
	let binary = ''
	for (const byte of bytes) {
		binary += String.fromCharCode(byte)
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function hashSessionToken(token: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
	return [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('')
}

function readCookie(request: Request, name: string): string | null {
	const header = request.headers.get('Cookie')
	if (!header) {
		return null
	}
	for (const part of header.split(';')) {
		const index = part.indexOf('=')
		if (index < 0) {
			continue
		}
		if (part.slice(0, index).trim() !== name) {
			continue
		}
		return part.slice(index + 1).trim()
	}
	return null
}

/**
 * Session token from either the cookie (browser console) or an
 * `Authorization: Bearer` header (curl / scripts).
 */
export function readSessionToken(request: Request): string | null {
	const header = request.headers.get('Authorization')
	if (header) {
		const match = /^Bearer\s+(.+)$/i.exec(header.trim())
		if (match) {
			const token = match[1].trim()
			if (token.length > 0) {
				return token
			}
		}
	}
	const cookie = readCookie(request, SESSION_COOKIE)
	return cookie && cookie.length > 0 ? cookie : null
}

export function sessionCookie(token: string, maxAgeSeconds: number): string {
	return [
		`${SESSION_COOKIE}=${token}`,
		'Path=/',
		'HttpOnly',
		'Secure',
		'SameSite=Lax',
		`Max-Age=${maxAgeSeconds}`,
	].join('; ')
}

export function clearSessionCookie(): string {
	return [
		`${SESSION_COOKIE}=`,
		'Path=/',
		'HttpOnly',
		'Secure',
		'SameSite=Lax',
		'Max-Age=0',
	].join('; ')
}
