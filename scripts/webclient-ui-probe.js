/*
 * 本地冒烟页面内探针（只在 scripts/webclient-ui-smoke.mjs 里被注入，不参与生产构建）。
 *
 * 作用有两个：
 * 1) 把模拟设备收到的鼠标/滚轮帧打到页面顶部，真实浏览器里点按钮就能直接看到发了什么；
 * 2) 带 `?selftest=1` 时跑一组合成触摸用例，验证触控板的关键不变量：
 *    轻点=左键、单指滑动与手指 1:1（含面板收放后比例重算）、双指滚动、直接触控的
 *    抬起位置、Ctrl+点击的修饰键、拖动按钮的锁定/松开。
 */
(() => {
	const device = () => globalThis.__uiSmokeDevice
	const frames = () => (device() && device().frames) || {}

	const out = document.createElement('pre')
	out.id = 'selftest-out'
	out.style.cssText = [
		'position:fixed', 'left:0', 'top:0', 'z-index:2147483647', 'margin:0',
		'padding:2px 6px', 'max-width:100vw', 'max-height:46vh', 'overflow:hidden',
		'font:10px/1.3 ui-monospace,monospace', 'color:#8cf', 'background:#000c',
		'white-space:pre-wrap', 'pointer-events:none',
	].join(';')
	document.body.appendChild(out)

	// DOM 快照读不到 pre 里的字，但能读到 input 的 value：把结果也镜像一份。
	const mirror = document.createElement('input')
	mirror.id = 'selftest-result'
	mirror.type = 'text'
	mirror.readOnly = true
	mirror.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px'
	document.body.appendChild(mirror)

	const report = []
	const draw = () => {
		const f = frames()
		out.textContent = [
			...report,
			'mouse=' + JSON.stringify((f.mouse || []).slice(-10)),
			'wheel=' + JSON.stringify((f.wheel || []).slice(-6)),
		].join('\n')
		mirror.value = out.textContent
		mirror.setAttribute('value', out.textContent)
		document.title = report.length ? report.join(' ;; ') : 'probe-waiting'
	}
	setInterval(draw, 150)
	draw()

	if (!/[?&]selftest=1/.test(location.search)) return

	const canvas = document.getElementById('screen')
	const controls = document.getElementById('touch-controls')
	const toggle = document.getElementById('touch-toggle')
	const closeButton = document.getElementById('touch-close')
	const panel = document.getElementById('panel-toggle')
	const pointer = document.getElementById('touch-pointer')

	const mouse = () => frames().mouse || []
	const wheel = () => frames().wheel || []
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
	const clear = () => {
		const f = frames()
		f.mouse = []
		f.wheel = []
		f.key = []
	}
	const box = () => canvas.getBoundingClientRect()
	const at = (fx, fy) => {
		const r = box()
		return [r.left + r.width * fx, r.top + r.height * fy]
	}
	/** 远端坐标 → 覆盖层应该出现的 CSS 像素位置，用来反推“手指走了多远”。 */
	const pointerLeft = () => Number.parseFloat(pointer.style.left)

	const check = (name, ok, detail) => {
		report.push((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' | ' + detail : ''))
		draw()
	}

	const touch = (id, x, y) => new Touch({
		identifier: id, target: canvas, clientX: x, clientY: y,
		pageX: x, pageY: y, screenX: x, screenY: y,
	})
	const fireOn = (surface, type, touches, changed) => surface.dispatchEvent(new TouchEvent(type, {
		bubbles: true, cancelable: true, isPrimary: true,
		touches, targetTouches: touches, changedTouches: changed,
	}))
	const fire = (type, touches, changed) => fireOn(canvas, type, touches, changed)

	const connected = async () => {
		let asked = false
		let confirmed = false
		const diag = []
		for (let i = 0; i < 150; i++) {
			// 模拟设备的状态栏文案是「模拟连接成功」，不带分辨率；用按钮的
			// disabled 状态判断更可靠（connect() 成功后才会解锁）。
			const ready = document.getElementById('disconnect')
			if (ready && !ready.disabled) return true
			const text = (document.getElementById('status') || {}).textContent || '(no status)'
			// 冒烟页面不会自动连：先点设备行，再在凭据行上点「连接」（留空密码）。
			if (!asked) {
				const row = document.querySelector('.peer-row')
				if (row) {
					row.click()
					asked = true
					diag.push(i + ':row-clicked')
				}
			} else if (!confirmed) {
				const go = document.getElementById('credential-connect')
				if (go && go.offsetParent !== null) {
					go.click()
					confirmed = true
					diag.push(i + ':credential-connect')
				}
			}
			if (i % 10 === 0) diag.push(i + ':' + text)
			await wait(100)
		}
		report.push('DIAG ' + diag.join(' | '))
		return false
	}
	const enterTouchpad = async () => {
		if (controls.hidden) toggle.click()
		await wait(150)
		return !controls.hidden
	}
	const leaveTouchpad = async () => {
		if (!controls.hidden) closeButton.click()
		await wait(150)
	}

	/** 单指滑 dxCss：远端加的是 dxCss × 比例，覆盖层加回比例后应正好 dxCss。 */
	const swipe = async (name, dxCss) => {
		const before = pointerLeft()
		const [x0, y0] = at(0.4, 0.5)
		const start = touch(9, x0, y0)
		fire('touchstart', [start], [start])
		await wait(40)
		for (let step = 1; step <= 4; step++) {
			const moved = touch(9, x0 + (dxCss / 4) * step, y0)
			fire('touchmove', [moved], [moved])
			await wait(25)
		}
		const end = touch(9, x0 + dxCss, y0)
		fire('touchend', [], [end])
		await wait(80)
		const after = pointerLeft()
		const moved = after - before
		check(name, Number.isFinite(moved) && Math.abs(moved - dxCss) <= 1.5,
			`覆盖层 ${before.toFixed(2)}->${after.toFixed(2)} (${moved.toFixed(2)}px) vs 手指 ${dxCss}px，画布宽 ${box().width.toFixed(1)}`)
	}

	const run = async () => {
		if (!await connected()) {
			check('连接模拟设备', false, '等待超时')
			return
		}
		// 真客户端收到第一帧视频时 video.ts 会把 canvas 的内在尺寸设成远端分辨率。
		// 冒烟桩没有视频帧，这里手工设一次，让面板收放能真正改变画布显示尺寸。
		canvas.width = 1920
		canvas.height = 1080
		await wait(150)
		if (!await enterTouchpad()) {
			check('进入触控板', false, '控件没显示')
			return
		}
		await wait(200)
		const body = document.getElementById('touch-move')
		const bodyBox = body.getBoundingClientRect()
		const controlBox = controls.getBoundingClientRect()
		const stageBox = document.getElementById('stage').getBoundingClientRect()
		check('实体鼠标结构与光标', !!controls.querySelector('.touch-wheel-grip')
			&& !!pointer.querySelector('svg path') && bodyBox.width > 0)
		check('鼠标控件在可见区域内', controlBox.left >= stageBox.left - 1
			&& controlBox.right <= stageBox.right + 1 && controlBox.top >= stageBox.top - 1
			&& controlBox.bottom <= stageBox.bottom + 1, JSON.stringify({ width: controlBox.width, height: controlBox.height }))
		clear()
		const baseX = pointerLeft()
		const pad0 = touch(70, bodyBox.left + 45, bodyBox.top + 50)
		const pad1 = touch(70, bodyBox.left + 65, bodyBox.top + 50)
		fireOn(body, 'touchstart', [pad0], [pad0])
		check('移动区按下蓝色反馈', body.classList.contains('moving'))
		fireOn(body, 'touchmove', [pad1], [pad1])
		fireOn(body, 'touchend', [], [pad1])
		check('鼠标下半部相对移动', Math.abs(pointerLeft() - baseX - 20) <= 1.5
			&& !body.classList.contains('moving') && !mouse().some((f) => f[0] === 1))

		// 1. 轻点 = 左键；按下/抬起必须同一个点。
		clear()
		const [tx, ty] = at(0.5, 0.5)
		const t0 = touch(1, tx, ty)
		fire('touchstart', [t0], [t0])
		await wait(60)
		fire('touchend', [], [t0])
		await wait(80)
		{
			const m = mouse()
			const down = m.filter((f) => f[0] === 1)
			const up = m.filter((f) => f[0] === 2)
			check('轻点=左键单击', down.length === 1 && up.length === 1
				&& down[0][3] === 1 && up[0][3] === 1
				&& Math.abs(down[0][1] - up[0][1]) <= 1 && Math.abs(down[0][2] - up[0][2]) <= 1,
				JSON.stringify(m) + ' state=' + controls.hidden + '/' + toggle.getAttribute('aria-pressed')
					+ ' rect=' + box().width.toFixed(0) + ' left=' + pointer.style.left)
		}

		// 2. 单指滑动与手指 1:1（当前布局）。
		await swipe('单指滑动 1:1', 40)

		// 3. 收起/展开面板之后仍是 1:1：比例没重算的话这里会明显超调。
		panel.click()
		await wait(250)
		await swipe('展开面板后滑动 1:1', 40)
		panel.click()
		await wait(250)
		await swipe('收起面板后滑动 1:1', -40)

		// 3b. 视图模式改成「原始大小」也会改显示尺寸（取消 max-* 限制）。
		const view = document.getElementById('view-mode')
		const beforeView = box().width
		view.value = 'actual'
		view.dispatchEvent(new Event('change', { bubbles: true }))
		await wait(250)
		const afterView = box().width
		await swipe('原始大小后滑动 1:1', 40)
		report.push('视图切换画布宽 ' + beforeView.toFixed(0) + '->' + afterView.toFixed(0))
		view.value = 'fit'
		view.dispatchEvent(new Event('change', { bubbles: true }))
		await wait(250)

		// 4. 双指滚动 = wheel，方向为负（向下）。
		clear()
		const [ax, ay] = at(0.4, 0.5)
		const [bx, by] = at(0.6, 0.5)
		const a0 = touch(21, ax, ay)
		const b0 = touch(22, bx, by)
		fire('touchstart', [a0, b0], [a0, b0])
		await wait(40)
		const a1 = touch(21, ax, ay + 40)
		const b1 = touch(22, bx, by + 40)
		fire('touchmove', [a1, b1], [a1, b1])
		await wait(60)
		fire('touchend', [], [a1, b1])
		await wait(60)
		{
			const w = wheel()
			check('双指下滚=wheel', w.length >= 1 && w.every((f) => f[2] > 0), JSON.stringify(w))
		}

		// 5. 拖动按钮：锁定时一次 DOWN，松开时一次 UP，且按钮文案复位。
		clear()
		const drag = document.getElementById('touch-drag')
		drag.click()
		await wait(60)
		const locked = mouse().slice()
		drag.click()
		await wait(60)
		{
			const m = mouse()
			const downs = m.filter((f) => f[0] === 1).length
			const ups = m.filter((f) => f[0] === 2).length
			check('拖动锁定/松开各一次', locked.filter((f) => f[0] === 1).length === 1
				&& downs === 1 && ups === 1, JSON.stringify(m))
			check('图形拖动状态复位', !!drag.querySelector('svg') && drag.getAttribute('aria-label') === '锁定左键拖动'
				&& drag.getAttribute('aria-pressed') === 'false' && !controls.classList.contains('dragging'),
				drag.getAttribute('aria-label') + ' / ' + drag.getAttribute('aria-pressed'))
		}

		// 6. 直接触控：抬起要落在抬手处，不能落在触控板残留坐标上。
		await leaveTouchpad()
		clear()
		const [sx, sy] = at(0.2, 0.3)
		const [ex, ey] = at(0.7, 0.8)
		const d0 = touch(31, sx, sy)
		fire('touchstart', [d0], [d0])
		await wait(50)
		const d1 = touch(31, ex, ey)
		fire('touchmove', [d1], [d1])
		await wait(40)
		fire('touchend', [], [d1])
		await wait(80)
		{
			const up = mouse().filter((f) => f[0] === 2)
			const wantX = 1920 * 0.7
			const wantY = 1080 * 0.8
			check('直接触控 UP 落在抬起处', up.length === 1
				&& Math.abs(up[0][1] - wantX) <= 2 && Math.abs(up[0][2] - wantY) <= 2,
				JSON.stringify(up) + ' 期望≈' + Math.round(wantX) + ',' + Math.round(wantY))
		}

		// 7. Ctrl+点击：修饰键必须透传到 mouse 帧。
		clear()
		const r = box()
		for (const type of ['mousedown', 'mouseup']) {
			canvas.dispatchEvent(new MouseEvent(type, {
				bubbles: true, cancelable: true, button: 0, ctrlKey: true,
				clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
			}))
		}
		await wait(80)
		{
			const m = mouse()
			check('Ctrl+点击带修饰键', m.length >= 2 && m.every((f) => (f[4] || 0) > 0), JSON.stringify(m))
		}

		// 8. 焦点从画布被按钮抢走后再点「松开」：画布 blur 不能先放掉再重新按下。
		clear()
		await enterTouchpad()
		const drag2 = document.getElementById('touch-drag')
		canvas.focus()
		drag2.focus() // 模拟手机点按钮：焦点离开画布
		drag2.click() // 锁定
		await wait(70)
		drag2.focus() // 面板自己的 click 处理会把焦点还给画布，这里再抢一次
		drag2.click() // 松开
		await wait(70)
		{
			const m = mouse()
			check('按钮抢焦点后拖动仍能松开', m.filter((f) => f[0] === 1).length === 1
				&& m.filter((f) => f[0] === 2).length === 1, JSON.stringify(m))
			check('松开后焦点回到画布', document.activeElement === canvas,
				document.activeElement ? document.activeElement.id : '(none)')
		}

		// 9. 手机软键盘：点「键盘」在手势里同步 focus 隐藏 input，软键盘才有锚点。
		await enterTouchpad()
		const remoteText = document.getElementById('remote-text')
		const keyboard = document.getElementById('touch-keyboard')
		const keys = () => frames().key || []
		check('键盘锚点可聚焦', !!remoteText && !remoteText.readOnly && !remoteText.hidden
			&& remoteText.getBoundingClientRect().width > 0)
		clear()
		keyboard.querySelector('svg path').dispatchEvent(new MouseEvent('click', { bubbles: true }))
		await wait(70)
		check('点键盘后焦点落在远端输入框', document.activeElement === remoteText,
			document.activeElement ? document.activeElement.id : '(none)')

		// 10. 软键盘输入的文本走 seq（Legacy），中文/emoji 都能送；发完即清空。
		clear()
		remoteText.value = '中'
		remoteText.dispatchEvent(new Event('input', { bubbles: true }))
		await wait(70)
		{
			const k = keys()
			check('文本经 seq 送到远端', k.length === 1 && k[0][0] === 'seq' && k[0][1] === '中'
				&& k[0][2] === 0 && k[0][3] === true && k[0][4] === true, JSON.stringify(k))
			check('发送后清空输入框', remoteText.value === '')
		}

		// 11. 中文输入法组字：过程中的 input 不能逐字母发，只在 compositionend 提交一次。
		clear()
		remoteText.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
		remoteText.value = 'n'
		remoteText.dispatchEvent(new Event('input', { bubbles: true }))
		remoteText.value = 'ni'
		remoteText.dispatchEvent(new Event('input', { bubbles: true }))
		remoteText.value = '你'
		remoteText.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你' }))
		await wait(70)
		{
			const k = keys()
			check('组字只提交一次最终文本', k.length === 1 && k[0][0] === 'seq' && k[0][1] === '你',
				JSON.stringify(k))
		}

		// 12. 点其他触控板按钮要把焦点还给画布，「键盘」按钮本身例外。
		keyboard.click()
		await wait(50)
		check('键盘按钮不抢回画布焦点', document.activeElement === remoteText,
			document.activeElement ? document.activeElement.id : '(none)')
		document.getElementById('touch-left').click()
		await wait(50)
		check('其他按钮后焦点回画布', document.activeElement === canvas,
			document.activeElement ? document.activeElement.id : '(none)')

		// 13. 直接触控按住左键时断开：必须在会话关闭前补 UP。
		await leaveTouchpad()
		clear()
		const [hx, hy] = at(0.3, 0.4)
		const held = touch(41, hx, hy)
		fire('touchstart', [held], [held])
		await wait(70)
		document.getElementById('disconnect').click()
		await wait(120)
		{
			const m = mouse()
			check('断开补发左键松开', m.some((f) => f[0] === 2), JSON.stringify(m))
			check('断开收起软键盘', remoteText.value === '' && document.activeElement !== remoteText,
				document.activeElement ? document.activeElement.id : '(none)')
		}

		const failed = report.filter((line) => line.startsWith('FAIL')).length
		report.push(failed === 0 ? 'ALL PASS' : failed + ' FAILED')
		document.title = failed === 0 ? 'SELFTEST-PASS' : 'SELFTEST-FAIL-' + failed
		draw()
	}

	void run()
})()
