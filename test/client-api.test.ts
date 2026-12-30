/**
 * RustDesk 客户端的账号接口（Pro 协议子集）。
 *
 * 这些用例是照着 1.5.3 客户端的真实调用写的：
 * - `POST /api/login` 的请求体字段名来自 `LoginRequest.toJson()`
 * - 响应字段名来自 `LoginResponse.fromJson()` / `UserPayload.fromJson()`
 * - `/api/currentUser` 的响应是**扁平** user 对象（客户端直接丢给
 *   `UserPayload.fromJson`，没有外层包装）
 * - 地址簿走 legacy 模式：`/api/ab/personal` 404 之后只用 `GET/POST /api/ab`，
 *   空地址簿是**字面量** `null`，非空是 `{data: "<JSON 字符串>", licensed_devices}`
 *
 * 协议细节错了客户端不会报错，只会「登录失败」或者登录后立刻掉线，
 * 所以这里把形状也断言上。
 */
import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import app from '../src/index'
import { resetAttempts } from '../src/rate-limit'
import { applySchema } from './schema'

const BASE = 'https://console.example.test'
const USERNAME = 'client-user'
const PASSWORD = 'Correct-Horse9'

let testIpCounter = 0
let currentIp = '203.0.113.1'

interface ClientUser {
	name: string
	display_name: string
	avatar: string
	email: string
	note: string
	status: number
	is_admin: boolean
}

interface LoginBody {
	type?: string
	access_token?: string
	user?: ClientUser
	error?: string
}

/** `GET /api/ab` 的响应。`data` 是**字符串**，不是对象。 */
interface AbResponse {
	data?: string
	licensed_devices?: number
	error?: string
}

/** `data` 解出来的地址簿本体。 */
interface AbPayload {
	tags: string[]
	peers: Array<{
		id: string
		username: string
		hostname: string
		platform: string
		alias: string
		tags: string[]
		hash: string
	}>
	tag_colors: string
}

interface PeerPage {
	total: number
	data: Array<{
		id: string
		info: { username: string; device_name: string; os: string }
		status: number
		user: string
		user_name: string
		device_group_name: string
		note: string
	}>
}

interface GroupPage {
	total: number
	data: Array<{ name: string }>
}

interface UserPage {
	total: number
	data: Array<{
		name: string
		display_name: string
		email: string
		note: string
		status: number
		is_admin: boolean
	}>
}

function jsonInit(method: string, body: unknown, options: { bearer?: string } = {}): RequestInit {
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		'cf-connecting-ip': currentIp,
	}
	if (options.bearer) {
		headers['Authorization'] = `Bearer ${options.bearer}`
	}
	return { method, headers, body: JSON.stringify(body ?? {}) }
}

async function call(path: string, init?: RequestInit): Promise<Response> {
	return app.request(BASE + path, init, env)
}

function bearer(token: string): RequestInit {
	return { headers: { Authorization: `Bearer ${token}` } }
}

/** 客户端上报的 deviceInfo 字段名在不同版本里不完全一致，这里用 1.5.3 的形状。 */
const DEVICE_INFO = { device_name: 'lab-win', os: 'Windows', version: '1.5.3' }

async function registerConsoleUser(): Promise<void> {
	const response = await call('/api/auth/register', jsonInit('POST', {
		username: USERNAME,
		password: PASSWORD,
		displayName: '客户端测试',
	}))
	expect(response.status).toBe(201)
}

async function clientLogin(overrides: Record<string, unknown> = {}): Promise<{ status: number; body: LoginBody }> {
	const response = await call('/api/login', jsonInit('POST', {
		username: USERNAME,
		password: PASSWORD,
		id: '467681469',
		uuid: 'uuid-abc',
		autoLogin: true,
		type: 'account',
		deviceInfo: DEVICE_INFO,
		...overrides,
	}))
	return { status: response.status, body: await response.json() as LoginBody }
}

/** 注册 + 客户端登录，拿到客户端用的 Bearer token。 */
async function clientToken(): Promise<string> {
	await registerConsoleUser()
	const { body } = await clientLogin()
	return body.access_token!
}

async function currentUserId(): Promise<string> {
	const row = await env.DB.prepare('SELECT id FROM users WHERE username = ?')
		.bind(USERNAME)
		.first<{ id: string }>()
	expect(row).not.toBeNull()
	return row!.id
}

interface SeedPeer {
	peerId: string
	alias?: string
	group?: string
	tags?: string
	favorite?: number
	note?: string
	passwordEnc?: string
}

/** 直接往 `peers` 表塞一行，模拟「控制台里已经存好的地址簿」。 */
async function seedPeer(userId: string, peer: SeedPeer): Promise<void> {
	const now = Date.now()
	await env.DB.prepare(
		`INSERT INTO peers
		   (id, user_id, peer_id, alias, group_name, tags, note, favorite,
		    last_seen_at, created_at, updated_at, password_enc)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
	).bind(
		crypto.randomUUID(),
		userId,
		peer.peerId,
		peer.alias ?? '',
		peer.group ?? '',
		peer.tags ?? '',
		peer.note ?? '',
		peer.favorite ?? 0,
		now,
		now,
		peer.passwordEnc ?? '',
	).run()
}

function abData(peers: Array<Record<string, unknown>>): string {
	return JSON.stringify({ tags: [], peers, tag_colors: '{}' })
}

function pushAb(token: string, data: string): Promise<Response> {
	return call('/api/ab', jsonInit('POST', { data }, { bearer: token }))
}

async function readAb(token: string): Promise<{ response: Response; body: AbResponse; payload: AbPayload | null }> {
	const response = await call('/api/ab', bearer(token))
	const body = await response.json() as AbResponse
	return {
		response,
		body,
		payload: typeof body.data === 'string' ? JSON.parse(body.data) as AbPayload : null,
	}
}

async function peerIds(userId: string): Promise<string[]> {
	const rows = await env.DB.prepare('SELECT peer_id FROM peers WHERE user_id = ? ORDER BY peer_id')
		.bind(userId)
		.all<{ peer_id: string }>()
	return rows.results.map((row) => row.peer_id)
}

interface StoredPeer {
	alias: string
	group_name: string
	tags: string
	note: string
	favorite: number
	password_enc: string
}

function storedPeer(userId: string, peerId: string): Promise<StoredPeer | null> {
	return env.DB.prepare(
		`SELECT alias, group_name, tags, note, favorite, password_enc FROM peers
		  WHERE user_id = ? AND peer_id = ?`,
	).bind(userId, peerId).first<StoredPeer>()
}

beforeEach(async () => {
	testIpCounter += 1
	currentIp = `203.0.${Math.floor(testIpCounter / 250)}.${(testIpCounter % 250) + 1}`
	resetAttempts()
	await reset()
	await applySchema()
})

describe('客户端账号登录', () => {
	it('login-options 返回空数组，客户端就只显示账号密码表单', async () => {
		const response = await call('/api/login-options')
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual([])
	})

	it('登录成功返回 access_token 和扁平的 user 对象', async () => {
		await registerConsoleUser()
		const { status, body } = await clientLogin()

		expect(status).toBe(200)
		expect(body.type).toBe('access_token')
		expect(body.access_token).toBeTruthy()
		expect(body.user).toMatchObject({
			name: USERNAME,
			display_name: '客户端测试',
			avatar: '',
			email: '',
			note: '',
			status: 1,
			is_admin: true,
		})
	})

	it('密码错了返回 401，error 是人话而不是 404 文案', async () => {
		await registerConsoleUser()
		const { status, body } = await clientLogin({ password: 'Wrong-Horse9' })

		expect(status).toBe(401)
		expect(body.error).toBe('用户名或密码不对')
		expect(body.error).not.toContain('not implemented')
	})

	it('用户名不存在也返回同样的 401，不泄露账号是否存在', async () => {
		const { status, body } = await clientLogin({ username: 'nobody-here' })
		expect(status).toBe(401)
		expect(body.error).toBe('用户名或密码不对')
	})

	it('不支持的登录方式（短信/邮箱验证码）给出明确原因', async () => {
		await registerConsoleUser()
		const { status, body } = await clientLogin({ type: 'sms_code' })
		expect(status).toBe(400)
		expect(body.error).toContain('只支持账号密码登录')
	})

	it('登录会记下设备，同一台机器重复登录不重复插行', async () => {
		await registerConsoleUser()
		await clientLogin()
		await clientLogin()

		const rows = await env.DB.prepare(
			'SELECT peer_id, device_name, os, version FROM client_devices',
		).all<{ peer_id: string; device_name: string; os: string; version: string }>()

		expect(rows.results).toHaveLength(1)
		expect(rows.results[0]).toMatchObject({
			peer_id: '467681469',
			device_name: 'lab-win',
			os: 'Windows',
			version: '1.5.3',
		})
	})

	it('currentUser 带 token 返回用户，没 token 返回 401', async () => {
		await registerConsoleUser()
		const { body } = await clientLogin()
		const token = body.access_token!

		const ok = await call('/api/currentUser', jsonInit('POST', {
			id: '467681469',
			uuid: 'uuid-abc',
		}, { bearer: token }))
		expect(ok.status).toBe(200)
		const user = await ok.json() as ClientUser
		expect(user.name).toBe(USERNAME)
		expect(user.is_admin).toBe(true)

		const anonymous = await call('/api/currentUser', jsonInit('POST', { id: '467681469' }))
		expect(anonymous.status).toBe(401)
	})

	it('logout 之后同一个 token 就失效了', async () => {
		await registerConsoleUser()
		const { body } = await clientLogin()
		const token = body.access_token!

		const logout = await call('/api/logout', jsonInit('POST', {}, { bearer: token }))
		expect(logout.status).toBe(200)

		const after = await call('/api/currentUser', jsonInit('POST', { id: '467681469' }, { bearer: token }))
		expect(after.status).toBe(401)
	})

	it('地址簿走「老服务器」降级：/api/ab/personal 404、/api/ab 返回 null', async () => {
		await registerConsoleUser()
		const { body } = await clientLogin()
		const token = body.access_token!

		// 客户端把 404 当「老服务器」，自动退回本地地址簿模式。
		const personal = await call('/api/ab/personal', jsonInit('POST', {}, { bearer: token }))
		expect(personal.status).toBe(404)

		// 老协议里空地址簿就是字面量 null。
		const ab = await call('/api/ab', bearer(token))
		expect(ab.status).toBe(200)
		expect((await ab.text()).toLowerCase()).toBe('null')
	})

	it('控制台自己的 /api/peers 不受客户端分页参数影响', async () => {
		await registerConsoleUser()
		const login = await call('/api/auth/login', jsonInit('POST', { username: USERNAME, password: PASSWORD }))
		const cookie = login.headers.get('set-cookie')!.split(';')[0]

		const response = await call('/api/peers', { headers: { Cookie: cookie } })
		expect(response.status).toBe(200)
		const body = await response.json() as { now: number; peers: unknown[] }
		// 控制台格式是 `{now, peers}`；客户端那个是 `{total, data}`。
		expect(Array.isArray(body.peers)).toBe(true)
		expect(typeof body.now).toBe('number')
		expect(body).not.toHaveProperty('total')
	})

	it('登录 token 和控制台会话互不干扰', async () => {
		await registerConsoleUser()
		const { body } = await clientLogin()
		const clientTokenValue = body.access_token!

		// 客户端的 token 也能读控制台接口（同一个 sessions 表、同一套 Bearer）。
		const me = await call('/api/auth/me', { headers: { Authorization: `Bearer ${clientTokenValue}` } })
		expect(me.status).toBe(200)

		// 客户端登出只删自己那一个 token，控制台会话还在。
		const consoleLogin = await call('/api/auth/login', jsonInit('POST', {
			username: USERNAME,
			password: PASSWORD,
		}))
		const cookie = consoleLogin.headers.get('set-cookie')!.split(';')[0]

		await call('/api/logout', jsonInit('POST', {}, { bearer: clientTokenValue }))
		const stillIn = await call('/api/auth/me', { headers: { Cookie: cookie } })
		expect(stillIn.status).toBe(200)
	})

	it('客户端接口不受控制台的 CSRF 中间件影响（不发 Cookie，没有 CSRF 面）', async () => {
		await registerConsoleUser()
		const response = await call('/api/login', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Origin': 'https://evil.example',
				'cf-connecting-ip': currentIp,
			},
			body: JSON.stringify({
				username: USERNAME,
				password: PASSWORD,
				id: '467681469',
				type: 'account',
			}),
		})
		expect(response.status).toBe(200)
	})

	it('控制台自己的 CSRF 中间件照旧生效', async () => {
		const response = await call('/api/auth/login', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Origin': 'https://evil.example',
				'cf-connecting-ip': currentIp,
			},
			body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
		})
		expect(response.status).toBe(403)
	})
})

describe('客户端地址簿 GET /api/ab', () => {
	it('空地址簿返回字面量 null，且带 Cache-Control: no-store', async () => {
		const token = await clientToken()

		const response = await call('/api/ab', bearer(token))
		expect(response.status).toBe(200)
		// 客户端判的是 `resp.body.toLowerCase() == "null"`，多一层 JSON 包装就清不掉本地。
		expect(await response.text()).toBe('null')
		expect(response.headers.get('cache-control')).toBe('no-store')
	})

	it('两台设备（一台收藏）：data 是字符串，favourite 同时出现在 peers[].tags 和全局 tags', async () => {
		const token = await clientToken()
		const userId = await currentUserId()
		await seedPeer(userId, { peerId: '111111111', alias: '测试机', tags: 'work,家里', favorite: 1 })
		await seedPeer(userId, { peerId: '222222222', alias: '办公室', tags: 'work' })

		const { response, body, payload } = await readAb(token)
		expect(response.status).toBe(200)
		expect(response.headers.get('cache-control')).toBe('no-store')
		expect(typeof body.data).toBe('string')
		expect(body.licensed_devices).toBe(0)
		expect(payload).not.toBeNull()

		expect(payload!.peers).toHaveLength(2)
		const favourite = payload!.peers.find((peer) => peer.id === '111111111')!
		expect(favourite.alias).toBe('测试机')
		expect(favourite.tags).toContain('favourite')
		// 收藏是标签约定，不是独立字段——库里 favorite=1 必须映射成这个标签。
		expect(payload!.tags).toContain('favourite')

		// 客户端要求 peers[].tags 只能是全局 tags 的子集。
		for (const peer of payload!.peers) {
			expect(peer).toMatchObject({ username: '', hostname: '', hash: '' })
			for (const tag of peer.tags) {
				expect(payload!.tags).toContain(tag)
			}
		}

		// tag_colors 是**字符串化**的 JSON，客户端自己补颜色。
		expect(typeof payload!.tag_colors).toBe('string')
		expect(JSON.parse(payload!.tag_colors)).toEqual({})

		// 登录时上报过 os=Windows，平台名要归一成客户端认的那个写法。
		const own = await readAb(token)
		expect(own.payload!.peers.every((peer) => peer.platform === '' || peer.platform === 'Windows')).toBe(true)
	})
})

describe('客户端地址簿 POST /api/ab', () => {
	it('推送 3 台：库变 3 台、原来那台被删、没被删的设备密码还在', async () => {
		const token = await clientToken()
		const userId = await currentUserId()
		await seedPeer(userId, { peerId: '111111111', alias: '老机器', passwordEnc: 'v1.sealed-A' })
		await seedPeer(userId, { peerId: '222222222', alias: '留下' })
		await seedPeer(userId, { peerId: '333333333', alias: '删掉' })

		const push = await pushAb(token, abData([
			{ id: '111111111', alias: '老机器改名', tags: ['工作'] },
			{ id: '222222222', alias: '留下' },
			{ id: '444444444', alias: '新来的', tags: ['家里'] },
		]))
		expect(push.status).toBe(200)
		// 成功也是字面量 null（客户端判 `body.isEmpty || body.toLowerCase() == 'null'`）。
		expect((await push.text()).toLowerCase()).toBe('null')

		expect(await peerIds(userId)).toEqual(['111111111', '222222222', '444444444'])

		const kept = (await storedPeer(userId, '111111111'))!
		expect(kept.alias).toBe('老机器改名')
		expect(kept.tags).toBe('工作')
		// 客户端推送里没有密码，绝不能把控制台存的设备密码清掉。
		expect(kept.password_enc).toBe('v1.sealed-A')

		// 新建的那台没有密码。
		expect((await storedPeer(userId, '444444444'))!.password_enc).toBe('')
	})

	it('推送里没有 favourite 标签 → favorite 归 0；带上就回到 1（且不写进 tags 列）', async () => {
		const token = await clientToken()
		const userId = await currentUserId()
		await seedPeer(userId, { peerId: '111111111', alias: '收藏过的', tags: 'work', favorite: 1 })

		const unfavourite = await pushAb(token, abData([{ id: '111111111', alias: '收藏过的', tags: ['work'] }]))
		expect(unfavourite.status).toBe(200)
		expect((await storedPeer(userId, '111111111'))!.favorite).toBe(0)

		const favourite = await pushAb(token, abData([{ id: '111111111', alias: '收藏过的', tags: ['work', 'favourite'] }]))
		expect(favourite.status).toBe(200)
		const row = (await storedPeer(userId, '111111111'))!
		expect(row.favorite).toBe(1)
		// favourite 由 favorite 列表达，不重复落进 tags，否则控制台会多一个魔法标签。
		expect(row.tags).toBe('work')
	})

	it('推送里没有 note / 分组时保留控制台写的值，显式传空串才清空', async () => {
		const token = await clientToken()
		const userId = await currentUserId()
		await seedPeer(userId, { peerId: '111111111', alias: '老机器', group: '家里', note: '机房那台' })

		await pushAb(token, abData([{ id: '111111111', alias: '客户端改的' }]))
		let row = (await storedPeer(userId, '111111111'))!
		expect(row.alias).toBe('客户端改的')
		expect(row.group_name).toBe('家里')
		expect(row.note).toBe('机房那台')

		await pushAb(token, abData([{ id: '111111111', alias: '客户端改的', group_name: '', note: '' }]))
		row = (await storedPeer(userId, '111111111'))!
		expect(row.group_name).toBe('')
		expect(row.note).toBe('')
	})

	it('地址簿删除后，设备再次上报和另一端刷新都不会把它加回列表', async () => {
		const removed = { id: '111111111', alias: '同名设备' }
		const kept = { id: '222222222', alias: '同名设备' }
		await registerConsoleUser()
		const desktop = (await clientLogin({ id: removed.id, uuid: 'desktop-uuid' })).body.access_token!
		const other = (await clientLogin({ id: kept.id, uuid: 'phone-uuid' })).body.access_token!
		expect((await pushAb(desktop, abData([removed, kept]))).status).toBe(200)
		expect((await readAb(other)).payload!.peers).toHaveLength(2)

		// LegacyAb.deletePeers 会上传删掉目标 ID 后的完整列表。
		expect((await pushAb(desktop, abData([kept]))).status).toBe(200)
		const report = await call('/api/currentUser', jsonInit('POST', {
			id: removed.id, uuid: 'desktop-uuid', deviceInfo: DEVICE_INFO,
		}, { bearer: desktop }))
		expect(report.status).toBe(200)
		for (const token of [desktop, other]) {
			const { payload } = await readAb(token)
			expect(payload!.peers.map((peer) => peer.id)).toEqual([kept.id])
			const page = await call('/api/peers?current=1&pageSize=100&accessible=', bearer(token))
			expect(await page.json()).toMatchObject({ total: 1, data: [{ id: kept.id }] })
		}
		expect(await peerIds(await currentUserId())).toEqual([kept.id])
	})

	it('推送空地址簿就是清空，之后 GET 回 null', async () => {
		const token = await clientToken()
		const userId = await currentUserId()
		await seedPeer(userId, { peerId: '111111111', alias: '老机器' })

		const push = await pushAb(token, abData([]))
		expect(push.status).toBe(200)
		expect(await peerIds(userId)).toEqual([])

		const response = await call('/api/ab', bearer(token))
		expect(await response.text()).toBe('null')
	})

	it('POST 之后 GET 能原样读回（round-trip）', async () => {
		const token = await clientToken()
		const push = await pushAb(token, abData([
			{ id: '111111111', alias: '家里那台', tags: ['家里', 'favourite'] },
			{ id: '222222222', alias: '公司那台', tags: ['公司'] },
		]))
		expect(push.status).toBe(200)

		const { payload } = await readAb(token)
		expect(payload!.peers.map((peer) => peer.id)).toEqual(['111111111', '222222222'])
		const home = payload!.peers.find((peer) => peer.id === '111111111')!
		expect(home.alias).toBe('家里那台')
		expect(home.tags).toEqual(['家里', 'favourite'])
		expect(payload!.tags).toEqual(['家里', 'favourite', '公司'])
	})

	it('非法输入回 400，且不动库里的数据', async () => {
		const token = await clientToken()
		const userId = await currentUserId()
		await seedPeer(userId, { peerId: '111111111', alias: '老机器' })

		const cases: unknown[] = [
			{ data: 'not json at all' },
			{ data: JSON.stringify({ peers: 'nope' }) },
			{ data: JSON.stringify({ tags: [] }) },
			{ data: JSON.stringify({ peers: [{ id: '非法 ID!!' }] }) },
			{},
		]
		for (const body of cases) {
			const response = await call('/api/ab', jsonInit('POST', body, { bearer: token }))
			expect(response.status, JSON.stringify(body)).toBe(400)
			const parsed = await response.json() as { error: string }
			expect(parsed.error).toBeTruthy()
		}

		// 一次失败的推送不能顺手把地址簿清空。
		expect(await peerIds(userId)).toEqual(['111111111'])
	})

	it('超过 D1 绑定参数上限的长列表也能整体替换（150 台）', async () => {
		const token = await clientToken()
		const userId = await currentUserId()
		// 先塞一台「客户端已经不知道」的，验证批量删除走的是同一条语句。
		await seedPeer(userId, { peerId: '999999999', alias: '孤儿' })

		const peers = Array.from({ length: 150 }, (_, index) => ({
			id: `5${String(index).padStart(8, '0')}`,
			alias: `机器 ${index}`,
			tags: index % 10 === 0 ? ['favourite'] : [],
		}))
		const push = await pushAb(token, abData(peers))
		expect(push.status).toBe(200)

		const ids = await peerIds(userId)
		expect(ids).toHaveLength(150)
		expect(ids).not.toContain('999999999')

		const { payload } = await readAb(token)
		expect(payload!.peers).toHaveLength(150)
		// 每 10 台一个收藏，共 15 台。
		expect(payload!.peers.filter((peer) => peer.tags.includes('favourite'))).toHaveLength(15)
	})
})

describe('客户端「可访问的设备」GET /api/peers', () => {
	it('真分页：total 是总数，page 2 拿到第 3、4 条', async () => {
		const token = await clientToken()
		const userId = await currentUserId()
		for (const [peerId, alias] of [
			['100000001', 'a1'],
			['100000002', 'a2'],
			['100000003', 'a3'],
			['100000004', 'a4'],
			['100000005', 'a5'],
		]) {
			await seedPeer(userId, { peerId, alias })
		}

		const response = await call('/api/peers?current=2&pageSize=2&accessible=&status=1', bearer(token))
		expect(response.status).toBe(200)
		const body = await response.json() as PeerPage
		expect(body.total).toBe(5)
		expect(body.data.map((peer) => peer.info.device_name)).toEqual(['a3', 'a4'])
		expect(body.data[0]).toEqual({
			id: '100000003',
			info: { username: '', device_name: 'a3', os: '' },
			status: 1,
			user: '',
			user_name: '',
			device_group_name: '',
			note: '',
		})

		// 最后一页只有一条，total 不变。
		const last = await call('/api/peers?current=3&pageSize=2', bearer(token))
		const lastBody = await last.json() as PeerPage
		expect(lastBody.total).toBe(5)
		expect(lastBody.data).toHaveLength(1)

		// 越界页是空列表，不是 404。
		const beyond = await call('/api/peers?current=9&pageSize=2', bearer(token))
		const beyondBody = await beyond.json() as PeerPage
		expect(beyondBody).toMatchObject({ total: 5, data: [] })
	})

	it('pageSize 超过 100 被夹到 100', async () => {
		const token = await clientToken()
		const userId = await currentUserId()
		for (let index = 0; index < 3; index++) {
			await seedPeer(userId, { peerId: `10000000${index}`, alias: `b${index}` })
		}

		const response = await call('/api/peers?current=1&pageSize=99999', bearer(token))
		const body = await response.json() as PeerPage
		expect(body.total).toBe(3)
		expect(body.data).toHaveLength(3)
	})

	it('空库回空页（客户端不会因此报错）', async () => {
		const token = await clientToken()
		const response = await call('/api/peers?current=1&pageSize=100&accessible=&status=1', bearer(token))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ total: 0, data: [] })
	})
})

describe('客户端设备组 / 用户列表', () => {
	it('设备组名去重、忽略空分组、分页正确', async () => {
		const token = await clientToken()
		const userId = await currentUserId()
		await seedPeer(userId, { peerId: '100000001', group: '家里' })
		await seedPeer(userId, { peerId: '100000002', group: '公司' })
		await seedPeer(userId, { peerId: '100000003', group: '家里' })
		await seedPeer(userId, { peerId: '100000004', group: '' })
		await seedPeer(userId, { peerId: '100000005' })

		const response = await call('/api/device-group/accessible?current=1&pageSize=100', bearer(token))
		expect(response.status).toBe(200)
		const body = await response.json() as GroupPage
		expect(body.total).toBe(2)
		expect(body.data.map((group) => group.name).sort()).toEqual(['公司', '家里'])
		expect(body.data.every((group) => group.name !== '')).toBe(true)

		const page2 = await call('/api/device-group/accessible?current=2&pageSize=1', bearer(token))
		const page2Body = await page2.json() as GroupPage
		expect(page2Body.total).toBe(2)
		expect(page2Body.data).toHaveLength(1)
	})

	it('用户列表返回当前账号', async () => {
		const token = await clientToken()
		const response = await call('/api/users?current=1&pageSize=100&accessible=', bearer(token))
		expect(response.status).toBe(200)
		const body = await response.json() as UserPage
		expect(body.total).toBe(1)
		expect(body.data).toEqual([{
			name: USERNAME,
			display_name: '客户端测试',
			email: '',
			note: '',
			status: 1,
			is_admin: true,
		}])

		// 只有一页数据，翻页翻过头就是空列表，但 total 仍然真实。
		const page2 = await call('/api/users?current=2&pageSize=100', bearer(token))
		const page2Body = await page2.json() as UserPage
		expect(page2Body).toMatchObject({ total: 1, data: [] })
	})
})

describe('客户端接口的认证', () => {
	it('没带 token 一律 401，错误体是 {error}', async () => {
		const cases: Array<[string, RequestInit | undefined]> = [
			['/api/ab', undefined],
			['/api/ab', jsonInit('POST', { data: abData([]) })],
			['/api/peers?current=1&pageSize=100&accessible=&status=1', undefined],
			['/api/device-group/accessible?current=1&pageSize=100', undefined],
			['/api/users?current=1&pageSize=100&accessible=', undefined],
		]
		for (const [path, init] of cases) {
			const response = await call(path, init)
			expect(response.status, path).toBe(401)
			const body = await response.json() as { error: string }
			expect(body.error, path).toBeTruthy()
		}
	})

	it('token 不对也是 401（客户端收到就清本地 token 回登录页）', async () => {
		const response = await call('/api/ab', bearer('not-a-real-token'))
		expect(response.status).toBe(401)
		expect(await response.json()).toHaveProperty('error')
	})

	it('logout 之后地址簿接口立刻 401', async () => {
		const token = await clientToken()
		const ok = await call('/api/ab', bearer(token))
		expect(ok.status).toBe(200)

		await call('/api/logout', jsonInit('POST', {}, { bearer: token }))
		const after = await call('/api/ab', bearer(token))
		expect(after.status).toBe(401)
	})
})
