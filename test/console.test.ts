import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import app from '../src/index'
import * as rendezvous from '../src/rendezvous'
import { applySchema } from './schema'

const BASE = 'https://console.example.test'
const PASSWORD = 'Correct-Horse9'

interface Registered {
	cookie: string
	token: string
	user: { id: string; username: string; displayName: string; isAdmin: boolean }
}

/**
 * 登录/注册有按 IP 的内存限流。测试全跑在同一个 isolate 里、默认 IP 都是
 * "unknown"，连着注册十几个就会撞 429。给每个用例发一个独立 IP 绕开，
 * 而不是把限流阈值调松——那样等于让测试掩盖真实行为。
 */
let testIpCounter = 0
let currentIp = '198.18.0.1'

function jsonInit(
	method: string,
	body: unknown,
	options: { cookie?: string; bearer?: string; origin?: string; contentType?: string } = {},
) {
	const headers: Record<string, string> = {
		'Content-Type': options.contentType ?? 'application/json',
		'cf-connecting-ip': currentIp,
	}
	if (options.cookie) headers['Cookie'] = options.cookie
	if (options.bearer) headers['Authorization'] = `Bearer ${options.bearer}`
	if (options.origin) headers['Origin'] = options.origin
	return { method, headers, body: JSON.stringify(body ?? {}) }
}

async function call(path: string, init?: RequestInit): Promise<Response> {
	return app.request(BASE + path, init, env)
}

async function callJson<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
	const response = await call(path, init)
	return { status: response.status, body: await response.json() as T }
}

function cookieFrom(response: Response): string {
	const raw = response.headers.get('set-cookie') ?? ''
	const first = raw.split(';')[0]
	expect(first).toContain('rd_console_session=')
	return first
}

/**
 * 首个账号注册成功后，服务端会自动关闭公开注册。所以同一用例里要建第二个
 * 账号时，先让已经拿到的管理员把开关开回来——这也顺带验证了「管理员能重开」。
 */
let adminCookie = ''

async function register(username: string, password = PASSWORD): Promise<Registered> {
	if (adminCookie) {
		await call(
			'/api/admin/settings',
			jsonInit('PATCH', { allowRegistration: true }, { cookie: adminCookie }),
		)
	}
	const response = await call('/api/auth/register', jsonInit('POST', { username, password }))
	expect(response.status).toBe(201)
	const body = await response.json() as { user: Registered['user'] }
	const cookie = cookieFrom(response)
	if (body.user.isAdmin) adminCookie = cookie
	return {
		cookie,
		token: cookie.slice('rd_console_session='.length),
		user: body.user,
	}
}

beforeEach(async () => {
	testIpCounter += 1
	currentIp = `198.18.${Math.floor(testIpCounter / 250)}.${(testIpCounter % 250) + 1}`
	adminCookie = ''
	await reset()
	await applySchema()
})

describe('账号', () => {
	it('注册后立刻是登录态，用户名按小写归一', async () => {
		const response = await call('/api/auth/register', jsonInit('POST', {
			username: '  Alice ',
			password: PASSWORD,
			displayName: '家里那台',
		}))
		expect(response.status).toBe(201)
		const body = await response.json() as { user: Registered['user'] }
		expect(body.user.username).toBe('alice')
		expect(body.user.displayName).toBe('家里那台')

		const me = await callJson<{ user: Registered['user'] }>('/api/auth/me', {
			headers: { Cookie: cookieFrom(response) },
		})
		expect(me.status).toBe(200)
		expect(me.body.user.username).toBe('alice')
	})

	it('同一用户名重复注册返回 409（大小写不敏感）', async () => {
		const first = await register('dup')
		// 首个管理员建好后注册已自动关闭；先把开关开回来，才能测到重名判定。
		await call(
			'/api/admin/settings',
			jsonInit('PATCH', { allowRegistration: true }, { cookie: first.cookie }),
		)
		const again = await callJson<{ error: string }>(
			'/api/auth/register',
			jsonInit('POST', { username: 'DUP', password: PASSWORD }),
		)
		expect(again.status).toBe(409)
	})

	it('用户名允许中文、下划线、点、短横线', async () => {
		const response = await call('/api/auth/register', jsonInit('POST', {
			username: '家里_的.那-台',
			password: PASSWORD,
		}))
		expect(response.status).toBe(201)
	})

	it('用户名含空格或符号时拒绝', async () => {
		for (const bad of ['a b', 'a@b', 'a/b', 'a'.repeat(25), 'x']) {
			const response = await callJson<{ error: string }>(
				'/api/auth/register',
				jsonInit('POST', { username: bad, password: PASSWORD }),
			)
			expect(response.status, `username=${bad}`).toBe(400)
		}
	})

	it('密码必须同时有小写、大写、数字，且至少 6 位', async () => {
		const cases: [string, string][] = [
			['Abc12', '太短'],
			['abcdefg1', '缺大写'],
			['ABCDEFG1', '缺小写'],
			['Abcdefgh', '缺数字'],
			['Ab1', '太短'],
		]
		for (const [password, label] of cases) {
			const response = await callJson<{ error: string }>(
				'/api/auth/register',
				jsonInit('POST', { username: 'pw-' + label, password }),
			)
			expect(response.status, `${label} (${password})`).toBe(400)
		}

		// 刚好 6 位且三类齐全，应该通过。
		const ok = await call('/api/auth/register', jsonInit('POST', {
			username: 'pw-ok',
			password: 'Abc123',
		}))
		expect(ok.status).toBe(201)
	})

	it('密码错了返回 401，对了返回新会话', async () => {
		await register('bob')

		const wrong = await callJson<{ error: string }>(
			'/api/auth/login',
			jsonInit('POST', { username: 'bob', password: 'Wrong-Password0' }),
		)
		expect(wrong.status).toBe(401)

		const ok = await call('/api/auth/login', jsonInit('POST', {
			username: 'BOB',
			password: PASSWORD,
		}))
		expect(ok.status).toBe(200)
		expect(cookieFrom(ok)).toContain('rd_console_session=')
	})

	it('未登录访问 /auth/me 返回 401', async () => {
		const me = await callJson<{ error: string }>('/api/auth/me')
		expect(me.status).toBe(401)
	})

	it('支持 Authorization: Bearer', async () => {
		const account = await register('bearer')
		const me = await callJson<{ user: Registered['user'] }>('/api/auth/me', {
			headers: { Authorization: `Bearer ${account.token}` },
		})
		expect(me.status).toBe(200)
		expect(me.body.user.username).toBe('bearer')
	})

	it('退出后旧会话立刻失效', async () => {
		const account = await register('bye')
		const out = await call('/api/auth/logout', jsonInit('POST', {}, { cookie: account.cookie }))
		expect(out.status).toBe(200)

		const me = await callJson<{ error: string }>('/api/auth/me', {
			headers: { Cookie: account.cookie },
		})
		expect(me.status).toBe(401)
	})

	it('写操作必须带 application/json', async () => {
		const response = await call('/api/auth/login', {
			method: 'POST',
			headers: { 'Content-Type': 'text/plain' },
			body: 'username=a&password=b',
		})
		expect(response.status).toBe(415)
	})

	it('跨站 Origin 被拒绝', async () => {
		const response = await call('/api/auth/login', jsonInit(
			'POST',
			{ username: 'a', password: PASSWORD },
			{ origin: 'https://evil.example' },
		))
		expect(response.status).toBe(403)
	})

	it('同源 Origin 放行', async () => {
		const response = await call('/api/auth/login', jsonInit(
			'POST',
			{ username: 'nobody', password: PASSWORD },
			{ origin: BASE },
		))
		// 用户不存在，但过了 CSRF 检查，说明没被 403 挡。
		expect(response.status).toBe(401)
	})
})

describe('管理员与注册开关', () => {
	it('第一个注册的账号是管理员，之后的是普通用户', async () => {
		const first = await register('first')
		expect(first.user.isAdmin).toBe(true)

		const second = await register('second')
		expect(second.user.isAdmin).toBe(false)
	})

	it('首个管理员建好后自动关闭公开注册', async () => {
		// 空库时还允许注册，登录页要能显示「注册」页签。
		const initial = await callJson<{ allowRegistration: boolean }>('/api/settings')
		expect(initial.body.allowRegistration).toBe(true)

		await register('owner')

		const after = await callJson<{ allowRegistration: boolean }>('/api/settings')
		expect(after.body.allowRegistration).toBe(false)

		// 陌生人这时候注册会被拒。
		const blocked = await callJson<{ error: string }>(
			'/api/auth/register',
			jsonInit('POST', { username: 'stranger', password: PASSWORD }),
		)
		expect(blocked.status).toBe(403)
		expect(blocked.body.error).toContain('关闭注册')
	})

	it('非管理员改不了设置', async () => {
		await register('owner')
		const guest = await register('guest')

		const denied = await callJson<{ error: string }>(
			'/api/admin/settings',
			jsonInit('PATCH', { allowRegistration: false }, { cookie: guest.cookie }),
		)
		expect(denied.status).toBe(403)

		const readDenied = await callJson<{ error: string }>('/api/admin/settings', {
			headers: { Cookie: guest.cookie },
		})
		expect(readDenied.status).toBe(403)
	})

	it('管理员能重开注册，也能再关回去；登录页开关同步', async () => {
		const owner = await register('owner')

		// 首个管理员建好后默认已关。
		const before = await callJson<{ allowRegistration: boolean }>('/api/settings')
		expect(before.body.allowRegistration).toBe(false)

		const reopened = await callJson<{ allowRegistration: boolean }>(
			'/api/admin/settings',
			jsonInit('PATCH', { allowRegistration: true }, { cookie: owner.cookie }),
		)
		expect(reopened.status).toBe(200)
		expect(reopened.body.allowRegistration).toBe(true)

		const afterOpen = await callJson<{ allowRegistration: boolean }>('/api/settings')
		expect(afterOpen.body.allowRegistration).toBe(true)

		const late = await call('/api/auth/register', jsonInit('POST', {
			username: 'late',
			password: PASSWORD,
		}))
		expect(late.status).toBe(201)

		const patched = await callJson<{ allowRegistration: boolean }>(
			'/api/admin/settings',
			jsonInit('PATCH', { allowRegistration: false }, { cookie: owner.cookie }),
		)
		expect(patched.status).toBe(200)
		expect(patched.body.allowRegistration).toBe(false)

		const blocked = await callJson<{ error: string }>(
			'/api/auth/register',
			jsonInit('POST', { username: 'too-late', password: PASSWORD }),
		)
		expect(blocked.status).toBe(403)
		expect(blocked.body.error).toContain('关闭注册')

		// 已有账号还能正常登录。
		const login = await call('/api/auth/login', jsonInit('POST', {
			username: 'owner',
			password: PASSWORD,
		}))
		expect(login.status).toBe(200)
	})

	it('管理员设置接口返回账号数量', async () => {
		const owner = await register('owner')
		await register('second')
		const settings = await callJson<{ allowRegistration: boolean; userCount: number }>(
			'/api/admin/settings',
			{ headers: { Cookie: owner.cookie } },
		)
		expect(settings.status).toBe(200)
		expect(settings.body.userCount).toBe(2)
	})
})

describe('服务器配置', () => {
	it('新增时自动剥掉 scheme 和路径', async () => {
		const account = await register('srv')
		const created = await callJson<{ server: { host: string; relayHost: string; apiHost: string } }>(
			'/api/servers',
			jsonInit('POST', {
				name: '家里的中继',
				host: 'https://rd.example.com/some/path',
				relayHost: 'rd.example.com',
				apiHost: 'rd.example.com',
				publicKey: 'wqi85NDKNH2FfSJK4b9J42V7s1cVLQSK4gB2lQLNjEk=',
			}, { cookie: account.cookie }),
		)
		expect(created.status).toBe(201)
		expect(created.body.server.host).toBe('rd.example.com')
		expect(created.body.server.apiHost).toBe('https://rd.example.com')
	})

	it('未登录不能读写服务器', async () => {
		expect((await call('/api/servers')).status).toBe(401)
		expect((await call('/api/servers', jsonInit('POST', { name: 'x', host: 'a.com' }))).status).toBe(401)
	})

	it('增删改查闭环', async () => {
		const account = await register('crud')
		const created = await callJson<{ server: { id: string; name: string; favorite: boolean } }>(
			'/api/servers',
			jsonInit('POST', { name: 'A', host: 'a.example.com' }, { cookie: account.cookie }),
		)
		expect(created.status).toBe(201)
		const id = created.body.server.id

		const patched = await callJson<{ server: { name: string; favorite: boolean } }>(
			`/api/servers/${id}`,
			jsonInit('PATCH', { name: 'A2', host: 'a.example.com', favorite: true }, { cookie: account.cookie }),
		)
		expect(patched.status).toBe(200)
		expect(patched.body.server.name).toBe('A2')
		expect(patched.body.server.favorite).toBe(true)

		const listed = await callJson<{ servers: unknown[] }>('/api/servers', {
			headers: { Cookie: account.cookie },
		})
		expect(listed.body.servers).toHaveLength(1)

		const removed = await call(`/api/servers/${id}`, jsonInit('DELETE', {}, { cookie: account.cookie }))
		expect(removed.status).toBe(200)

		const after = await callJson<{ servers: unknown[] }>('/api/servers', {
			headers: { Cookie: account.cookie },
		})
		expect(after.body.servers).toHaveLength(0)
	})

	it('主机名不合法时拒绝', async () => {
		const account = await register('badhost')
		const response = await callJson<{ error: string }>(
			'/api/servers',
			jsonInit('POST', { name: 'x', host: 'has space.com' }, { cookie: account.cookie }),
		)
		expect(response.status).toBe(400)
	})

	it('用户之间互相看不到对方的服务器', async () => {
		const alice = await register('alice2')
		const bob = await register('bob2')
		await callJson('/api/servers', jsonInit(
			'POST',
			{ name: 'alice-only', host: 'alice.example.com' },
			{ cookie: alice.cookie },
		))

		const bobList = await callJson<{ servers: unknown[] }>('/api/servers', {
			headers: { Cookie: bob.cookie },
		})
		expect(bobList.body.servers).toHaveLength(0)

		const aliceList = await callJson<{ servers: { id: string }[] }>('/api/servers', {
			headers: { Cookie: alice.cookie },
		})
		const id = aliceList.body.servers[0].id

		// Bob 拿 Alice 的 id 也删不掉。
		const steal = await call(`/api/servers/${id}`, jsonInit('DELETE', {}, { cookie: bob.cookie }))
		expect(steal.status).toBe(404)
	})
})

describe('地址簿与收藏', () => {
	it('加入地址簿、打标签、收藏', async () => {
		const account = await register('book')
		const created = await callJson<{ peer: { id: string; peerId: string; tags: string[]; favorite: boolean } }>(
			'/api/peers',
			jsonInit('POST', {
				peerId: '123456789',
				alias: '办公室那台',
				groupName: '公司',
				tags: '常连, Win11 ,常连',
			}, { cookie: account.cookie }),
		)
		expect(created.status).toBe(201)
		expect(created.body.peer.tags).toEqual(['常连', 'win11'])
		expect(created.body.peer.favorite).toBe(false)

		const favorited = await callJson<{ peer: { favorite: boolean } }>(
			`/api/peers/${created.body.peer.id}`,
			jsonInit('PATCH', { alias: '办公室那台', favorite: true }, { cookie: account.cookie }),
		)
		expect(favorited.status).toBe(200)
		expect(favorited.body.peer.favorite).toBe(true)
	})

	it('同一设备重复添加返回 409', async () => {
		const account = await register('dup-peer')
		await callJson('/api/peers', jsonInit('POST', { peerId: '111222333' }, { cookie: account.cookie }))
		const again = await callJson<{ error: string }>(
			'/api/peers',
			jsonInit('POST', { peerId: '111222333' }, { cookie: account.cookie }),
		)
		expect(again.status).toBe(409)
	})

	it('设备 ID 不合法时拒绝', async () => {
		const account = await register('badpeer')
		const response = await callJson<{ error: string }>(
			'/api/peers',
			jsonInit('POST', { peerId: 'a b' }, { cookie: account.cookie }),
		)
		expect(response.status).toBe(400)
	})

	it('用户之间地址簿隔离', async () => {
		const alice = await register('alice3')
		const bob = await register('bob3')
		const created = await callJson<{ peer: { id: string } }>(
			'/api/peers',
			jsonInit('POST', { peerId: '555666777' }, { cookie: alice.cookie }),
		)
		const id = created.body.peer.id

		const bobList = await callJson<{ peers: unknown[] }>('/api/peers', {
			headers: { Cookie: bob.cookie },
		})
		expect(bobList.body.peers).toHaveLength(0)

		const steal = await call(`/api/peers/${id}`, jsonInit('DELETE', {}, { cookie: bob.cookie }))
		expect(steal.status).toBe(404)
	})
})

describe('在线状态', () => {
	it('/api/online 把地址簿里的 ID 作为 known 返回', async () => {
		const account = await register('online')
		await callJson('/api/peers', jsonInit('POST', { peerId: '888999000' }, { cookie: account.cookie }))

		const online = await callJson<{ known: string[]; peers: { id: string }[] }>('/api/online', {
			headers: { Cookie: account.cookie },
		})
		expect(online.status).toBe(200)
		expect(online.body.known).toContain('888999000')
	})

	it('hbbs 注册的设备会出现在 /api/online 里', async () => {
		const account = await register('seen')

		// 走真实的 /ws/id 通道注册一台设备，验证 Worker -> DO 内部路由通了。
		const response = await call('/ws/id', {
			headers: {
				Connection: 'Upgrade',
				Upgrade: 'websocket',
				'Sec-WebSocket-Version': '13',
				'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
			},
		})
		expect(response.status).toBe(101)
		const socket = response.webSocket as WebSocket
		socket.accept()

		const reply = new Promise<void>((resolve) => {
			socket.addEventListener('message', () => resolve())
		})
		socket.send(rendezvous.RendezvousMessage.toBinary({
			union: {
				oneofKind: 'registerPk',
				registerPk: rendezvous.RegisterPk.create({
					id: 'device-live',
					uuid: new TextEncoder().encode('device-live-uuid'),
					pk: new Uint8Array(32).fill(3),
				}),
			},
		}))
		await reply

		const online = await callJson<{ peers: { id: string }[] }>('/api/online', {
			headers: { Cookie: account.cookie },
		})
		expect(online.body.peers.map((peer) => peer.id)).toContain('device-live')
	})
})

describe('控制台页面', () => {
	it('GET / 返回 HTML 而不是跳转', async () => {
		const response = await call('/')
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toContain('text/html')
		const html = await response.text()
		expect(html).toContain('RustDesk 中继控制台')
		// 服务器 Key 由服务端从签名私钥派生后注入，用户不再手填。
		expect(html).toContain('meta name="rd-server-key"')
		// 登录页不应该再出现邮箱字段。
		expect(html).not.toContain('you@example.com')
		// 注册要输两遍密码，且前端先做一次一致性校验。
		expect(html).toContain('确认密码')
		expect(html).toContain('两次输入的密码不一致')
		// 注册开关关掉时登录页会显示这句话。
		expect(html).toContain('管理员已关闭注册')
	})

	it('RustDesk Pro 的 /api/sysinfo 仍然是 JSON 404', async () => {
		const response = await call('/api/sysinfo')
		expect(response.status).toBe(404)
		expect(response.headers.get('content-type')).toContain('application/json')
	})
})
