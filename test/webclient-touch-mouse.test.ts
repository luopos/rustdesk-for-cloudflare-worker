import { describe, expect, it } from 'vitest'
import { TouchMouse, type TouchMouseButton } from '../src/webclient/touch-mouse'

type OutputEvent =
	| ['move', number, number]
	| ['button', boolean, TouchMouseButton, number, number]
	| ['wheel', number, number, number]

function createMouse(width = 200, height = 100): { mouse: TouchMouse; events: OutputEvent[] } {
	const events: OutputEvent[] = []
	const mouse = new TouchMouse({
		move: (x, y) => events.push(['move', x, y]),
		button: (down, button, x, y) => events.push(['button', down, button, x, y]),
		wheel: (x, y, delta) => events.push(['wheel', x, y, delta]),
	})
	mouse.setBounds(width, height)
	return { mouse, events }
}

function clickEvents(button: TouchMouseButton, x: number, y: number): OutputEvent[] {
	return [['move', x, y], ['button', true, button, x, y], ['button', false, button, x, y]]
}

// 只测手势状态机及输出，不依赖 DOM，不连接设备或派发真实键鼠输入。
describe('TouchMouse 相对指针及边界', () => {
	it('首次有效边界居中，position 是快照，setBounds 本身不移动远端指针', () => {
		const { mouse, events } = createMouse(0, 0)
		expect(mouse.position).toEqual({ x: 0, y: 0 })
		mouse.start(1, 10, 20, 0)
		mouse.move(1, 30, 40)
		mouse.end(1, 10)
		mouse.click('left')
		mouse.toggleDrag()
		expect(mouse.dragging).toBe(false)
		expect(events).toEqual([])
		mouse.setBounds(200, 100)
		expect(mouse.position).toEqual({ x: 100, y: 50 })
		const snapshot = mouse.position
		snapshot.x = 900
		expect(mouse.position).toEqual({ x: 100, y: 50 })
		expect(events).toEqual([])
	})

	it('一指移动累积原样差值，落指的绝对位置不造成光标跳变', () => {
		const { mouse, events } = createMouse()
		mouse.start(17, 900, 700, 0)
		expect(events).toEqual([])
		mouse.move(17, 910.25, 695.5)
		mouse.move(17, 914.5, 699.75)
		expect(mouse.position).toEqual({ x: 114.5, y: 49.75 })
		expect(events).toEqual([['move', 110.25, 45.5], ['move', 114.5, 49.75]])
		mouse.end(17, 400)
		mouse.start(2, -200, -100, 500)
		mouse.move(2, -195, -90)
		expect(mouse.position).toEqual({ x: 119.5, y: 59.75 })
	})

	it('边界为首末像素，越界后反向移动立即生效且没有累计死区', () => {
		const { mouse, events } = createMouse(10, 6)
		mouse.start(1, 0, 0, 0)
		mouse.move(1, 100, 100)
		expect(mouse.position).toEqual({ x: 9, y: 5 })
		mouse.move(1, 99, 99)
		expect(mouse.position).toEqual({ x: 8, y: 4 })
		mouse.move(1, -100, -100)
		expect(mouse.position).toEqual({ x: 0, y: 0 })
		mouse.move(1, -99, -99)
		expect(mouse.position).toEqual({ x: 1, y: 1 })
		expect(events).toEqual([['move', 9, 5], ['move', 8, 4], ['move', 0, 0], ['move', 1, 1]])
	})

	it('1×1 屏幕不允许输出末像素以外的位置', () => {
		const { mouse, events } = createMouse(1, 1)
		mouse.start(1, 0, 0, 0)
		mouse.move(1, 100, -100)
		mouse.end(1, 400)
		mouse.click('right')
		expect(mouse.position).toEqual({ x: 0, y: 0 })
		expect(events).toEqual(clickEvents('right', 0, 0))
	})

	it('忽略未知触点、重复 start 和无位移 move', () => {
		const { mouse, events } = createMouse()
		mouse.move(99, 50, 60)
		mouse.end(99, 100)
		mouse.start(1, 10, 20, 0)
		mouse.start(1, 999, 999, 100)
		mouse.move(1, 10, 20)
		mouse.move(1, 12, 23)
		mouse.end(1, 400)
		expect(events).toEqual([['move', 102, 53]])
	})

	it('后续尺寸变化只保留并 clamp 指针，清理手势且先在旧坐标释放拖动', () => {
		const { mouse, events } = createMouse()
		mouse.toggleDrag()
		mouse.start(1, 0, 0, 0)
		mouse.move(1, 20, 20)
		events.length = 0
		mouse.setBounds(80, 40)
		expect(events).toEqual([['move', 120, 70], ['button', false, 'left', 120, 70]])
		expect(mouse.position).toEqual({ x: 79, y: 39 })
		expect(mouse.dragging).toBe(false)
		mouse.move(1, 30, 30)
		mouse.end(1, 100)
		mouse.setBounds(300, 200)
		expect(mouse.position).toEqual({ x: 79, y: 39 })
		expect(events).toHaveLength(2)
	})

	it('相同尺寸不会打断活动手势或释放锁定拖动', () => {
		const { mouse, events } = createMouse()
		mouse.toggleDrag()
		mouse.start(1, 0, 0, 0)
		events.length = 0
		mouse.setBounds(200, 100)
		mouse.move(1, 5, 6)
		expect(mouse.dragging).toBe(true)
		expect(events).toEqual([['move', 105, 56]])
	})

	it.each([NaN, Infinity, -Infinity, 0, -2])('非法尺寸 %s 安全禁用输出，后续有效边界才居中', (size) => {
		const { mouse, events } = createMouse(size, 100)
		mouse.click('left')
		mouse.toggleDrag()
		expect(events).toEqual([])
		mouse.setBounds(101, 51)
		expect(mouse.position).toEqual({ x: 50.5, y: 25.5 })
	})

	it('非法输入坐标不污染触点和指针，正常 move 可以继续', () => {
		const { mouse, events } = createMouse()
		mouse.start(1, NaN, 0, 0)
		mouse.start(2, 0, Infinity, 0)
		mouse.start(Infinity, 0, 0, 0)
		mouse.start(3, 0, 0, NaN)
		mouse.start(1, 0, 0, 0)
		mouse.move(1, Infinity, 0)
		mouse.move(1, 0, NaN)
		mouse.move(1, 1, 2)
		mouse.end(1, 400)
		expect(events).toEqual([['move', 101, 52]])
	})
})

describe('TouchMouse 轻点与按钮', () => {
	it('单指轻点生成 move→left down→left up，时间和距离边界包含等号', () => {
		const { mouse, events } = createMouse()
		mouse.start(1, 20, 30, 100)
		mouse.move(1, 28, 30)
		mouse.end(1, 400)
		expect(events).toEqual([['move', 108, 50], ...clickEvents('left', 108, 50)])
	})

	it.each([301, 1000, -1, NaN, Infinity])('持续时间 %s 不视为轻点', (elapsed) => {
		const { mouse, events } = createMouse()
		mouse.start(1, 0, 0, 0)
		mouse.end(1, elapsed)
		expect(events).toEqual([])
	})

	it('按最大欧氏偏移识别轻点，不因返回落点或横纵各小于门槛而误点', () => {
		const { mouse, events } = createMouse()
		mouse.start(1, 0, 0, 0)
		mouse.move(1, 6, 6)
		mouse.move(1, 0, 0)
		mouse.end(1, 100)
		expect(events).toEqual([['move', 106, 56], ['move', 100, 50]])
	})

	it('指针已在边缘时按手指偏移判断，不把越界滑动错当成轻点', () => {
		const { mouse, events } = createMouse(1, 1)
		mouse.start(1, 0, 0, 0)
		mouse.move(1, 9, 0)
		mouse.end(1, 100)
		expect(events).toEqual([])
	})

	it.each(['left', 'right'] as const)('显式 %s 单击保证当前位置先发送', (button) => {
		const { mouse, events } = createMouse()
		mouse.click(button)
		expect(events).toEqual(clickEvents(button, 100, 50))
		expect(mouse.dragging).toBe(false)
	})

	it('显式按钮操作抑制活动触点抬起时的额外轻点', () => {
		const { mouse, events } = createMouse()
		mouse.start(1, 0, 0, 0)
		mouse.click('right')
		mouse.end(1, 100)
		expect(events).toEqual(clickEvents('right', 100, 50))
	})
})

describe('TouchMouse 锁定拖动与清理', () => {
	it('toggleDrag 先 move 再按抬，正常抬指不释放拖动且不会附加 tap', () => {
		const { mouse, events } = createMouse()
		mouse.toggleDrag()
		expect(mouse.dragging).toBe(true)
		mouse.start(1, 0, 0, 0)
		mouse.move(1, 2, 3)
		mouse.end(1, 100)
		expect(mouse.dragging).toBe(true)
		mouse.toggleDrag()
		expect(mouse.dragging).toBe(false)
		expect(events).toEqual([
			['move', 100, 50], ['button', true, 'left', 100, 50], ['move', 102, 53],
			['move', 102, 53], ['button', false, 'left', 102, 53],
		])
	})

	it('活动触点期间切换两次拖动也不产生抬指轻点', () => {
		const { mouse, events } = createMouse()
		mouse.start(1, 0, 0, 0)
		mouse.toggleDrag()
		mouse.toggleDrag()
		mouse.end(1, 100)
		expect(events).toEqual([
			['move', 100, 50], ['button', true, 'left', 100, 50],
			['move', 100, 50], ['button', false, 'left', 100, 50],
		])
	})

	it('显式 click 结束已有拖动后点击，不保留虚假的 dragging 状态', () => {
		const { mouse, events } = createMouse()
		mouse.toggleDrag()
		events.length = 0
		mouse.click('right')
		expect(mouse.dragging).toBe(false)
		expect(events).toEqual([
			['move', 100, 50], ['button', false, 'left', 100, 50], ...clickEvents('right', 100, 50),
		])
	})

	it('cancel 不点击且释放拖动，余下手指不能再移动或滚动', () => {
		const { mouse, events } = createMouse()
		mouse.toggleDrag()
		mouse.start(1, 0, 0, 0)
		mouse.start(2, 20, 0, 10)
		events.length = 0
		mouse.end(1, 20, true)
		expect(mouse.dragging).toBe(false)
		mouse.move(2, 90, 90)
		mouse.end(2, 30)
		expect(events).toEqual([['move', 100, 50], ['button', false, 'left', 100, 50]])
		mouse.start(3, 0, 0, 40)
		mouse.end(3, 50)
		expect(events.slice(2)).toEqual(clickEvents('left', 100, 50))
	})

	it('单指 cancel 抑制 tap，下一次全新手势立即可用', () => {
		const { mouse, events } = createMouse()
		mouse.start(1, 0, 0, 0)
		mouse.end(1, 100, true)
		expect(events).toEqual([])
		mouse.start(2, 10, 20, 200)
		mouse.end(2, 250)
		expect(events).toEqual(clickEvents('left', 100, 50))
	})

	it('reset 幂等释放拖动并丢弃所有触点，保留位置后可开始新手势', () => {
		const { mouse, events } = createMouse()
		mouse.toggleDrag()
		mouse.start(1, 0, 0, 0)
		mouse.move(1, 20, 10)
		events.length = 0
		mouse.reset()
		mouse.reset()
		mouse.move(1, 50, 50)
		mouse.end(1, 100)
		expect(mouse.dragging).toBe(false)
		expect(mouse.position).toEqual({ x: 120, y: 60 })
		expect(events).toEqual([['move', 120, 60], ['button', false, 'left', 120, 60]])
		mouse.start(2, 999, 999, 200)
		mouse.move(2, 1000, 1001)
		expect(mouse.position).toEqual({ x: 121, y: 62 })
	})
})

describe('TouchMouse 双指滚动与多指保护', () => {
	it('按双指 centroid 每 16px 发一档 ±100，不移动远端指针也不轻点', () => {
		const { mouse, events } = createMouse()
		mouse.start(1, 0, 0, 0)
		mouse.start(2, 1000, 1000, 10)
		mouse.move(1, 0, 16)
		expect(events).toEqual([])
		mouse.move(2, 1000, 1016)
		expect(events).toEqual([['wheel', 100, 50, 100]])
		mouse.move(1, 0, -16)
		mouse.move(2, 1000, 984)
		expect(events).toEqual([['wheel', 100, 50, 100], ['wheel', 100, 50, -100], ['wheel', 100, 50, -100]])
		expect(mouse.position).toEqual({ x: 100, y: 50 })
		mouse.end(1, 30)
		mouse.end(2, 40)
		expect(events).toHaveLength(3)
	})

	it('保留子门槛滚动余量，大位移分别输出每一档而不是合成大 delta', () => {
		const { mouse, events } = createMouse()
		mouse.start(1, 0, 0, 0)
		mouse.start(2, 20, 0, 0)
		mouse.move(1, 0, 100)
		expect(events).toEqual([
			['wheel', 100, 50, 100], ['wheel', 100, 50, 100], ['wheel', 100, 50, 100],
		])
		mouse.move(1, 0, 127)
		expect(events).toHaveLength(3)
		mouse.move(1, 0, 128)
		expect(events[events.length - 1]).toEqual(['wheel', 100, 50, 100])
		expect(events).toHaveLength(4)
	})

	it('双指水平移动不滚动，反向小位移先抵消残留量', () => {
		const { mouse, events } = createMouse()
		mouse.start(1, 0, 0, 0)
		mouse.start(2, 20, 0, 0)
		mouse.move(1, 500, 20)
		mouse.move(2, -500, -20)
		expect(events).toEqual([])
		mouse.move(1, 1000, 20)
		mouse.move(2, -1000, -20)
		expect(events).toEqual([])
	})

	it.each([1, 2])('双指中 %i 先抬起，剩余触点及加入的替代触点全部被阻断直到全松', (first) => {
		const { mouse, events } = createMouse()
		const remaining = first === 1 ? 2 : 1
		mouse.start(1, 0, 0, 0)
		mouse.start(2, 10, 10, 0)
		mouse.end(first, 10)
		mouse.move(remaining, 30, 30)
		mouse.start(3, 100, 100, 20)
		mouse.move(3, 200, 200)
		mouse.end(remaining, 30)
		mouse.move(3, 300, 300)
		mouse.end(3, 40)
		expect(events).toEqual([])
		mouse.start(4, 900, 900, 50)
		mouse.move(4, 905, 907)
		mouse.end(4, 500)
		expect(events).toEqual([['move', 105, 57]])
	})

	it('两指不动快速抬起也不发 click', () => {
		const { mouse, events } = createMouse()
		mouse.start(1, 0, 0, 0)
		mouse.start(2, 10, 0, 0)
		mouse.end(2, 20)
		mouse.end(1, 30)
		expect(events).toEqual([])
	})

	it('第三指立即取消手势并释放拖动，跟踪全部触点直到最后一指抬起', () => {
		const { mouse, events } = createMouse()
		mouse.toggleDrag()
		mouse.start(1, 0, 0, 0)
		mouse.start(2, 20, 0, 0)
		events.length = 0
		mouse.start(3, 40, 0, 0)
		expect(mouse.dragging).toBe(false)
		expect(events).toEqual([['move', 100, 50], ['button', false, 'left', 100, 50]])
		events.length = 0
		mouse.move(1, 100, 100)
		mouse.move(2, 100, 100)
		mouse.move(3, 100, 100)
		mouse.end(1, 10)
		mouse.end(2, 20)
		mouse.start(4, 60, 0, 30)
		mouse.move(4, 200, 200)
		mouse.end(4, 40)
		mouse.move(3, 200, 200)
		mouse.end(3, 50)
		expect(events).toEqual([])
		mouse.start(5, 0, 0, 60)
		mouse.end(5, 70)
		expect(events).toEqual(clickEvents('left', 100, 50))
	})

	it('reset 清除滚动余量和已阻断的三指手势', () => {
		const { mouse, events } = createMouse()
		mouse.start(1, 0, 0, 0)
		mouse.start(2, 20, 0, 0)
		mouse.move(1, 0, 30)
		mouse.start(3, 40, 0, 0)
		mouse.reset()
		mouse.start(4, 0, 0, 10)
		mouse.start(5, 20, 0, 10)
		mouse.move(4, 0, 2)
		expect(events).toEqual([])
		mouse.move(4, 0, 32)
		expect(events).toEqual([['wheel', 100, 50, 100]])
	})
})

describe('TouchMouse 输入缩放及绝对位置接续', () => {
	it('setScale 只缩放一指相对移动，横纵比例可以独立设置', () => {
		const { mouse, events } = createMouse()
		mouse.setScale(2, 3)
		mouse.start(1, 900, 700, 0)
		mouse.move(1, 905, 704)
		mouse.end(1, 400)
		expect(mouse.position).toEqual({ x: 110, y: 62 })
		expect(events).toEqual([['move', 110, 62]])
	})

	it('单参数设置等比缩放，手势中更新比例没有落点跳变', () => {
		const { mouse, events } = createMouse()
		mouse.setScale(2)
		mouse.start(1, 10, 10, 0)
		mouse.move(1, 15, 15)
		mouse.setScale(3)
		mouse.move(1, 16, 16)
		mouse.end(1, 400)
		expect(events).toEqual([['move', 110, 60], ['move', 113, 63]])
	})

	it('tap 的 8px 门槛仍用 CSS 输入偏移，不因远端缩放而失效', () => {
		const { mouse, events } = createMouse()
		mouse.setScale(3)
		mouse.start(1, 0, 0, 0)
		mouse.move(1, 8, 0)
		mouse.end(1, 100)
		expect(events).toEqual([['move', 124, 50], ...clickEvents('left', 124, 50)])
	})

	it('双指 16px centroid 滚动门槛不使用指针缩放系数', () => {
		const { mouse, events } = createMouse()
		mouse.setScale(10, 20)
		mouse.start(1, 0, 0, 0)
		mouse.start(2, 20, 0, 0)
		mouse.move(1, 0, 16)
		expect(events).toEqual([])
		mouse.move(2, 20, 16)
		expect(events).toEqual([['wheel', 100, 50, 100]])
	})

	it.each([NaN, Infinity, -Infinity, 0, -1])('非法缩放 %s 的轴回退 1，另一轴可继续使用有效比例', (scale) => {
		const { mouse } = createMouse()
		mouse.setScale(scale, 2)
		mouse.start(1, 0, 0, 0)
		mouse.move(1, 2, 3)
		expect(mouse.position).toEqual({ x: 102, y: 56 })
		mouse.setScale(2, scale)
		mouse.move(1, 3, 4)
		expect(mouse.position).toEqual({ x: 104, y: 57 })
	})

	it('place 以远端坐标 clamp 只同步本地位置，不发包或应用手指缩放系数', () => {
		const { mouse, events } = createMouse()
		mouse.setScale(3)
		mouse.place(40, 30)
		expect(mouse.position).toEqual({ x: 40, y: 30 })
		mouse.place(999, -1)
		expect(mouse.position).toEqual({ x: 199, y: 0 })
		expect(events).toEqual([])
	})

	it('place 不释放拖动、不清理触点，后续相对移动接续同步后的点', () => {
		const { mouse, events } = createMouse()
		mouse.toggleDrag()
		mouse.start(1, 0, 0, 0)
		events.length = 0
		mouse.place(40, 30)
		expect(events).toEqual([])
		mouse.move(1, 10, 10)
		mouse.end(1, 100)
		expect(mouse.dragging).toBe(true)
		expect(events).toEqual([['move', 50, 40]])
	})

	it('没有有效 bounds 时 place 忽略坐标，首次有效尺寸仍正常居中', () => {
		const { mouse, events } = createMouse(0, 0)
		mouse.place(40, 30)
		expect(mouse.position).toEqual({ x: 0, y: 0 })
		mouse.setBounds(200, 100)
		expect(mouse.position).toEqual({ x: 100, y: 50 })
		expect(events).toEqual([])
	})

	it('非法 place 坐标不改变现有位置、拖动或活动手势', () => {
		const { mouse, events } = createMouse()
		mouse.toggleDrag()
		mouse.start(1, 0, 0, 0)
		events.length = 0
		mouse.place(NaN, 0)
		mouse.place(0, Infinity)
		mouse.move(1, 2, 3)
		expect(mouse.dragging).toBe(true)
		expect(events).toEqual([['move', 102, 53]])
	})
})

describe('TouchMouse 状态机不变量', () => {
	it('固定 seed 随机交错操作始终保持边界、dragging 和输出左键状态一致', () => {
		let seed = 9471
		const random = (): number => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
			return seed / 0x100000000
		}
		let held = false
		const mouse = new TouchMouse({
			move: (x, y) => {
				expect(Number.isFinite(x) && Number.isFinite(y)).toBe(true)
			},
			button: (down, button) => {
				if (button !== 'left') return
				expect(down).not.toBe(held)
				held = down
			},
			wheel: (_x, _y, delta) => expect(Math.abs(delta)).toBe(100),
		})
		let width = 200
		let height = 100
		mouse.setBounds(width, height)
		for (let step = 0; step < 2000; step++) {
			const id = Math.floor(random() * 5)
			switch (Math.floor(random() * 7)) {
				case 0: mouse.start(id, random() * 300, random() * 200, step * 10); break
				case 1: mouse.move(id, random() * 300, random() * 200); break
				case 2: mouse.end(id, step * 10, random() < 0.2); break
				case 3: mouse.toggleDrag(); break
				case 4: mouse.click(random() < 0.5 ? 'left' : 'right'); break
				case 5: mouse.reset(); break
				case 6:
					width = 1 + Math.floor(random() * 400)
					height = 1 + Math.floor(random() * 300)
					mouse.setBounds(width, height)
					break
			}
			const { x, y } = mouse.position
			expect(x).toBeGreaterThanOrEqual(0)
			expect(x).toBeLessThan(width)
			expect(y).toBeGreaterThanOrEqual(0)
			expect(y).toBeLessThan(height)
			expect(mouse.dragging).toBe(held)
		}
		mouse.reset()
		expect(held).toBe(false)
	})
})
