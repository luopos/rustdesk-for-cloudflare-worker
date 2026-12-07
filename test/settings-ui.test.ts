/**
 * 控制台「设置」页回归：普通账号必须能看到自己账号的连接配置，并能逐项/整体复制；
 * 复制失败不得虚报成功，登录账号切换时旧数据不得串号。
 *
 * 做法和 scripts/check-console-render.mjs 一样：从 renderConsole() 的 HTML 里抽出
 * 内联脚本，在严格 DOM 桩里跑。区别是这里直接驱动登录后的设置页，并对 fetch 做
 * 可控的失败/延迟，验证加载、失败、重试和登出清空。
 */
import { describe, expect, it, vi } from 'vitest'
import { renderConsole } from '../src/ui'

const USER = {
	id: 'user-alice',
	username: 'alice',
	displayName: 'Alice',
	isAdmin: false,
	createdAt: 1,
}

const CONNECTION = {
	idServer: 'rd.example.test',
	relayServer: 'relay.example.test',
	apiServer: 'https://api.example.test',
	publicKey: 'AliceOnlyPublicKey_0123456789abcdef=',
	websocket: true,
	accountIsolation: true,
	bindingRequired: true,
	clientOptions: { 'allow-websocket': 'Y', 'enable-webrtc': 'Y' },
}

const XSS = '<img src=x onerror=globalThis.__pwned=1>'

// --- 严格 DOM 桩 -------------------------------------------------------------

class StubNode {
	nodeType: number
	tagName: string
	childNodes: StubNode[]
	attrs: Record<string, string>
	listeners: Record<string, Array<(event: unknown) => unknown>>
	parentNode: StubNode | null
	hidden: boolean
	disabled: boolean
	checked: boolean
	value: string
	_text: string

	constructor(tag: string) {
		this.nodeType = tag === '#text' ? 3 : 1
		this.tagName = String(tag || '').toUpperCase()
		this.childNodes = []
		this.attrs = {}
		this.listeners = {}
		this.parentNode = null
		this.hidden = false
		this.disabled = false
		this.checked = false
		this.value = ''
		this._text = ''
	}

	get firstChild(): StubNode | null {
		return this.childNodes[0] || null
	}

	get children(): StubNode[] {
		return this.childNodes.filter((child) => child.nodeType === 1)
	}

	appendChild(child: StubNode) {
		if (!child || typeof child.nodeType !== 'number') {
			throw new TypeError("Failed to execute 'appendChild' on 'Node': parameter 1 is not of type 'Node'.")
		}
		this.childNodes.push(child)
		child.parentNode = this
		return child
	}

	removeChild(child: StubNode) {
		const index = this.childNodes.indexOf(child)
		if (index >= 0) {
			this.childNodes.splice(index, 1)
			child.parentNode = null
		}
		return child
	}

	setAttribute(key: string, value: string) {
		this.attrs[key] = String(value)
		// 和浏览器一样：disabled 属性会反映到 property 上。
		if (key === 'disabled') this.disabled = true
	}

	removeAttribute(key: string) {
		delete this.attrs[key]
		if (key === 'disabled') this.disabled = false
	}

	getAttribute(key: string) {
		return Object.prototype.hasOwnProperty.call(this.attrs, key) ? this.attrs[key] : null
	}

	addEventListener(type: string, handler: (event: unknown) => unknown) {
		;(this.listeners[type] = this.listeners[type] || []).push(handler)
	}

	removeEventListener(type: string, handler: (event: unknown) => unknown) {
		const list = this.listeners[type]
		if (list) this.listeners[type] = list.filter((item) => item !== handler)
	}

	fire(type: string) {
		return Promise.all((this.listeners[type] || []).map((handler) => handler({ preventDefault() {} })))
	}

	focus() {}
	select() {}

	get textContent(): string {
		if (this.nodeType === 3) return this._text
		return this.childNodes.map((child) => child.textContent).join('')
	}

	set textContent(value: string) {
		this.childNodes.length = 0
		const text = String(value)
		if (text.length > 0) {
			const node = new StubNode('#text')
			node._text = text
			node.parentNode = this
			this.childNodes.push(node)
		}
	}

	get className(): string {
		return this.attrs.class || ''
	}

	set className(value: string) {
		this.attrs.class = String(value)
	}
}

function findAll(node: StubNode, predicate: (node: StubNode) => boolean, out: StubNode[] = []): StubNode[] {
	if (predicate(node)) out.push(node)
	for (const child of node.childNodes) findAll(child, predicate, out)
	return out
}

function byText(node: StubNode, text: string): StubNode | undefined {
	return findAll(node, (item) => item.nodeType === 1 && item.textContent === text)[0]
}

function byId(node: StubNode, id: string): StubNode | undefined {
	return findAll(node, (item) => item.attrs.id === id)[0]
}

function buttons(node: StubNode): StubNode[] {
	return findAll(node, (item) => item.tagName === 'BUTTON')
}

function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((res) => {
		resolve = res
	})
	return { promise, resolve }
}

interface FetchCall {
	url: string
	init: { method: string; body?: string; credentials?: string; headers?: Record<string, string> }
}

interface Harness {
	app: StubNode
	meta: StubNode
	calls: FetchCall[]
	clipboard: { writeText: ReturnType<typeof vi.fn> }
	execCommand: ReturnType<typeof vi.fn>
	respond: (handler: (url: string, init: FetchCall['init']) => unknown) => void
	flush: () => Promise<void>
	openSettings: () => Promise<void>
}

// --- 从 renderConsole() 的输出里抽出内联脚本 --------------------------------
const html = renderConsole({ host: 'rd.example.test', origin: 'https://rd.example.test' })
const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html)
if (!scriptMatch) throw new Error('renderConsole 的输出里没有内联脚本')
const script = scriptMatch[1]

/**
 * workerd 的 node:vm 不实现 runInNewContext；测试池支持 new Function。
 * 浏览器依赖全部以函数参数注入，各 harness 的异步回调保留独立词法作用域，
 * 不修改 globalThis、真实 fetch 或计时器，也不需要预编译测试夹具。
 */
function runConsoleScript(source: string, sandbox: Record<string, unknown>) {
	const names = Object.keys(sandbox)
	const execute = new Function(...names, source)
	execute(...names.map((name) => sandbox[name]))
}

function startHarness(options: {
	user?: typeof USER | null
	connection?: typeof CONNECTION | null
	connectionStatus?: number
} = {}): Harness {
	const app = new StubNode('div')
	app.attrs.id = 'app'
	const body = new StubNode('body')
	body.appendChild(app)
	const meta = new StubNode('meta')
	meta.attrs.name = 'rd-server-key'
	meta.attrs.content = 'STALE-CONSOLE-KEY'

	const calls: FetchCall[] = []
	const clipboard = { writeText: vi.fn(async () => {}) }
	const execCommand = vi.fn(() => true)
	let responder: ((url: string, init: FetchCall['init']) => unknown) | null = null
	const user = options.user === undefined ? USER : options.user
	const connection = options.connection === undefined ? CONNECTION : options.connection
	const connectionStatus = options.connectionStatus ?? 200

	const document = {
		createElement: (tag: string) => new StubNode(tag),
		createTextNode: (text: string) => {
			const node = new StubNode('#text')
			node._text = String(text)
			return node
		},
		getElementById: (id: string) => (id === 'app' ? app : null),
		querySelector: (selector: string) => (selector === 'meta[name="rd-server-key"]' ? meta : null),
		body,
		execCommand,
	}

	const fetchStub = async (url: string, init: FetchCall['init']) => {
		calls.push({ url: String(url), init: init || { method: 'GET' } })
		if (responder) {
			const custom = responder(String(url), init || { method: 'GET' })
			if (custom !== undefined) return custom
		}
		let status = 200
		let payload: unknown = {}
		if (url.indexOf('/api/settings') === 0) {
			payload = { allowRegistration: true }
		} else if (url.indexOf('/api/auth/me') === 0) {
			if (!user) {
				status = 401
				payload = { error: '未登录' }
			} else {
				payload = { user }
			}
		} else if (url.indexOf('/api/peers') === 0) {
			payload = { peers: [] }
		} else if (url.indexOf('/api/online') === 0) {
			payload = { peers: [], known: [] }
		} else if (url.indexOf('/api/account/connection') === 0) {
			status = connectionStatus
			payload = connectionStatus === 200 ? connection : { error: '后端暂时不可用' }
		} else if (url.indexOf('/api/admin/settings') === 0) {
			payload = { allowRegistration: true, userCount: 1 }
		}
		return {
			ok: status >= 200 && status < 300,
			status,
			headers: { get: () => 'application/json' },
			json: async () => payload,
			text: async () => JSON.stringify(payload),
		}
	}

	const location = { href: 'https://rd.example.test/', origin: 'https://rd.example.test' }
	runConsoleScript(script, {
		document,
		window: { location },
		location,
		navigator: { clipboard, userAgent: 'node' },
		localStorage: { getItem: () => null, setItem: () => {} },
		setTimeout,
		clearTimeout,
		setInterval: () => 0,
		clearInterval: () => {},
		console: { log: () => {}, warn: () => {}, error: () => {} },
		fetch: fetchStub,
	})

	/** 等 fetch 链和 render 跑完。setTimeout(0) 在 workerd 里也能推进微任务。 */
	const flush = async () => {
		for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0))
	}

	const openSettings = async () => {
		await flush()
		const tab = buttons(app).find((node) => node.textContent.indexOf('设置') === 0)
		if (!tab) throw new Error('登录后找不到「设置」页签')
		await tab.fire('click')
		await flush()
	}

	return {
		app,
		meta,
		calls,
		clipboard,
		execCommand,
		respond: (handler) => { responder = handler },
		flush,
		openSettings,
	}
}

function connectionCalls(harness: Harness) {
	return harness.calls.filter((call) => call.url.indexOf('/api/account/connection') === 0)
}

function jsonResponse(payload: unknown, status = 200) {
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: () => 'application/json' },
		json: async () => payload,
		text: async () => JSON.stringify(payload),
	}
}

// --- 用例 -------------------------------------------------------------------

describe('设置页：当前账号连接配置', () => {
	it('普通账号也能打开设置，并渲染自己的 ID/中继/API/Key 与客户端参数', async () => {
		const harness = startHarness()
		await harness.openSettings()

		// 普通账号不应再看到管理员专属的注册开关，但必须看得到连接配置。
		expect(byText(harness.app, '开放注册（管理员）')).toBeUndefined()
		expect(byText(harness.app, '中继服务器配置（当前账号）')).toBeDefined()
		expect(harness.calls.some((call) => call.url.indexOf('/api/admin/settings') === 0)).toBe(false)

		const connectionCall = connectionCalls(harness)[0]
		expect(connectionCall.init.method).toBe('GET')
		expect(connectionCall.init.credentials).toBe('same-origin')

		expect(byId(harness.app, 'connection-idServer')?.value).toBe(CONNECTION.idServer)
		expect(byId(harness.app, 'connection-relayServer')?.value).toBe(CONNECTION.relayServer)
		expect(byId(harness.app, 'connection-apiServer')?.value).toBe(CONNECTION.apiServer)
		expect(byId(harness.app, 'connection-publicKey')?.value).toBe(CONNECTION.publicKey)
		expect(byId(harness.app, 'connection-websocket')?.value).toBe('allow-websocket=Y')
		expect(byId(harness.app, 'connection-webrtc')?.value).toBe('enable-webrtc=Y')

		// 只读字段仍可选中/聚焦，不能是 disabled。
		for (const id of ['connection-idServer', 'connection-relayServer', 'connection-apiServer', 'connection-publicKey']) {
			const input = byId(harness.app, id)
			expect(input?.attrs.readonly).toBeDefined()
			expect(input?.disabled).toBe(false)
		}

		expect(byText(harness.app, '账号隔离：已启用')).toBeDefined()
		expect(byText(harness.app, '设备绑定：必须绑定到当前账号')).toBeDefined()
		// 文案必须明确 Key 是公钥，避免用户以为拿到了私钥。
		expect(harness.app.textContent).toContain('Ed25519 公钥，不是私钥')
	})

	it('逐项复制与整体复制调用剪贴板，整体复制包含全部连接参数', async () => {
		const harness = startHarness()
		await harness.openSettings()

		// 每个字段都有独立复制按钮。
		const fieldCopies = buttons(harness.app).filter((node) => (node.attrs['aria-label'] || '').indexOf('复制 ') === 0)
		expect(fieldCopies).toHaveLength(6)
		for (const label of ['ID 服务器', '中继服务器', 'API 服务器', 'Key（账号 Ed25519 公钥）', '允许 WebSocket', '启用 WebRTC']) {
			expect(fieldCopies.some((node) => node.attrs['aria-label'] === '复制 ' + label)).toBe(true)
		}

		const relayCopy = fieldCopies.find((node) => node.attrs['aria-label'] === '复制 中继服务器')
		await relayCopy!.fire('click')
		await harness.flush()
		expect(harness.clipboard.writeText).toHaveBeenLastCalledWith(CONNECTION.relayServer)

		const keyCopy = buttons(harness.app).find((node) => node.attrs['aria-label'] === '复制 Key（账号 Ed25519 公钥）')
		expect(keyCopy).toBeDefined()
		await keyCopy!.fire('click')
		await harness.flush()
		expect(harness.clipboard.writeText).toHaveBeenLastCalledWith(CONNECTION.publicKey)
		expect(byText(harness.app, '已复制：Key（账号 Ed25519 公钥） ✓')).toBeDefined()

		const copyAll = byText(harness.app, '复制整套配置')
		expect(copyAll).toBeDefined()
		await copyAll!.fire('click')
		await harness.flush()

		const calls = harness.clipboard.writeText.mock.calls
		const copied = calls[calls.length - 1]?.[0] as string
		expect(copied).toContain('ID Server: ' + CONNECTION.idServer)
		expect(copied).toContain('Relay Server: ' + CONNECTION.relayServer)
		expect(copied).toContain('API Server: ' + CONNECTION.apiServer)
		expect(copied).toContain('Key: ' + CONNECTION.publicKey)
		expect(copied).toContain('allow-websocket=Y')
		expect(copied).toContain('enable-webrtc=Y')
		expect(copied.split('\n')).toHaveLength(6)
	})

	it('剪贴板与兼容复制都失败时明确报错，不显示「已复制」', async () => {
		const harness = startHarness()
		await harness.openSettings()

		harness.clipboard.writeText.mockRejectedValue(new Error('denied'))
		harness.execCommand.mockReturnValue(false)

		const copyAll = byText(harness.app, '复制整套配置')
		await copyAll!.fire('click')
		await harness.flush()

		expect(byText(harness.app, '整套配置已复制 ✓')).toBeUndefined()
		const failure = byText(harness.app, '复制失败，请选中文本后手动复制。')
		expect(failure).toBeDefined()
		expect(failure?.attrs.role).toBe('alert')
	})

	it('加载失败显示错误和重试按钮，重试成功后恢复配置', async () => {
		const harness = startHarness({ connectionStatus: 503 })
		await harness.openSettings()

		expect(byText(harness.app, '连接配置加载失败，请重试。')).toBeDefined()
		const retry = byText(harness.app, '重试')
		expect(retry).toBeDefined()
		expect(connectionCalls(harness)).toHaveLength(1)

		harness.respond((url) => {
			if (url.indexOf('/api/account/connection') !== 0) return undefined
			return jsonResponse(CONNECTION)
		})
		await retry!.fire('click')
		await harness.flush()

		expect(connectionCalls(harness)).toHaveLength(2)
		expect(byId(harness.app, 'connection-relayServer')?.value).toBe(CONNECTION.relayServer)
		expect(byText(harness.app, '连接配置加载失败，请重试。')).toBeUndefined()
	})

	it('后端返回不完整配置时不渲染半截数据，而是报错可重试', async () => {
		const harness = startHarness({
			connection: { ...CONNECTION, publicKey: undefined } as unknown as typeof CONNECTION,
		})
		await harness.openSettings()

		expect(byId(harness.app, 'connection-relayServer')).toBeUndefined()
		expect(byText(harness.app, '连接配置加载失败，请重试。')).toBeDefined()
	})

	it('配置文本按 textContent 渲染，不执行服务端返回的 HTML', async () => {
		const harness = startHarness({
			connection: {
				...CONNECTION,
				relayServer: XSS,
				publicKey: XSS,
			},
		})
		await harness.openSettings()

		expect(byId(harness.app, 'connection-relayServer')?.value).toBe(XSS)
		expect(byId(harness.app, 'connection-publicKey')?.value).toBe(XSS)
		expect(findAll(harness.app, (node) => node.tagName === 'IMG')).toHaveLength(0)
		expect((globalThis as Record<string, unknown>).__pwned).toBeUndefined()
		expect(script).not.toContain('innerHTML')
		expect(html).not.toContain('innerHTML')
	})

	it('控制台链接不携带账号 Key，只带设备 ID', async () => {
		const harness = startHarness()
		await harness.openSettings()
		const link = findAll(harness.app, (node) => node.tagName === 'A' && node.textContent === '网页客户端')[0]
		expect(link?.attrs.href).toBe('/client')
		expect(harness.meta.attrs.content).toBe('')
		// 公钥不能出现在任何请求 URL 里（只允许出现在 account/connection 的响应中）。
		expect(harness.calls.every((call) => call.url.indexOf(CONNECTION.publicKey) < 0)).toBe(true)
	})

	it('加载中不展示旧账号字段；迟到的旧响应不会写回页面，登出后清空', async () => {
		const harness = startHarness()
		await harness.openSettings()
		expect(byId(harness.app, 'connection-publicKey')?.value).toBe(CONNECTION.publicKey)

		// 重新加载期间旧配置必须立刻消失，避免把上一个账号的 Key 当成当前的。
		const pending = deferred<unknown>()
		harness.respond((url) => {
			if (url.indexOf('/api/account/connection') !== 0) return undefined
			return pending.promise
		})
		const reload = byText(harness.app, '重新加载')
		await reload!.fire('click')
		await harness.flush()
		expect(byId(harness.app, 'connection-publicKey')).toBeUndefined()
		expect(harness.app.textContent).toContain('正在加载当前账号的连接配置')

		// 请求还没回来就登出：登出后迟到的响应必须被丢弃，不能把 Key 写回登录页。
		const logout = byText(harness.app, '退出')
		await logout!.fire('click')
		await harness.flush()
		expect(byText(harness.app, '登录')).toBeDefined()

		pending.resolve(jsonResponse(CONNECTION))
		await harness.flush()
		expect(byText(harness.app, '登录')).toBeDefined()
		expect(byId(harness.app, 'connection-publicKey')).toBeUndefined()
		expect(harness.app.textContent).not.toContain(CONNECTION.publicKey)
		expect(harness.meta.attrs.content).toBe('')
	})

	it('兼容模式标明部署公钥，不冒充账号独立 Key', async () => {
		const harness = startHarness({
			connection: { ...CONNECTION, accountIsolation: false, bindingRequired: false },
		})
		await harness.openSettings()

		expect(byId(harness.app, 'connection-publicKey')).toBeDefined()
		expect(harness.app.textContent).toContain('Key（部署公钥）')
		expect(harness.app.textContent).toContain('当前是兼容模式')
		expect(byText(harness.app, '账号隔离：未启用（兼容模式）')).toBeDefined()
	})

	it('公钥为空时禁止复制并提示联系管理员，不谎称复制成功', async () => {
		const harness = startHarness({ connection: { ...CONNECTION, publicKey: '' } })
		await harness.openSettings()

		expect(byId(harness.app, 'connection-publicKey')?.value).toBe('')
		expect(byText(harness.app, '当前部署未提供可展示的公钥，无法复制整套配置。请联系部署管理员确认连接 Key。')).toBeDefined()
		const copyAll = byText(harness.app, '复制整套配置')
		expect(copyAll?.disabled).toBe(true)
		await copyAll!.fire('click')
		await harness.flush()
		expect(harness.clipboard.writeText).not.toHaveBeenCalled()
		expect(harness.app.textContent).not.toContain('已复制 ✓')
	})

	it('管理员仍能看到注册开关，且同样能复制自己的连接配置', async () => {
		const harness = startHarness({ user: { ...USER, id: 'admin', username: 'owner', isAdmin: true } })
		await harness.openSettings()

		expect(byText(harness.app, '开放注册（管理员）')).toBeDefined()
		expect(byText(harness.app, '允许新用户注册')).toBeDefined()
		expect(byId(harness.app, 'connection-publicKey')?.value).toBe(CONNECTION.publicKey)
	})

	it('管理员注册开关仍能切换，接口失败时恢复原值并报错', async () => {
		const harness = startHarness({ user: { ...USER, id: 'admin', username: 'owner', isAdmin: true } })
		await harness.openSettings()

		const box = findAll(harness.app, (node) => node.attrs['aria-label'] === '允许新用户注册')[0]
		expect(box?.checked).toBe(true)

		harness.respond((url, init) => {
			if (url.indexOf('/api/admin/settings') !== 0 || init.method !== 'PATCH') return undefined
			return jsonResponse({ allowRegistration: false, userCount: 1 })
		})
		box.checked = false
		await box.fire('change')
		await harness.flush()
		const patch = harness.calls.find((call) => call.url.indexOf('/api/admin/settings') === 0 && call.init.method === 'PATCH')
		expect(patch?.init.body).toBe('{"allowRegistration":false}')
		expect(byText(harness.app, '已关闭')).toBeDefined()

		// 下一次切换失败：UI 必须回到服务端已知状态，并显示错误。
		harness.respond((url, init) => {
			if (url.indexOf('/api/admin/settings') !== 0 || init.method !== 'PATCH') return undefined
			return jsonResponse({ error: '写入失败' }, 500)
		})
		const boxAfter = findAll(harness.app, (node) => node.attrs['aria-label'] === '允许新用户注册')[0]
		boxAfter.checked = true
		await boxAfter.fire('change')
		await harness.flush()
		// 服务端仍是「已关闭」，失败后勾选框也必须回到未勾选。
		expect(byText(harness.app, '已关闭')).toBeDefined()
		expect(findAll(harness.app, (node) => node.attrs['aria-label'] === '允许新用户注册')[0]?.checked).toBe(false)
		expect(byText(harness.app, '写入失败')).toBeDefined()
	})

	it('页脚源码链接指向 luopos/rustdesk-for-cloudflare-worker', async () => {
		const harness = startHarness()
		await harness.flush()
		const source = findAll(harness.app, (node) => node.tagName === 'A' && node.textContent === '项目源码')[0]
		expect(source?.attrs.href).toBe('https://github.com/luopos/rustdesk-for-cloudflare-worker')
	})
})
