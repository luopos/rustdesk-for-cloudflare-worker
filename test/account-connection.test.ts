import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import app from '../src/index'
import type { WorkerEnv } from '../src/env'
import { applySchema } from './schema'

const BASE = 'https://console.example.test'
const isolated = { ...env, ACCOUNT_ISOLATION: '1' } as WorkerEnv
let counter = 0
let adminCookie = ''
function request(path: string, cookie = '') {
	return app.request(BASE + path, { headers: { Cookie: cookie } }, isolated)
}
async function post(path: string, body: unknown, cookie = '') {
	return app.request(BASE + path, { method: path.includes('settings') ? 'PATCH' : 'POST', headers: {
		'Content-Type': 'application/json', Cookie: cookie, 'cf-connecting-ip': `198.20.0.${++counter}`,
	}, body: JSON.stringify(body) }, isolated)
}
async function register(username: string) {
	if (adminCookie) await post('/api/admin/settings', { allowRegistration: true }, adminCookie)
	const response = await post('/api/auth/register', { username, password: 'Correct-Horse9' })
	expect(response.status).toBe(201)
	const cookie = response.headers.get('set-cookie')!.split(';')[0]!
	if (!adminCookie) adminCookie = cookie
	return cookie
}
beforeEach(async () => {
	await reset()
	await applySchema()
	adminCookie = ''
})
describe('本人连接配置', () => {
	it('匿名请求不能获取账号配置', async () => {
		expect((await request('/api/account/connection')).status).toBe(401)
	})
	it('普通用户也能读取，账号 Key 唯一且重复读取稳定，无私钥与主凭据', async () => {
		const owner = await register('owner')
		const member = await register('member')
		const first = await request('/api/account/connection', owner)
		expect(first.headers.get('cache-control')).toBe('no-store')
		const a = await first.json() as { publicKey: string }
		const b = await (await request('/api/account/connection', member)).json() as { publicKey: string }
		expect(a.publicKey).not.toBe(b.publicKey)
		expect(atob(a.publicKey)).toHaveLength(32)
		expect(await (await request('/api/account/connection', owner)).json()).toEqual(a)
		expect(a).toMatchObject({ idServer: 'console.example.test', relayServer: 'console.example.test',
			apiServer: BASE, accountIsolation: true, bindingRequired: true, websocket: true,
			clientOptions: { 'allow-websocket': 'Y', 'enable-webrtc': 'Y' } })
		const text = JSON.stringify(a)
		for (const secret of [isolated.CRED_KEY, isolated.RELAY_KEY, isolated.HBBS_SIGN_SK]) {
			if (secret) expect(text).not.toContain(secret)
		}
		expect(Object.keys(a).sort()).toEqual(['idServer', 'relayServer', 'apiServer', 'publicKey',
			'accountIsolation', 'bindingRequired', 'websocket', 'clientOptions'].sort())
	})
	it('页面不共享缓存且公钥来自当前登录账号，不接受 URL 覆盖身份', async () => {
		const owner = await register('pageowner')
		const member = await register('pagemember')
		const a = await (await request('/api/account/connection', owner)).json() as { publicKey: string }
		const b = await (await request('/api/account/connection', member)).json() as { publicKey: string }
		const response = await request('/client', member)
		expect(response.headers.get('cache-control')).toContain('no-store')
		const html = await response.text()
		expect(html).toContain(b.publicKey)
		expect(html).not.toContain(a.publicKey)
		const anonymous = await (await request('/client')).text()
		expect(anonymous).not.toContain(b.publicKey)
	})
	it('兼容模式只下发验签公钥，绝不把 RELAY_KEY 原文当 Key', async () => {
		const response = await app.request(BASE + '/api/auth/register', { method: 'POST', headers: {
			'Content-Type': 'application/json', 'cf-connecting-ip': '198.22.0.1',
		}, body: JSON.stringify({ username: 'compat', password: 'Correct-Horse9' }) }, env)
		expect(response.status).toBe(201)
		const cookie = response.headers.get('set-cookie')!.split(';')[0]!
		const body = await app.request(BASE + '/api/account/connection', { headers: { Cookie: cookie } }, env)
		const config = await body.json() as { publicKey: string; accountIsolation: boolean; bindingRequired: boolean }
		expect(config.accountIsolation).toBe(false)
		expect(config.bindingRequired).toBe(false)
		expect(config.publicKey).not.toBe((env as unknown as { RELAY_KEY?: string }).RELAY_KEY)
		expect(atob(config.publicKey)).toHaveLength(32)
	})
})
