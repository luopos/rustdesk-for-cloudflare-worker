/**
 * 账号独立的 Ed25519 身份根与原生客户端设备所有权。
 *
 * public_key 是公开的验签材料，不是认证 token。私钥只以 AES-GCM 密文落库，
 * 不进入响应、日志或全局 signer；账号间不能共享旧部署的身份根。
 */
import { openPassword, sealPassword } from './credential'
import type { WorkerEnv } from './env'
import { base64ToBytes, bytesToBase64 } from './protocol-utils'
import { ServerSigner } from './signing'

interface AccountKeyRow {
	user_id: string
	public_key: string
	secret_enc: string
	created_at: number
}

export interface DeviceAccount {
	userId: string
	uuid: string
}

const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/
const PEER_ID_PATTERN = /^[A-Za-z0-9_-]{2,64}$/
const MAX_UUID_LENGTH = 128
const SIGNER_ERROR = '账号签名密钥不可用'

/** 账号身份根必须由独立 CRED_KEY 加密，不能回退到客户端已知的 RELAY_KEY。 */
function accountEncryptionSecret(env: WorkerEnv): string {
	const secret = env.CRED_KEY?.trim()
	if (!secret) throw new Error('缺少独立 CRED_KEY，无法使用账号签名密钥')
	return secret
}

/** 特定用途 + 账号 + 公钥均参与 GCM 认证，防止跨行、跨用途搬运密文。 */
function accountKeyAad(userId: string, publicKey: string): string {
	return JSON.stringify(['rd-account-key-v1', userId, publicKey])
}

function isPublicKey(value: string): boolean {
	if (!PUBLIC_KEY_PATTERN.test(value)) return false
	const bytes = base64ToBytes(value)
	return bytes?.length === 32 && bytesToBase64(bytes) === value
}

function requireUserId(userId: string): void {
	if (typeof userId !== 'string' || userId.length === 0) {
		throw new Error('缺少账号 ID')
	}
}

function readAccountKey(env: WorkerEnv, userId: string): Promise<AccountKeyRow | null> {
	return env.DB.prepare(
		'SELECT user_id, public_key, secret_enc, created_at FROM account_keys WHERE user_id = ?',
	).bind(userId).first<AccountKeyRow>()
}

function checkedRow(row: AccountKeyRow): AccountKeyRow {
	if (!isPublicKey(row.public_key) || typeof row.secret_enc !== 'string' || !row.secret_enc) {
		throw new Error(SIGNER_ERROR)
	}
	return row
}

/** 随机标准 Ed25519，64 字节 secret 的布局与 sodium/hbbs 一致：seed || public。 */
async function generateSealedKey(env: WorkerEnv, userId: string): Promise<{
	publicKey: string
	secretEnc: string
}> {
	const encryptionSecret = accountEncryptionSecret(env)
	const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair
	const [privateBuffer, publicBuffer] = await Promise.all([
		crypto.subtle.exportKey('pkcs8', pair.privateKey),
		crypto.subtle.exportKey('raw', pair.publicKey),
	])
	const pkcs8 = new Uint8Array(privateBuffer as ArrayBuffer)
	const publicBytes = new Uint8Array(publicBuffer as ArrayBuffer)
	const secretBytes = new Uint8Array(64)
	try {
		// RFC 8410 的 Ed25519 PKCS#8 是 16 字节头 + 32 字节 seed。
		if (pkcs8.length !== 48 || publicBytes.length !== 32) {
			throw new Error(SIGNER_ERROR)
		}
		secretBytes.set(pkcs8.subarray(16), 0)
		secretBytes.set(publicBytes, 32)
		const publicKey = bytesToBase64(publicBytes)
		const secretEnc = await sealPassword(
			encryptionSecret,
			accountKeyAad(userId, publicKey),
			bytesToBase64(secretBytes),
		)
		return { publicKey, secretEnc }
	} finally {
		pkcs8.fill(0)
		secretBytes.fill(0)
	}
}

async function ensureAccountKeyRow(env: WorkerEnv, userId: string): Promise<AccountKeyRow> {
	requireUserId(userId)
	// 已有身份根也不能在缺少独立主密钥时继续提供「配置正常」的假象。
	accountEncryptionSecret(env)
	const existing = await readAccountKey(env, userId)
	if (existing) return checkedRow(existing)

	const generated = await generateSealedKey(env, userId)
	await env.DB.prepare(
		`INSERT OR IGNORE INTO account_keys (user_id, public_key, secret_enc, created_at)
		 VALUES (?, ?, ?, ?)`,
	).bind(userId, generated.publicKey, generated.secretEnc, Date.now()).run()

	// 并发生成时只承认真正落库的胜者，绝不能返回本请求被 IGNORE 的候选 key。
	const persisted = await readAccountKey(env, userId)
	if (!persisted) throw new Error(SIGNER_ERROR)
	return checkedRow(persisted)
}

/** 懒生成并返回公开的账号 Key；永远不返回私钥或私钥密文。 */
export async function ensureAccountKey(env: WorkerEnv, userId: string): Promise<string> {
	return (await ensureAccountKeyRow(env, userId)).public_key
}

/**
 * signer 缓存，按 env 对象隔离，并用有界 LRU + TTL 防止长期运行的 isolate
 * 无限累积账号（含已删账号）的 CryptoKey。
 *
 * 缓存条目带着派生时的密文/公钥/CRED_KEY 摘要：每次仍读一次 D1 行做对比，
 * 但命中时跳过 HKDF + AES-GCM 解密 + importKey + 自签自验这一串 WebCrypto 操作。
 * 摘要而不是原始 CRED_KEY 留在内存里；条目不一致（密文被篡改、跨行搬运、
 * 换 CRED_KEY、过期）就删除旧条目并重新派生，照常 fail closed。
 */
interface CachedAccountSigner {
	publicKey: string
	secretEnc: string
	credKeyFingerprint: string
	signer: ServerSigner
	cachedAt: number
}
const SIGNER_CACHE_MAX_ENTRIES = 128
const SIGNER_CACHE_TTL_MS = 5 * 60_000
const signerCache = new WeakMap<object, Map<string, CachedAccountSigner>>()

async function sha256Hex(value: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
	return [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('')
}

/**
 * 只用指定账号的密文构建 signer。配置变更、篡改、跨行搬运和不配对的 seed/public
 * 全部抛错；不回退全局 key、不跳过签名，也不自动换掉已下发的身份根。
 */
export async function accountSigner(env: WorkerEnv, userId: string): Promise<ServerSigner> {
	const row = await ensureAccountKeyRow(env, userId)
	const credKey = accountEncryptionSecret(env)
	const credKeyFingerprint = await sha256Hex(credKey)
	const perEnv = signerCache.get(env)
	const cached = perEnv?.get(userId)
	const now = Date.now()
	if (cached && cached.publicKey === row.public_key
		&& cached.secretEnc === row.secret_enc
		&& cached.credKeyFingerprint === credKeyFingerprint
		&& now - cached.cachedAt < SIGNER_CACHE_TTL_MS) {
		// Map 的插入顺序就是 LRU 顺序；命中后挪到队尾。
		if (perEnv) {
			perEnv.delete(userId)
			perEnv.set(userId, cached)
		}
		return cached.signer
	}
	// 过期/失配条目不再持有旧 CryptoKey；下面失败也要清掉。
	perEnv?.delete(userId)

	const secret = await openPassword(
		credKey,
		accountKeyAad(userId, row.public_key),
		row.secret_enc,
	)
	if (secret === null) throw new Error(SIGNER_ERROR)
	const bytes = base64ToBytes(secret)
	try {
		if (!bytes || bytes.length !== 64 || bytesToBase64(bytes) !== secret
			|| bytesToBase64(bytes.subarray(32)) !== row.public_key) {
			throw new Error(SIGNER_ERROR)
		}
		const signer = await ServerSigner.fromSecret(secret)
		if (!signer || signer.publicKeyBase64 !== row.public_key) throw new Error(SIGNER_ERROR)
		// fromSecret 只 import seed，并不证明末尾 public 对应它；显式自验防止错配。
		const proof = await signer.signIdPk('account-key-validation', row.public_key)
		if (!await signer.verify(proof)) throw new Error(SIGNER_ERROR)
		let cache = signerCache.get(env)
		if (!cache) {
			cache = new Map()
			signerCache.set(env, cache)
		}
		cache.set(userId, {
			publicKey: row.public_key,
			secretEnc: row.secret_enc,
			credKeyFingerprint,
			signer,
			cachedAt: Date.now(),
		})
		while (cache.size > SIGNER_CACHE_MAX_ENTRIES) {
			const oldest = cache.keys().next().value
			if (oldest === undefined) break
			cache.delete(oldest)
		}
		return signer
	} catch {
		throw new Error(SIGNER_ERROR)
	} finally {
		bytes?.fill(0)
	}
}

/** 只认可数据库里的账号公钥；任何共享字符串、私钥或旧全局 key 都不会被映射。 */
export async function findAccountByPublicKey(env: WorkerEnv, key: string): Promise<string | null> {
	if (typeof key !== 'string') return null
	const publicKey = key.trim()
	if (!isPublicKey(publicKey)) return null
	const row = await env.DB.prepare('SELECT user_id FROM account_keys WHERE public_key = ?')
		.bind(publicKey).first<{ user_id: string }>()
	return row?.user_id ?? null
}

export class AccountDeviceConflictError extends Error {
	constructor() {
		super('设备已绑定其他账号')
		this.name = 'AccountDeviceConflictError'
	}
}

export class AccountDeviceValidationError extends Error {
	constructor() {
		super('设备标识不合法：ID 需为 2–64 位字母、数字、下划线或短横线，UUID 需为 1–128 位非空文本')
		this.name = 'AccountDeviceValidationError'
	}
}

/**
 * 仅供成功身份校验后的登录/currentUser 调用。此绑定是账号的设备归属声明，
 * 不证明设备私钥/硬件控制权；首次认领仍需受控注册环境，不能当成设备 attestation。
 * 唯一 peer_id 在 SQL 内原子裁决；
 * 更新分支绝不改 user_id，避免并发或先查后写让另一账号抢占已有设备。
 */
export async function bindAccountDevice(
	env: WorkerEnv,
	userId: string,
	peerId: string,
	uuid: string,
): Promise<void> {
	requireUserId(userId)
	const normalizedUuid = typeof uuid === 'string' ? uuid.trim() : ''
	if (typeof peerId !== 'string' || !PEER_ID_PATTERN.test(peerId)
		|| !normalizedUuid || normalizedUuid.length > MAX_UUID_LENGTH) {
		throw new AccountDeviceValidationError()
	}
	const now = Date.now()
	await env.DB.prepare(
		`INSERT INTO account_devices (peer_id, user_id, uuid, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(peer_id) DO UPDATE SET
		   uuid = excluded.uuid,
		   updated_at = excluded.updated_at
		 WHERE account_devices.user_id = excluded.user_id`,
	).bind(peerId, userId, normalizedUuid, now, now).run()

	const bound = await findDeviceAccount(env, peerId)
	if (!bound) throw new Error('无法绑定设备')
	if (bound.userId !== userId) throw new AccountDeviceConflictError()
}

export async function findDeviceAccount(env: WorkerEnv, peerId: string): Promise<DeviceAccount | null> {
	if (typeof peerId !== 'string' || !PEER_ID_PATTERN.test(peerId)) return null
	const row = await env.DB.prepare('SELECT user_id, uuid FROM account_devices WHERE peer_id = ?')
		.bind(peerId).first<{ user_id: string; uuid: string }>()
	return row ? { userId: row.user_id, uuid: row.uuid } : null
}

/** 在线状态批量过滤用，一次索引查询代替逐 peer 的 N 次 D1 查询。 */
export async function listAccountPeerIds(env: WorkerEnv, userId: string): Promise<Set<string>> {
	requireUserId(userId)
	const rows = await env.DB.prepare('SELECT peer_id FROM account_devices WHERE user_id = ?')
		.bind(userId).all<{ peer_id: string }>()
	return new Set(rows.results.map((row) => row.peer_id))
}
