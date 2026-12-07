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
		// 手机触控板：开关、光标、左右键/拖动/滚动都在骨架里，且默认收起。
		expect(html).toContain('id="touch-toggle"')
		// 默认收起：光标层和控制条都带 hidden（属性顺序不固定，用正则兜）。
		expect(html).toMatch(/<span id="touch-pointer"[^>]*\bhidden\b/)
		expect(html).toMatch(/<div id="touch-controls"[^>]*\bhidden\b/)
		for (const id of ['touch-left', 'touch-right', 'touch-drag', 'touch-scroll-up', 'touch-scroll-down', 'touch-keyboard', 'touch-close']) {
			expect(html).toContain(`id="${id}"`)
		}
		expect(html).toContain('id="touch-drag"')
		expect(html).toContain('aria-pressed="false"')
		// 原生风格实体鼠标：左右键、滚轮纹理、可滑动圆弧移动区，工具键为图形。
		expect(html).toContain('class="touch-mouse"')
		expect(html).toContain('class="touch-wheel-grip"')
		expect(html).toContain('id="touch-move"')
		expect(html).toMatch(/<button id="touch-drag"[^>]*aria-label="锁定左键拖动"[^>]*><svg/)
		expect(html).toMatch(/<span id="touch-pointer"[^>]*><svg/)
		expect(html).not.toContain('#touch-pointer::before')
		expect(html).toContain('#touch-controls.dragging #touch-left')
		// 手机软键盘锚点：必须真实可聚焦（不能 hidden/display:none/readonly），
		// 否则 iOS Safari 不会弹键盘；字号 16px 防止聚焦时页面缩放。
		expect(html).toMatch(/<input id="remote-text"[^>]*type="text"/)
		expect(html).not.toMatch(/<input id="remote-text"[^>]*\breadonly\b/)
		expect(html).not.toMatch(/<input id="remote-text"[^>]*\bhidden\b/)
		expect(html).toContain('#remote-text { position: absolute;')
		expect(html).toContain('opacity: 0; border: 0;')
		expect(html).toContain('font-size: 16px;')
		// 锚点必须在 stage 内、sidebar 外，否则紧凑模式把它连同设备栏一起隐藏。
		const stageStart = html.indexOf('id="stage"')
		const sidebarEnd = html.indexOf('</aside>')
		expect(stageStart).toBeGreaterThan(sidebarEnd)
		expect(html.indexOf('id="remote-text"')).toBeGreaterThan(stageStart)
		// 触控板要吃掉浏览器自己的滚动和手势，否则拖动手指会滚页面。
		expect(html).toContain('touch-action: none')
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
		// 触控板逻辑确实进了 bundle，不只是页面上的死按钮。
		expect(js).toContain('touch-toggle')
		expect(js).toContain('touchstart')
		expect(js).toMatch(/触控板|\\u89E6\\u63A7\\u677F/i)
		// 手机软键盘：bundle 里必须有隐藏 input 的 focus 和 seq 文本发送路径。
		expect(js).toContain('remote-text')
		expect(js).toContain('compositionend')
		expect(js).toContain('oneofKind:"seq"')
		// 输入框的 aria-label 属于页面骨架，不应要求它出现在 JS bundle 中。
		expect(js).toContain('touch-keyboard')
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
