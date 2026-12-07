/**
 * 控制台渲染冒烟：把 `src/ui.ts` 里的浏览器脚本真正跑一遍。
 *
 * 为什么需要这个：`tsc` 只校验模板字符串的语法，校验不了里面那坨 ES5。
 * 而 `appendChild` 收到数组、收到 null 这类错误**只有在库里有数据时才触发**——
 * 空账号登录一切正常，一旦存了服务器/设备就整页白屏。真踩过一次
 * （`h('div', null, [title, badges, actions])`，badges 本身是数组）。
 *
 * 做法：esbuild 把 ui.ts 打成 CJS → 调 renderConsole() 拿 HTML → 抽出内联
 * <script> → 在一个会「严格校验 Node 类型」的手写 DOM 桩里执行 → 断言渲染出了
 * 默认页（地址簿）和设备卡片。
 *
 * 桩里的 appendChild 故意跟浏览器一样对非 Node 抛错，这样同类 bug 一定被抓到。
 */
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

const SAMPLE = {
	now: 1796548862336,
	servers: [{
		id: 'srv-1',
		name: '主中继',
		host: 'rd.example.test:21116',
		relayHost: 'rd.example.test',
		apiHost: 'https://rd.example.test',
		publicKey: 'wqi85NDKNH2FfSJK4b9J42V7s1cVLQSK4gB2lQLNjEk=',
		note: '',
		favorite: true,
		createdAt: 1796000000000,
		updatedAt: 1796000000000,
	}],
	peers: [{
		id: 'peer-row-1',
		peerId: '467681469',
		alias: '测试机',
		groupName: '家里',
		tags: ['win11', 'office'],
		note: '书房那台',
		favorite: true,
		hasPassword: true,
		lastSeenAt: 1796548862336,
		createdAt: 1796000000000,
		updatedAt: 1796000000000,
		online: true,
	}],
}

function payloadFor(url) {
	if (url.indexOf('/api/settings') === 0) {
		return { allowRegistration: false }
	}
	if (url.indexOf('/api/auth/me') === 0) {
		return { user: { id: 'u1', username: 'smoke', displayName: '', isAdmin: true, createdAt: 1 } }
	}
	if (url.indexOf('/api/auth/login') === 0) {
		return { user: { id: 'u1', username: 'smoke', displayName: '', isAdmin: true, createdAt: 1 } }
	}
	if (url.indexOf('/api/servers') === 0) {
		return { servers: SAMPLE.servers }
	}
	if (url.indexOf('/api/peers') === 0) {
		return { now: SAMPLE.now, peers: SAMPLE.peers }
	}
	if (url.indexOf('/api/online') === 0) {
		return { now: SAMPLE.now, known: SAMPLE.peers.map((peer) => peer.peerId), peers: [] }
	}
	if (url.indexOf('/api/admin/settings') === 0) {
		return { allowRegistration: false, userCount: 1 }
	}
	return {}
}

// --- DOM 桩 -----------------------------------------------------------------

class StubNode {
	constructor(tag) {
		this.nodeType = tag === '#text' ? 3 : 1
		this.tagName = String(tag || '').toUpperCase()
		this.childNodes = []
		this.attrs = {}
		this.listeners = {}
		this.parentNode = null
		this.hidden = false
		this.checked = false
		this.value = ''
		this._text = ''
	}

	get firstChild() {
		return this.childNodes[0] || null
	}

	get children() {
		return this.childNodes.filter((child) => child.nodeType === 1)
	}

	/** 和浏览器一样：非 Node 直接抛，这是整个桩存在的意义。 */
	appendChild(child) {
		if (!child || typeof child.nodeType !== 'number') {
			throw new TypeError("Failed to execute 'appendChild' on 'Node': parameter 1 is not of type 'Node'.")
		}
		this.childNodes.push(child)
		child.parentNode = this
		return child
	}

	removeChild(child) {
		const index = this.childNodes.indexOf(child)
		if (index >= 0) {
			this.childNodes.splice(index, 1)
			child.parentNode = null
		}
		return child
	}

	insertBefore(child, ref) {
		const index = ref ? this.childNodes.indexOf(ref) : this.childNodes.length
		this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, child)
		child.parentNode = this
		return child
	}

	setAttribute(key, value) {
		this.attrs[key] = String(value)
	}

	getAttribute(key) {
		return Object.prototype.hasOwnProperty.call(this.attrs, key) ? this.attrs[key] : null
	}

	removeAttribute(key) {
		delete this.attrs[key]
	}

	addEventListener(type, handler) {
		;(this.listeners[type] = this.listeners[type] || []).push(handler)
	}

	removeEventListener(type, handler) {
		const list = this.listeners[type]
		if (list) {
			this.listeners[type] = list.filter((item) => item !== handler)
		}
	}

	/** 测试用：模拟一次点击。 */
	fire(type) {
		return Promise.all((this.listeners[type] || []).map((handler) => handler({ preventDefault() {} })))
	}

	focus() {}

	get textContent() {
		if (this.nodeType === 3) {
			return this._text
		}
		return this.childNodes.map((child) => child.textContent).join('')
	}

	/** 和浏览器一致：赋值会清空子节点、换成一个文本节点（后续还能再 append）。 */
	set textContent(value) {
		this.childNodes.length = 0
		const text = String(value)
		if (text.length > 0) {
			const node = new StubNode('#text')
			node._text = text
			node.parentNode = this
			this.childNodes.push(node)
		}
	}

	get className() {
		return this.attrs.class || ''
	}

	set className(value) {
		this.attrs.class = String(value)
	}
}

function findByText(node, text) {
	if (node.nodeType === 3) {
		return node._text.indexOf(text) >= 0 ? node.parentNode : null
	}
	if (node.textContent.indexOf(text) >= 0 && node.children.length === 0) {
		return node
	}
	for (const child of node.childNodes) {
		const hit = findByText(child, text)
		if (hit) {
			return hit
		}
	}
	return null
}

function findAll(node, predicate, out = []) {
	if (predicate(node)) {
		out.push(node)
	}
	for (const child of node.childNodes) {
		findAll(child, predicate, out)
	}
	return out
}

// --- 跑 ---------------------------------------------------------------------

const workDir = await mkdtemp(join(tmpdir(), 'rdc-console-'))
const outFile = join(workDir, 'ui.cjs')

try {
	await build({
		entryPoints: [join(ROOT, 'src/ui.ts')],
		bundle: true,
		platform: 'node',
		format: 'cjs',
		target: ['node20'],
		outfile: outFile,
		logLevel: 'error',
	})

	const require = createRequire(import.meta.url)
	const { renderConsole } = require(outFile)
	const html = renderConsole({ host: 'rd.example.test', origin: 'https://rd.example.test' })

	const match = /<script>([\s\S]*?)<\/script>/.exec(html)
	if (!match) {
		throw new Error('renderConsole 的输出里没有内联脚本')
	}
	const script = match[1]

	const app = new StubNode('div')
	app.attrs.id = 'app'
	const body = new StubNode('body')
	body.appendChild(app)

	const document = {
		createElement: (tag) => new StubNode(tag),
		createTextNode: (text) => {
			const node = new StubNode('#text')
			node._text = String(text)
			return node
		},
		getElementById: (id) => (id === 'app' ? app : null),
		body,
		execCommand: () => true,
	}

	const failures = []
	const sandbox = {
		document,
		window: { location: { href: '', origin: 'https://rd.example.test' } },
		location: { href: 'https://rd.example.test/', origin: 'https://rd.example.test' },
		navigator: { clipboard: { writeText: async () => {} }, userAgent: 'node' },
		localStorage: { getItem: () => null, setItem: () => {} },
		setTimeout,
		clearTimeout,
		setInterval: () => 0,
		clearInterval: () => {},
		console: {
			log: () => {},
			warn: () => {},
			error: (...args) => failures.push(args.join(' ')),
		},
		fetch: async (url) => {
			const body = payloadFor(String(url))
			return {
				ok: true,
				status: 200,
				headers: { get: () => 'application/json' },
				json: async () => body,
				text: async () => JSON.stringify(body),
			}
		},
	}

	process.on('unhandledRejection', (reason) => {
		failures.push(reason instanceof Error ? reason.message : String(reason))
	})

	let thrown = null
	try {
		vm.runInNewContext(script, sandbox, { filename: 'ui.inline.js' })
		// bootstrap() 是 fetch 链，等它跑完。
		await new Promise((resolve) => setTimeout(resolve, 200))
	} catch (error) {
		thrown = error
	}

	const report = []
	if (thrown) {
		report.push(`脚本抛异常：${thrown.message}`)
	}
	for (const failure of failures) {
		report.push(`未处理的错误：${failure}`)
	}
	if (app.children.length === 0) {
		report.push('#app 里什么都没有（白屏）')
	}
	// 默认页必须是地址簿（「服务器」页签已经删掉了）。
	if (!findByText(app, '测试机')) {
		report.push('默认页不是地址簿（没渲染出设备卡片）')
	}

	// 切到地址簿再渲染一次：peerCard 里也有嵌套数组的 badges。
	const peerTab = findAll(app, (node) => node.nodeType === 1 && node.textContent.indexOf('地址簿') === 0)
		.find((node) => node.listeners.click)
	if (!peerTab) {
		report.push('找不到「地址簿」页签')
	} else {
		await peerTab.fire('click')
		await new Promise((resolve) => setTimeout(resolve, 100))
		if (!findByText(app, '测试机')) {
			report.push('地址簿卡片没渲染出来')
		}
		if (!findByText(app, '已存密码')) {
			report.push('设备密码标记没渲染出来')
		}
	}

	if (report.length > 0) {
		for (const line of report) {
			console.error(`✗ ${line}`)
		}
		process.exitCode = 1
	} else {
		console.log('✓ 控制台渲染冒烟通过（默认页=地址簿 + 设备卡片 + 已存密码标记）')
	}
} finally {
	await rm(workDir, { recursive: true, force: true })
}
