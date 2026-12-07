/**
 * 网页客户端的外壳路由。
 *
 * 真正的逻辑在浏览器里跑（`src/webclient/*` → `/client/app.js`），这里只
 * 保证两件事：页面能打开，bundle 以正确的 MIME 吐出去。
 */
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import app from '../src/index'

const BASE = 'https://console.example.test'

async function call(path: string): Promise<Response> {
	return app.request(BASE + path, { headers: { 'cf-connecting-ip': '203.0.113.200' } }, env)
}

describe('网页客户端', () => {
	it('GET /client 返回「账号设备列表 + 画面」的骨架', async () => {
		const response = await call('/client')
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toContain('text/html')

		const html = await response.text()
		expect(html).toContain('网页客户端')
		// 左侧设备列表、密码行、手动输入、画面，四块都得有。
		expect(html).toContain('id="peer-list"')
		expect(html).toContain('id="credential-password"')
		expect(html).toContain('id="manual-id"')
		expect(html).toContain('id="screen"')
		for (const id of ['remote-controls', 'shortcut', 'send-shortcut', 'display-select', 'resolution-select', 'apply-resolution', 'restore-resolution', 'quality', 'fps', 'view-mode', 'transport']) {
			expect(html).toContain(`id="${id}"`)
		}
		expect(html).toContain('id="remote-controls" disabled')
		expect(html).toContain('id="shortcut-note"')
		expect(html).toContain('本地显示只调整网页缩放')
		// 连接后切紧凑模式：设备栏和控制条隐藏，但页脚保留展开入口。
		expect(html).toContain('#app.compact #sidebar')
		expect(html).toContain('#app.compact #remote-controls')
		expect(html).toContain('id="panel-toggle"')
		expect(html).toContain('id="panel-toggle" class="btn ghost sm" type="button" aria-controls="sidebar remote-controls" aria-expanded="true"')
		expect(html).toContain('>收起面板</button>')
		// 没登录时由 JS 亮出这张闸门卡片，不是服务端重定向。
		expect(html).toContain('id="login-gate"')
		// bundle 必须走同源绝对地址，页面挂在任何路径下都能加载。
		expect(html).toContain(`${BASE}/client/app.js`)
	})

	it('GET /client/app.js 以 text/javascript 吐出 bundle', async () => {
		const response = await call('/client/app.js')
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toContain('text/javascript')

		const js = await response.text()
		// 打出来的是 ESM，至少要能看见这几处关键调用。
		expect(js.length).toBeGreaterThan(100_000)
		expect(js).toContain('punchHoleRequest')
		expect(js).toContain('loginRequest')
		// 紧凑模式的切换逻辑确实打进了 bundle，不只是页面上的死按钮。
		expect(js).toContain('panel-toggle')
		// esbuild 会把中文转成大写 \uXXXX，两种形态都认。
		expect(js).toMatch(/展开面板|\\u5C55\\u5F00\\u9762\\u677F/i)
		expect(js).toContain('compact')
	})

	it('bundle 的 URL 带内容指纹，换版本就是换 URL', async () => {
		const html = await (await call('/client')).text()
		expect(html).toMatch(/\/client\/app\.js\?v=[0-9a-f]{12}/)
	})

	it('GET /client/selftest 提供解码自检页', async () => {
		const response = await call('/client/selftest')
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toContain('text/html')

		const html = await response.text()
		expect(html).toContain('解码渲染自检')
		expect(html).toContain('id="screen"')
		expect(html).toMatch(/\/client\/selftest\.js\?v=[0-9a-f]{12}/)
	})

	it('GET /client/selftest.js 吐出独立的 bundle', async () => {
		const response = await call('/client/selftest.js')
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toContain('text/javascript')

		const js = await response.text()
		// 自检页只带视频那一小块，比主 bundle 小得多。
		expect(js.length).toBeGreaterThan(10_000)
		expect(js.length).toBeLessThan(500_000)
	})
})
