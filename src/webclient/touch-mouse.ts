export type TouchMouseButton = 'left' | 'right'

export interface TouchMouseOutput {
	move(x: number, y: number): void
	button(down: boolean, button: TouchMouseButton, x: number, y: number): void
	wheel(x: number, y: number, delta: number): void
}

type Contact = {
	x: number
	y: number
	startX: number
	startY: number
	startedAt: number
	maxTravel: number
	tapEligible: boolean
}

type Gesture = 'idle' | 'pointer' | 'scroll' | 'blocked'

const TAP_TIME_MS = 300
const TAP_TRAVEL = 8
const SCROLL_STEP = 16
// WebSession.wheel 只读正负号；每个门槛必须单独输出一档，不能合成大 delta。
const WHEEL_DELTA = 100

/**
 * 无 DOM 的相对触控板。输入坐标只计算差值，不把落指位置当作远端位置。
 * 输入使用 CSS 像素；setScale 只换算一指移动，轻点和滚动门槛不受缩放影响。
 */
export class TouchMouse {
	private readonly contacts = new Map<number, Contact>()
	private width = 0
	private height = 0
	private x = 0
	private y = 0
	private centered = false
	private dragHeld = false
	private gesture: Gesture = 'idle'
	private scrollRemainder = 0
	private scaleX = 1
	private scaleY = 1

	constructor(private readonly output: TouchMouseOutput) {}

	get position(): { x: number; y: number } {
		return { x: this.x, y: this.y }
	}

	get dragging(): boolean {
		return this.dragHeld
	}

	/** 尺寸变化先释放旧坐标上的拖动；初次有效尺寸居中，以后只 clamp。 */
	setBounds(width: number, height: number): void {
		const nextWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0
		const nextHeight = Number.isFinite(height) ? Math.max(0, Math.floor(height)) : 0
		if (this.width === nextWidth && this.height === nextHeight) return
		this.reset()
		this.width = nextWidth
		this.height = nextHeight
		if (!this.centered && this.hasBounds) {
			this.x = this.width / 2
			this.y = this.height / 2
			this.centered = true
		}
		this.clampPosition()
	}

	/** CSS 像素到远端像素的比例；可在活动手势中更新，不改变已记录的落点。 */
	setScale(x: number, y = x): void {
		this.scaleX = Number.isFinite(x) && x > 0 ? x : 1
		this.scaleY = Number.isFinite(y) && y > 0 ? y : 1
	}

	/** 接续直接鼠标模式的绝对位置；仅同步本地位置，不改手势或发送输入。 */
	place(x: number, y: number): void {
		if (!this.hasBounds || !Number.isFinite(x) || !Number.isFinite(y)) return
		this.x = x
		this.y = y
		this.clampPosition()
	}

	start(id: number, x: number, y: number, time: number): void {
		if (!this.hasBounds || this.contacts.has(id) || !Number.isFinite(id)
			|| !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(time)) return
		this.contacts.set(id, {
			x, y, startX: x, startY: y, startedAt: time, maxTravel: 0,
			tapEligible: !this.dragHeld,
		})
		// 第三指也要记住，直到所有实际触点结束才允许新手势。
		if (this.contacts.size > 2 || this.gesture === 'blocked') {
			this.blockGesture()
			return
		}
		this.scrollRemainder = 0
		this.gesture = this.contacts.size === 1 ? 'pointer' : 'scroll'
		if (this.gesture === 'scroll') this.suppressTap()
	}

	move(id: number, x: number, y: number): void {
		const contact = this.contacts.get(id)
		if (!contact || !Number.isFinite(x) || !Number.isFinite(y)) return
		const dx = x - contact.x
		const dy = y - contact.y
		if (!Number.isFinite(dx) || !Number.isFinite(dy)) return
		contact.x = x
		contact.y = y
		contact.maxTravel = Math.max(contact.maxTravel, Math.hypot(x - contact.startX, y - contact.startY))

		if (this.gesture === 'pointer') {
			const previousX = this.x
			const previousY = this.y
			this.x += dx * this.scaleX
			this.y += dy * this.scaleY
			this.clampPosition()
			if (this.x !== previousX || this.y !== previousY) this.output.move(this.x, this.y)
		} else if (this.gesture === 'scroll') {
			// 两指分别收到 move；单指 dy / 2 就是本次 centroid 的 deltaY。
			this.scrollRemainder += dy / 2
			while (Math.abs(this.scrollRemainder) >= SCROLL_STEP) {
				const direction = Math.sign(this.scrollRemainder)
				this.scrollRemainder -= direction * SCROLL_STEP
				this.output.wheel(this.x, this.y, direction * WHEEL_DELTA)
			}
		}
	}

	end(id: number, time: number, cancelled = false): void {
		const contact = this.contacts.get(id)
		if (!contact) return
		const elapsed = time - contact.startedAt
		const tap = !cancelled && this.gesture === 'pointer' && contact.tapEligible && !this.dragHeld
			&& Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= TAP_TIME_MS && contact.maxTravel <= TAP_TRAVEL
		this.contacts.delete(id)
		if (cancelled) this.blockGesture()
		else if (this.gesture === 'scroll') {
			// 不允许余下一指退化成移动；换指加入也不能恢复旧滚动。
			this.gesture = 'blocked'
			this.scrollRemainder = 0
		}
		if (this.contacts.size === 0) {
			this.gesture = 'idle'
			this.scrollRemainder = 0
		}
		if (tap) this.click('left')
	}

	/** 显式点击会结束锁定拖动，保证本地状态与远端按键状态一致。 */
	click(button: TouchMouseButton): void {
		if (!this.hasBounds) return
		this.suppressTap()
		this.releaseDrag()
		this.output.move(this.x, this.y)
		this.output.button(true, button, this.x, this.y)
		this.output.button(false, button, this.x, this.y)
	}

	/** 锁定左键；正常抬指不松开，toggle/cancel/reset 才释放。 */
	toggleDrag(): void {
		if (!this.hasBounds) return
		this.suppressTap()
		this.dragHeld = !this.dragHeld
		this.output.move(this.x, this.y)
		this.output.button(this.dragHeld, 'left', this.x, this.y)
	}

	/** 清除所有触点、滚动余量和拖动，但保留远端指针位置。 */
	reset(): void {
		this.contacts.clear()
		this.gesture = 'idle'
		this.scrollRemainder = 0
		this.releaseDrag()
	}

	private get hasBounds(): boolean {
		return this.width > 0 && this.height > 0
	}

	private clampPosition(): void {
		this.x = Math.max(0, Math.min(this.x, Math.max(0, this.width - 1)))
		this.y = Math.max(0, Math.min(this.y, Math.max(0, this.height - 1)))
	}

	private suppressTap(): void {
		for (const contact of this.contacts.values()) contact.tapEligible = false
	}

	private blockGesture(): void {
		this.gesture = 'blocked'
		this.scrollRemainder = 0
		this.suppressTap()
		this.releaseDrag()
	}

	private releaseDrag(): void {
		if (!this.dragHeld) return
		this.dragHeld = false
		this.output.move(this.x, this.y)
		this.output.button(false, 'left', this.x, this.y)
	}
}
