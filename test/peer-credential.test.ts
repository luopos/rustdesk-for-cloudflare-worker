/**
 * 设备密码（`/api/peers/:id/credential`）的端到端用例。
 *
 * schema 用共享的 `test/schema.ts`——那里已经把 0005 加进迁移链了。
 */
import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import app from '../src/index'
import { applySchema } from './schema'

const BASE = 'https://console.example.test'
const PASSWORD = 'Correct-Horse9'

interface Registered {
	cookie: string
	user: { id: string; username: string; isAdmin: boolean }
}

/**
 * 注册有按 IP 的内存限流，整个文件跑在同一个 isolate 里，默认 IP 都是
 * "unknown"，连着注册几个就 429。给每个用例发一个独立 IP 绕开，
 * 而不是把限流调松——那样测试会掩盖真实行为。
 */
let testIpCounter = 0
let currentIp = '198.18.0.1'

function jsonInit(
	method: string,
	body: unknown,
	options: { cookie?: string; contentType?: string } = {},
) {
	const headers: Record<string, string> = {
		'Content-Type': options.contentType ?? 'application/json',
		'cf-connecting-ip': currentIp,
	}
	if (options.cookie) headers['Cookie'] = options.cookie
	return { method, headers, body: JSON.stringify(body ?? {}) }
}

/** 无 body 的写请求（DELETE）。头照样要给，否则 guardMutation 回 415。 */
function emptyJsonInit(method: string, options: { cookie?: string } = {}) {
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		'cf-connecting-ip': currentIp,
	}
	if (options.cookie) headers['Cookie'] = options.cookie
	return { method, headers }
}

async function call(path: string, init?: RequestInit): Promise<Response> {
	return app.request(BASE + path, init, env)
}

async function callJson<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T; headers: Headers }> {
	const response = await call(path, init)
	return {
		status: response.status,
		body: await response.json() as T,
		headers: response.headers,
	}
}

function cookieFrom(response: Response): string {
	const raw = response.headers.get('set-cookie') ?? ''
	const first = raw.split(';')[0]
	expect(first).toContain('rd_console_session=')
	return first
}

/** 首个账号建好后服务端会自动关闭注册，要建第二个账号得让管理员先开回来。 */
let adminCookie = ''

async function register(username: string): Promise<Registered> {
	if (adminCookie) {
		await call(
			'/api/admin/settings',
			jsonInit('PATCH', { allowRegistration: true }, { cookie: adminCookie }),
		)
	}
	const response = await call('/api/auth/register', jsonInit('POST', { username, password: PASSWORD }))
	expect(response.status).toBe(201)
	const body = await response.json() as { user: Registered['user'] }
	const cookie = cookieFrom(response)
	if (body.user.isAdmin) adminCookie = cookie
	return { cookie, user: body.user }
}

/** 建设备并返回 peers 表的主键 id。 */
async function addPeer(account: Registered, peerId: string): Promise<string> {
	const created = await callJson<{ peer: { id: string } }>(
		'/api/peers',
		jsonInit('POST', { peerId }, { cookie: account.cookie }),
	)
	expect(created.status).toBe(201)
	return created.body.peer.id
}

interface PeerListItem {
	id: string
	peerId: string
	alias: string
	hasPassword: boolean
}

async function listPeers(account: Registered): Promise<PeerListItem[]> {
	const listed = await callJson<{ peers: PeerListItem[] }>('/api/peers', {
		headers: { Cookie: account.cookie },
	})
	expect(listed.status).toBe(200)
	return listed.body.peers
}

async function getPassword(account: Registered, peerRowId: string) {
	return callJson<{ password?: string; error?: string }>(
		`/api/peers/${peerRowId}/credential`,
		{ headers: { Cookie: account.cookie, 'cf-connecting-ip': currentIp } },
	)
}

async function putPassword(account: Registered, peerRowId: string, password: unknown) {
	return callJson<{ hasPassword?: boolean; error?: string }>(
		`/api/peers/${peerRowId}/credential`,
		jsonInit('PUT', { password }, { cookie: account.cookie }),
	)
}

beforeEach(async () => {
	testIpCounter += 1
	currentIp = `198.19.${Math.floor(testIpCounter / 250)}.${(testIpCounter % 250) + 1}`
	adminCookie = ''
	await reset()
	await applySchema()
})

describe('设备密码', () => {
	it('新建的设备没有密码，列表 hasPassword 是 false', async () => {
		const account = await register('cred-new')
		await addPeer(account, '123456789')

		const peers = await listPeers(account)
		expect(peers).toHaveLength(1)
		expect(peers[0].hasPassword).toBe(false)
	})

	it('存了密码能原样取回，列表 hasPassword 变 true', async () => {
		const account = await register('cred-roundtrip')
		const id = await addPeer(account, '223344556')

		const put = await putPassword(account, id, 'p@ss word 中文')
		expect(put.status).toBe(200)
		expect(put.body.hasPassword).toBe(true)

		const got = await getPassword(account, id)
		expect(got.status).toBe(200)
		expect(got.body.password).toBe('p@ss word 中文')
		// 明文响应不能被任何中间层缓存。
		expect(got.headers.get('cache-control')).toBe('no-store')

		const peers = await listPeers(account)
		expect(peers[0].hasPassword).toBe(true)
	})

	it('密码里的首尾空格要保住，校验只 trim 判空', async () => {
		const account = await register('cred-space')
		const id = await addPeer(account, '334455667')

		const put = await putPassword(account, id, '  空格密码  ')
		expect(put.status).toBe(200)

		const got = await getPassword(account, id)
		expect(got.body.password).toBe('  空格密码  ')
	})

	it('改别名不会把已存密码清掉', async () => {
		const account = await register('cred-keep')
		const id = await addPeer(account, '445566778')
		await putPassword(account, id, 'keep-me-please')

		const patched = await callJson<{ peer: { alias: string; hasPassword: boolean } }>(
			`/api/peers/${id}`,
			jsonInit('PATCH', { alias: '改个名', groupName: '公司' }, { cookie: account.cookie }),
		)
		expect(patched.status).toBe(200)
		expect(patched.body.peer.alias).toBe('改个名')
		expect(patched.body.peer.hasPassword).toBe(true)

		const got = await getPassword(account, id)
		expect(got.status).toBe(200)
		expect(got.body.password).toBe('keep-me-please')
	})

	it('DELETE 之后列表 hasPassword 是 false，再 GET 是 404', async () => {
		const account = await register('cred-clear')
		const id = await addPeer(account, '556677889')
		await putPassword(account, id, 'to-be-cleared')

		// DELETE 没有 body，但 Content-Type 照样要给（guardMutation 只认这个头）。
		const removed = await callJson<{ hasPassword: boolean }>(
			`/api/peers/${id}/credential`,
			emptyJsonInit('DELETE', { cookie: account.cookie }),
		)
		expect(removed.status).toBe(200)
		expect(removed.body.hasPassword).toBe(false)

		const peers = await listPeers(account)
		expect(peers[0].hasPassword).toBe(false)

		const got = await getPassword(account, id)
		expect(got.status).toBe(404)
	})

	it('别人的设备一律 404，读改写都一样', async () => {
		const alice = await register('cred-alice')
		const bob = await register('cred-bob')
		const id = await addPeer(alice, '667788990')
		await putPassword(alice, id, 'alice-secret')

		const read = await getPassword(bob, id)
		expect(read.status).toBe(404)
		expect(read.body.error).toBe('设备不存在')

		const write = await putPassword(bob, id, 'bob-was-here')
		expect(write.status).toBe(404)

		const clear = await callJson<{ error: string }>(
			`/api/peers/${id}/credential`,
			emptyJsonInit('DELETE', { cookie: bob.cookie }),
		)
		expect(clear.status).toBe(404)

		// Alice 的密码没被 Bob 的操作动过。
		const stillThere = await getPassword(alice, id)
		expect(stillThere.status).toBe(200)
		expect(stillThere.body.password).toBe('alice-secret')
	})

	it('空密码、纯空格、超长密码都 400', async () => {
		const account = await register('cred-validate')
		const id = await addPeer(account, '778899001')

		for (const [bad, label] of [
			['', '空串'],
			['   ', '纯空格'],
			['x'.repeat(201), '201 位'],
		] as [string, string][]) {
			const response = await putPassword(account, id, bad)
			expect(response.status, label).toBe(400)
			expect(response.body.error).toBe('设备密码长度要在 1–200 之间')
		}

		// 非字符串同样拒绝。
		const notString = await putPassword(account, id, 12345)
		expect(notString.status).toBe(400)

		// 边界：正好 200 位可以。
		const ok = await putPassword(account, id, 'y'.repeat(200))
		expect(ok.status).toBe(200)
	})

	it('未登录访问设备密码接口是 401', async () => {
		const account = await register('cred-anon')
		const id = await addPeer(account, '889900112')

		expect((await call(`/api/peers/${id}/credential`)).status).toBe(401)
		expect((await call(`/api/peers/${id}/credential`, jsonInit('PUT', { password: 'x' }))).status).toBe(401)
		expect((await call(`/api/peers/${id}/credential`, emptyJsonInit('DELETE'))).status).toBe(401)
	})

	it('写操作缺 application/json 时 415（DELETE 也一样）', async () => {
		const account = await register('cred-ctype')
		const id = await addPeer(account, '990011223')

		const noType = await call(`/api/peers/${id}/credential`, {
			method: 'DELETE',
			headers: { Cookie: account.cookie, 'cf-connecting-ip': currentIp },
		})
		expect(noType.status).toBe(415)
	})

	it('密文与 AAD 绑定：把另一台设备的密文搬过来会 500，而不是返回别人的密码', async () => {
		const account = await register('cred-aad')
		const first = await addPeer(account, '101112131')
		const second = await addPeer(account, '141516171')

		await putPassword(account, first, 'device-one-password')
		await putPassword(account, second, 'device-two-password')

		// 直接改库：把 first 的密文抄到 second 上。GCM 的 AAD 绑的是行主键，
		// 所以这条密文在 second 的 AAD 下认证必然失败。
		const row = await env.DB.prepare('SELECT password_enc FROM peers WHERE id = ?')
			.bind(first)
			.first<{ password_enc: string }>()
		expect(row?.password_enc).toBeTruthy()
		await env.DB.prepare('UPDATE peers SET password_enc = ? WHERE id = ?')
			.bind(row!.password_enc, second)
			.run()

		const got = await getPassword(account, second)
		expect(got.status).toBe(500)
		expect(got.body.error).toBe('已保存的密码解不开了，请重新保存一次')
		expect(got.body.password).toBeUndefined()

		// 原设备的密文照旧能解。
		const original = await getPassword(account, first)
		expect(original.status).toBe(200)
		expect(original.body.password).toBe('device-one-password')
	})

	it('换一个 secret 派生不出同一把 key，老密文解不开', async () => {
		const account = await register('cred-rotate')
		const id = await addPeer(account, '202122232')
		await putPassword(account, id, 'rotate-me')

		// 模拟「部署时换了 CRED_KEY」：用另一把 secret 直接走一遍解密。
		const { openPassword, peerCredentialAad } = await import('../src/credential')
		const row = await env.DB.prepare('SELECT password_enc FROM peers WHERE id = ?')
			.bind(id)
			.first<{ password_enc: string }>()
		expect(row?.password_enc).toBeTruthy()

		const aad = peerCredentialAad(account.user.id, id)
		expect(await openPassword('test-cred-key', aad, row!.password_enc)).toBe('rotate-me')
		expect(await openPassword('a-different-key', aad, row!.password_enc)).toBeNull()
		// AAD 换掉也解不开。
		expect(await openPassword('test-cred-key', 'someone-else:' + id, row!.password_enc)).toBeNull()
	})

	it('密文格式不对时 openPassword 返回 null 而不是抛', async () => {
		const { openPassword } = await import('../src/credential')
		for (const bad of ['', 'garbage', 'v1.only-two', 'v2.a.b', 'v1.!!!.???', 'v1.a.b.c']) {
			await expect(openPassword('test-cred-key', 'aad', bad)).resolves.toBeNull()
		}
	})
})
