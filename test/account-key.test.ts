import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import {
	AccountDeviceConflictError,
	AccountDeviceValidationError,
	accountSigner,
	bindAccountDevice,
	ensureAccountKey,
	findAccountByPublicKey,
	findDeviceAccount,
	listAccountPeerIds,
} from '../src/account-key'
import { hashPassword } from '../src/auth'
import { clientApi } from '../src/client-api'
import { openPassword, sealPassword } from '../src/credential'
import { insertUser } from '../src/db'
import type { WorkerEnv } from '../src/env'
import { base64ToBytes, bytesToBase64 } from '../src/protocol-utils'
import { resetAttempts } from '../src/rate-limit'
import { applySchema } from './schema'

const testEnv = env as WorkerEnv
const isolatedEnv: WorkerEnv = { ...testEnv, ACCOUNT_ISOLATION: '1' }
const PASSWORD = 'Account-Key-Test9'
const BASE = 'https://account-key.example.test'

/** 账号身份根只认独立 CRED_KEY；测试 helper 不走 RELAY_KEY 回退。 */
function keySecret(forEnv: WorkerEnv = testEnv): string {
	const secret = forEnv.CRED_KEY?.trim()
	if (!secret) throw new Error('测试缺少 CRED_KEY')
	return secret
}

interface StoredKey {
	user_id: string
	public_key: string
	secret_enc: string
	created_at: number
}

interface Account {
	id: string
	username: string
}

async function seedAccount(username = 'key-user'): Promise<Account> {
	const id = crypto.randomUUID()
	await insertUser(env.DB, {
		id,
		username,
		display_name: username,
		password_hash: await hashPassword(PASSWORD, 10_000),
		is_admin: 0,
		created_at: Date.now(),
	})
	return { id, username }
}

async function storedKey(userId: string): Promise<StoredKey> {
	const row = await env.DB.prepare('SELECT * FROM account_keys WHERE user_id = ?')
		.bind(userId).first<StoredKey>()
	if (!row) throw new Error('测试缺少账号 key 行')
	return row
}

function aad(userId: string, publicKey: string): string {
	return JSON.stringify(['rd-account-key-v1', userId, publicKey])
}

async function decryptedSecret(row: StoredKey): Promise<Uint8Array> {
	const plaintext = await openPassword(keySecret(), aad(row.user_id, row.public_key), row.secret_enc)
	const decoded = plaintext === null ? null : base64ToBytes(plaintext)
	if (!decoded) throw new Error('测试无法解开账号 key')
	return decoded
}

async function post(
	path: string,
	body: Record<string, unknown>,
	token?: string,
	forEnv: WorkerEnv = isolatedEnv,
): Promise<Response> {
	return clientApi.request(BASE + path, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'cf-connecting-ip': '198.18.30.1',
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify(body),
	}, forEnv)
}

function login(
	account: Account,
	device: Record<string, unknown> = {},
	forEnv: WorkerEnv = isolatedEnv,
): Promise<Response> {
	return post('/login', {
		username: account.username,
		password: PASSWORD,
		type: 'account',
		...device,
	}, undefined, forEnv)
}

async function countRows(table: 'account_keys' | 'account_devices' | 'client_devices' | 'sessions'): Promise<number> {
	const row = await env.DB.prepare(`SELECT COUNT(*) AS total FROM ${table}`).first<{ total: number }>()
	return row?.total ?? 0
}

beforeEach(async () => {
	resetAttempts()
	await reset()
	await applySchema()
})

describe('账号 Ed25519 key', () => {
	it('每账号懒生成独立公钥，重复调用稳定，库内只有加密的标准 seed||public', async () => {
		const alice = await seedAccount('key-alice')
		const bob = await seedAccount('key-bob')
		expect(await countRows('account_keys')).toBe(0)
		const aliceKey = await ensureAccountKey(testEnv, alice.id)
		const bobKey = await ensureAccountKey(testEnv, bob.id)
		expect(aliceKey).not.toBe(bobKey)
		expect(base64ToBytes(aliceKey)?.length).toBe(32)
		expect(await ensureAccountKey(testEnv, alice.id)).toBe(aliceKey)
		expect(await countRows('account_keys')).toBe(2)

		const row = await storedKey(alice.id)
		expect(row.public_key).toBe(aliceKey)
		expect(row.secret_enc.startsWith('v1.')).toBe(true)
		expect(row.created_at).toBeGreaterThan(0)
		const bytes = await decryptedSecret(row)
		try {
			expect(bytes.length).toBe(64)
			expect(bytesToBase64(bytes.subarray(32))).toBe(aliceKey)
			expect(row.secret_enc.includes(bytesToBase64(bytes))).toBe(false)
		} finally {
			bytes.fill(0)
		}
	})

	it('并发懒生成只返回数据库中的胜者，不返回被 IGNORE 的候选公钥', async () => {
		const account = await seedAccount()
		const keys = await Promise.all(Array.from({ length: 8 }, () => ensureAccountKey(testEnv, account.id)))
		expect(new Set(keys).size).toBe(1)
		expect(keys[0]).toBe((await storedKey(account.id)).public_key)
		expect(await countRows('account_keys')).toBe(1)
	})

	it('公钥只能映射自己的账号，普通字符串、私钥和旧全局公钥都不映射', async () => {
		const account = await seedAccount()
		const key = await ensureAccountKey(testEnv, account.id)
		expect(await findAccountByPublicKey(testEnv, key)).toBe(account.id)
		expect(await findAccountByPublicKey(testEnv, ` ${key}\n`)).toBe(account.id)
		expect(await findAccountByPublicKey(testEnv, 'test-relay-key')).toBeNull()
		expect(await findAccountByPublicKey(testEnv, '')).toBeNull()
		expect(await findAccountByPublicKey(testEnv, key.slice(0, -1))).toBeNull()
		const legacySecret = base64ToBytes(testEnv.HBBS_SIGN_SK ?? '')
		if (!legacySecret || legacySecret.length !== 64) throw new Error('测试缺少旧全局 key')
		try {
			expect(await findAccountByPublicKey(testEnv, bytesToBase64(legacySecret.subarray(32)))).toBeNull()
			expect(await findAccountByPublicKey(testEnv, bytesToBase64(legacySecret))).toBeNull()
		} finally {
			legacySecret.fill(0)
		}
	})

	it('账号 signer 保留标准 signature||message，不能用另一账号公钥验过', async () => {
		const alice = await seedAccount('sign-alice')
		const bob = await seedAccount('sign-bob')
		const aliceSigner = await accountSigner(testEnv, alice.id)
		const bobSigner = await accountSigner(testEnv, bob.id)
		expect(aliceSigner.publicKeyBase64).toBe(await ensureAccountKey(testEnv, alice.id))
		const signed = await aliceSigner.signIdPk('987654321', bytesToBase64(new Uint8Array(32).fill(7)))
		expect(signed.length).toBeGreaterThan(64)
		expect(await aliceSigner.verify(signed)).toBe(true)
		expect(await bobSigner.verify(signed)).toBe(false)
	})

	it('重复派生同一未变账号返回缓存 signer，且指纹随密文变化而失效', async () => {
		const alice = await seedAccount('cache-alice')
		await ensureAccountKey(testEnv, alice.id)
		const first = await accountSigner(testEnv, alice.id)
		const second = await accountSigner(testEnv, alice.id)
		// 行未变时复用同一个 signer 实例——punch 热路径不再重复 importKey。
		expect(second).toBe(first)

		// 篡改密文后指纹不匹配，必须重新派生并 fail closed（缓存不能掩盖篡改）。
		const row = await storedKey(alice.id)
		const tampered = row.secret_enc.split('.')
		tampered[2] = (tampered[2][0] === 'A' ? 'B' : 'A') + tampered[2].slice(1)
		await env.DB.prepare('UPDATE account_keys SET secret_enc = ? WHERE user_id = ?')
			.bind(tampered.join('.'), alice.id).run()
		await expect(accountSigner(testEnv, alice.id)).rejects.toThrow('账号签名密钥不可用')
	})

	it('缓存按 env 对象隔离，另一 env 不会直接复用 signer', async () => {
		const alice = await seedAccount('cache-isolation-alice')
		await ensureAccountKey(testEnv, alice.id)
		const warmed = await accountSigner(testEnv, alice.id)
		const otherEnv = { ...testEnv }
		const second = await accountSigner(otherEnv, alice.id)
		expect(second).not.toBe(warmed)
		expect(second.publicKeyBase64).toBe(warmed.publicKeyBase64)
	})

	it('同一 env 的 CRED_KEY 轮换会让已有热缓存失效并 fail closed', async () => {
		const alice = await seedAccount('cache-cred-rotation')
		await ensureAccountKey(testEnv, alice.id)
		const warmed = await accountSigner(testEnv, alice.id)
		const rotated = { ...testEnv, CRED_KEY: 'rotated-credential-secret' }
		// 缓存里是 CRED_KEY 摘要而不是原文；换了 secret 必须重新派生并解密失败。
		await expect(accountSigner(rotated, alice.id)).rejects.toThrow('账号签名密钥不可用')
		// 失败不能污染原 env 的缓存，原 secret 仍可继续命中。
		expect(await accountSigner(testEnv, alice.id)).toBe(warmed)
	})

	it('CRED_KEY 缺失即拒绝，即使 RELAY_KEY 和全局签名 secret 都存在也不回退', async () => {
		const account = await seedAccount()
		const noCredentialSecret = { ...testEnv, CRED_KEY: ' ', RELAY_KEY: 'shared-and-public-relay-key' }
		await expect(ensureAccountKey(noCredentialSecret, account.id)).rejects.toThrow('CRED_KEY')
		await expect(ensureAccountKey({ ...noCredentialSecret, CRED_KEY: undefined }, account.id))
			.rejects.toThrow('CRED_KEY')
		expect(await countRows('account_keys')).toBe(0)
		await ensureAccountKey(testEnv, account.id)
		await expect(ensureAccountKey(noCredentialSecret, account.id)).rejects.toThrow('CRED_KEY')
		await expect(accountSigner(noCredentialSecret, account.id)).rejects.toThrow('CRED_KEY')
	})

	it('换加密 secret 必须 fail closed，不重生账号身份根', async () => {
		const account = await seedAccount()
		const key = await ensureAccountKey(testEnv, account.id)
		const encrypted = (await storedKey(account.id)).secret_enc
		await expect(accountSigner({ ...testEnv, CRED_KEY: 'wrong-credential-secret' }, account.id))
			.rejects.toThrow('账号签名密钥不可用')
		expect(await ensureAccountKey(testEnv, account.id)).toBe(key)
		expect((await storedKey(account.id)).secret_enc === encrypted).toBe(true)
	})

	it('篡改密文、跨账号搬运密文均拒绝签名', async () => {
		const alice = await seedAccount('aad-alice')
		const bob = await seedAccount('aad-bob')
		await ensureAccountKey(testEnv, alice.id)
		await ensureAccountKey(testEnv, bob.id)
		const aliceRow = await storedKey(alice.id)
		const bobRow = await storedKey(bob.id)
		await env.DB.prepare('UPDATE account_keys SET secret_enc = ? WHERE user_id = ?')
			.bind(bobRow.secret_enc, alice.id).run()
		await expect(accountSigner(testEnv, alice.id)).rejects.toThrow('账号签名密钥不可用')
		const tampered = aliceRow.secret_enc.split('.')
		tampered[2] = (tampered[2][0] === 'A' ? 'B' : 'A') + tampered[2].slice(1)
		await env.DB.prepare('UPDATE account_keys SET secret_enc = ? WHERE user_id = ?')
			.bind(tampered.join('.'), alice.id).run()
		await expect(accountSigner(testEnv, alice.id)).rejects.toThrow('账号签名密钥不可用')
	})

	it('即使搬运同一行的 public 和密文到另一用户，AAD 仍拒绝签名', async () => {
		const alice = await seedAccount('row-alice')
		const bob = await seedAccount('row-bob')
		await ensureAccountKey(testEnv, alice.id)
		await env.DB.prepare('UPDATE account_keys SET user_id = ? WHERE user_id = ?')
			.bind(bob.id, alice.id).run()
		await expect(accountSigner(testEnv, bob.id)).rejects.toThrow('账号签名密钥不可用')
	})

	it('只替换公钥也无法解密，防止密文和客户端身份根错配', async () => {
		const alice = await seedAccount('public-alice')
		const bob = await seedAccount('public-bob')
		await ensureAccountKey(testEnv, alice.id)
		const bobKey = await ensureAccountKey(testEnv, bob.id)
		await env.DB.prepare('DELETE FROM account_keys WHERE user_id = ?').bind(bob.id).run()
		await env.DB.prepare('UPDATE account_keys SET public_key = ? WHERE user_id = ?')
			.bind(bobKey, alice.id).run()
		await expect(accountSigner(testEnv, alice.id)).rejects.toThrow('账号签名密钥不可用')
	})

	it('即使 GCM 合法，seed 与公钥不配对也拒绝 signer', async () => {
		const alice = await seedAccount('pair-alice')
		const bob = await seedAccount('pair-bob')
		await ensureAccountKey(testEnv, alice.id)
		await ensureAccountKey(testEnv, bob.id)
		const aliceRow = await storedKey(alice.id)
		const bobSecret = await decryptedSecret(await storedKey(bob.id))
		try {
			const alicePublic = base64ToBytes(aliceRow.public_key)
			if (!alicePublic) throw new Error('测试缺少账号公钥')
			bobSecret.set(alicePublic, 32)
			const mismatched = await sealPassword(
				keySecret(), aad(alice.id, aliceRow.public_key), bytesToBase64(bobSecret),
			)
			await env.DB.prepare('UPDATE account_keys SET secret_enc = ? WHERE user_id = ?')
				.bind(mismatched, alice.id).run()
		} finally {
			bobSecret.fill(0)
		}
		await expect(accountSigner(testEnv, alice.id)).rejects.toThrow('账号签名密钥不可用')
	})

	it('用户不存在或账号 ID 为空时不能创建孤立身份根', async () => {
		await expect(ensureAccountKey(testEnv, crypto.randomUUID())).rejects.toThrow()
		await expect(ensureAccountKey(testEnv, '')).rejects.toThrow('缺少账号 ID')
		expect(await countRows('account_keys')).toBe(0)
	})
})

describe('账号设备所有权', () => {
	it('同一账号重复绑定可更新规范化 uuid，空白 uuid 明确拒绝且不擦除旧值', async () => {
		const account = await seedAccount()
		expect(await findDeviceAccount(testEnv, '123456789')).toBeNull()
		await bindAccountDevice(testEnv, account.id, '123456789', 'uuid-first')
		await bindAccountDevice(testEnv, account.id, '123456789', '  uuid-updated\n')
		await expect(bindAccountDevice(testEnv, account.id, '123456789', ''))
			.rejects.toBeInstanceOf(AccountDeviceValidationError)
		await expect(bindAccountDevice(testEnv, account.id, '123456789', ' \t\n '))
			.rejects.toBeInstanceOf(AccountDeviceValidationError)
		expect(await findDeviceAccount(testEnv, '123456789')).toEqual({ userId: account.id, uuid: 'uuid-updated' })
		expect(await countRows('account_devices')).toBe(1)
	})

	it('另一个账号不能覆盖归属或 uuid', async () => {
		const alice = await seedAccount('device-alice')
		const bob = await seedAccount('device-bob')
		await bindAccountDevice(testEnv, alice.id, '222333444', 'uuid-alice')
		await expect(bindAccountDevice(testEnv, bob.id, '222333444', 'uuid-bob'))
			.rejects.toBeInstanceOf(AccountDeviceConflictError)
		expect(await findDeviceAccount(testEnv, '222333444')).toEqual({ userId: alice.id, uuid: 'uuid-alice' })
	})

	it('并发跨账号绑定恰好一个成功，不发生先查后写抢占', async () => {
		const alice = await seedAccount('race-alice')
		const bob = await seedAccount('race-bob')
		const results = await Promise.allSettled([
			bindAccountDevice(testEnv, alice.id, '333444555', 'uuid-alice'),
			bindAccountDevice(testEnv, bob.id, '333444555', 'uuid-bob'),
		])
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
		const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult
		expect(rejected.reason).toBeInstanceOf(AccountDeviceConflictError)
		const owner = await findDeviceAccount(testEnv, '333444555')
		expect([alice.id, bob.id]).toContain(owner?.userId)
		expect(await countRows('account_devices')).toBe(1)
	})

	it('非法或单字符设备 ID、超128位或空白 uuid 和不存在的用户不能产生归属', async () => {
		const account = await seedAccount()
		for (const [peerId, uuid] of [
			['../invalid', 'uuid'], ['x', 'uuid'], ['x'.repeat(65), 'uuid'],
			['444555666', 'x'.repeat(129)], ['444555666', ''], ['444555666', '  '],
		]) {
			await expect(bindAccountDevice(testEnv, account.id, peerId, uuid))
				.rejects.toBeInstanceOf(AccountDeviceValidationError)
		}
		await expect(bindAccountDevice(testEnv, crypto.randomUUID(), '444555666', 'uuid')).rejects.toThrow()
		expect(await findDeviceAccount(testEnv, '../invalid')).toBeNull()
		expect(await findDeviceAccount(testEnv, 'x')).toBeNull()
		expect(await countRows('account_devices')).toBe(0)
	})

	it('128位UUID有效并可批量按账号列出设备，不泄露其他账号设备', async () => {
		const alice = await seedAccount('list-alice')
		const bob = await seedAccount('list-bob')
		await bindAccountDevice(testEnv, alice.id, '444555667', 'x'.repeat(128))
		await bindAccountDevice(testEnv, alice.id, '444555668', 'uuid-alice')
		await bindAccountDevice(testEnv, bob.id, '444555669', 'uuid-bob')
		expect((await findDeviceAccount(testEnv, '444555667'))?.uuid.length).toBe(128)
		expect(await listAccountPeerIds(testEnv, alice.id)).toEqual(new Set(['444555667', '444555668']))
		expect(await listAccountPeerIds(testEnv, bob.id)).toEqual(new Set(['444555669']))
		expect(await listAccountPeerIds(testEnv, crypto.randomUUID())).toEqual(new Set())
	})

	it('删除用户级联删除 key 和所有权，不留下不可恢复的设备占用', async () => {
		const account = await seedAccount()
		await ensureAccountKey(testEnv, account.id)
		await bindAccountDevice(testEnv, account.id, '555666777', 'uuid')
		await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(account.id).run()
		expect(await countRows('account_keys')).toBe(0)
		expect(await findDeviceAccount(testEnv, '555666777')).toBeNull()
	})

	it('旧 client_devices 展示记录不能作为账号设备所有权', async () => {
		const account = await seedAccount()
		await env.DB.prepare(
			`INSERT INTO client_devices (user_id, peer_id, uuid, first_login_at, last_login_at)
			 VALUES (?, ?, ?, ?, ?)`,
		).bind(account.id, '666777888', 'legacy-uuid', Date.now(), Date.now()).run()
		expect(await findDeviceAccount(testEnv, '666777888')).toBeNull()
	})
})

describe('原生客户端认证后的设备绑定', () => {
	it('登录成功绑定设备，返回响应不带私钥或密文', async () => {
		const account = await seedAccount()
		const response = await login(account, { id: '700800900', uuid: 'native-uuid' })
		expect(response.status).toBe(200)
		const body = await response.json() as Record<string, unknown>
		expect(body.type).toBe('access_token')
		expect(typeof body.access_token).toBe('string')
		expect(JSON.stringify(body).includes('secret')).toBe(false)
		expect(await findDeviceAccount(testEnv, '700800900')).toEqual({ userId: account.id, uuid: 'native-uuid' })
		expect(await countRows('client_devices')).toBe(1)
	})

	it('密码错误或未认证 currentUser 既不绑定设备也不创建会话', async () => {
		const account = await seedAccount()
		const wrongPassword = await login(account, { id: '700800901', uuid: 'uuid', password: 'Wrong-Test9' })
		expect(wrongPassword.status).toBe(401)
		const anonymous = await post('/currentUser', { id: '700800902', uuid: 'uuid' })
		expect(anonymous.status).toBe(401)
		expect(await countRows('account_devices')).toBe(0)
		expect(await countRows('client_devices')).toBe(0)
		expect(await countRows('sessions')).toBe(0)
	})

	it('设备已属另一个账号时登录返回403，拒绝发生在签发session之前', async () => {
		const alice = await seedAccount('login-alice')
		const bob = await seedAccount('login-bob')
		await bindAccountDevice(testEnv, alice.id, '700800903', 'uuid-alice')
		const response = await login(bob, { id: '700800903', uuid: 'uuid-bob' })
		expect(response.status).toBe(403)
		const body = await response.json() as Record<string, unknown>
		expect(body.error).toBe('设备已绑定其他账号')
		expect(body.access_token).toBeUndefined()
		expect(await countRows('sessions')).toBe(0)
		expect(await countRows('client_devices')).toBe(0)
		expect(await findDeviceAccount(testEnv, '700800903')).toEqual({ userId: alice.id, uuid: 'uuid-alice' })
	})

	it('currentUser 有效token可绑定自己的新设备，跨账号冲突返回403', async () => {
		const alice = await seedAccount('current-alice')
		const bob = await seedAccount('current-bob')
		await bindAccountDevice(testEnv, alice.id, '700800904', 'uuid-alice')
		const loginResponse = await login(bob)
		expect(loginResponse.status).toBe(200)
		const { access_token: token } = await loginResponse.json() as { access_token: string }
		const own = await post('/currentUser', { id: '700800905', uuid: 'uuid-bob' }, token)
		expect(own.status).toBe(200)
		expect(await findDeviceAccount(testEnv, '700800905')).toEqual({ userId: bob.id, uuid: 'uuid-bob' })
		const conflict = await post('/currentUser', { id: '700800904', uuid: 'uuid-bob' }, token)
		expect(conflict.status).toBe(403)
		expect(await findDeviceAccount(testEnv, '700800904')).toEqual({ userId: alice.id, uuid: 'uuid-alice' })
		expect(await countRows('sessions')).toBe(1)
	})

	it('隔离1缺少ID或UUID只登录controller，不绑定设备也不写展示记录', async () => {
		const account = await seedAccount()
		for (const device of [
			{}, { id: '700800906' }, { uuid: 'uuid' }, { id: '700800906', uuid: ' \n ' },
		]) {
			const response = await login(account, device)
			expect(response.status).toBe(200)
		}
		expect(await countRows('sessions')).toBe(4)
		expect(await countRows('account_devices')).toBe(0)
		expect(await countRows('client_devices')).toBe(0)
	})

	it('隔离1非法非空设备标识返回400，不截断后绑定或提前签发会话', async () => {
		const account = await seedAccount()
		for (const device of [
			{ id: '700800907', uuid: 'x'.repeat(129) },
			{ id: 'x', uuid: 'uuid' },
			{ id: 'x'.repeat(65), uuid: 'uuid' },
			{ id: '../invalid', uuid: 'uuid' },
		]) {
			const response = await login(account, device)
			expect(response.status).toBe(400)
			const body = await response.json() as Record<string, unknown>
			expect(body.error).toBeTypeOf('string')
			expect(body.access_token).toBeUndefined()
		}
		expect(await countRows('sessions')).toBe(0)
		expect(await countRows('account_devices')).toBe(0)
		expect(await countRows('client_devices')).toBe(0)
	})

	it('currentUser空白UUID不建立或覆盖绑定，非法非空UUID返回400', async () => {
		const account = await seedAccount()
		const loggedIn = await login(account, { id: '700800908', uuid: 'uuid-preserved' })
		expect(loggedIn.status).toBe(200)
		const { access_token: token } = await loggedIn.json() as { access_token: string }
		const missing = await post('/currentUser', { id: '700800908', uuid: '  ' }, token)
		expect(missing.status).toBe(200)
		const newMissing = await post('/currentUser', { id: '700800909' }, token)
		expect(newMissing.status).toBe(200)
		expect(await findDeviceAccount(testEnv, '700800908')).toEqual({ userId: account.id, uuid: 'uuid-preserved' })
		expect(await findDeviceAccount(testEnv, '700800909')).toBeNull()
		const invalid = await post('/currentUser', { id: '700800909', uuid: 'x'.repeat(129) }, token)
		expect(invalid.status).toBe(400)
		expect(await findDeviceAccount(testEnv, '700800909')).toBeNull()
	})

	it('隔离0或未配置保持旧多账号同设备ID记录行为，完全不执行归属绑定', async () => {
		const alice = await seedAccount('compat-alice')
		const bob = await seedAccount('compat-bob')
		await bindAccountDevice(testEnv, alice.id, '700800910', 'uuid-alice')
		const compatEnv = { ...testEnv, ACCOUNT_ISOLATION: '0' }
		const unsetEnv = { ...testEnv, ACCOUNT_ISOLATION: undefined }
		const aliceLogin = await login(alice, { id: '700800910', uuid: 'uuid-alice' }, compatEnv)
		const bobLogin = await login(bob, { id: '700800910', uuid: '' }, unsetEnv)
		expect(aliceLogin.status).toBe(200)
		expect(bobLogin.status).toBe(200)
		const { access_token: bobToken } = await bobLogin.json() as { access_token: string }
		const refreshed = await post('/currentUser', { id: '700800910', uuid: 'uuid-bob' }, bobToken, compatEnv)
		expect(refreshed.status).toBe(200)
		expect(await findDeviceAccount(testEnv, '700800910')).toEqual({ userId: alice.id, uuid: 'uuid-alice' })
		expect(await countRows('account_devices')).toBe(1)
		expect(await countRows('client_devices')).toBe(2)
		expect(await countRows('sessions')).toBe(2)
	})
})
