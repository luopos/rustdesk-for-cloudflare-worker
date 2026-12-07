/**
 * 网页客户端的界面与输入。
 *
 * 输入坐标一律按「远端画面像素」算：`offsetX / clientWidth * remoteWidth`。
 * 直接用 CSS 尺寸会因为缩放比例不同点错地方。
 *
 * 账号态在 HttpOnly Cookie 里，前端读不到也不用读：能不能用只问
 * `/api/auth/me`，设备清单、服务器 Key、设备密码全部现取，页面不留副本。
 * 服务器 Key 依次试 `?key=`、账号里的服务器配置、页面 meta、localStorage；
 * 唯一落盘的就是最后一档缓存——前面几档都空时，至少还能用上次连过的那个。
 */
import * as message from '../message'
import { WebSession, MouseButton, MouseKind } from './session'
import { CursorPainter, VideoRenderer, webCodecsSupported } from './video'
import { SHORTCUTS, resolutionChoices, shortcutUnavailableReason } from './controls'
import { TouchMouse } from './touch-mouse'

/**
 * 粗粒度浏览器名，只为了让人从截图上就能判断「是不是该换个浏览器」。
 * 内嵌 WebView 常带着自己的标记（MicroMessenger / QQ），先认它们。
 */
function browserName(): string {
	const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent
	if (/MicroMessenger/i.test(ua)) return '微信内置浏览器'
	if (/\bQQ\//i.test(ua)) return 'QQ 内置浏览器'
	if (/Edg\//i.test(ua)) return 'Edge'
	if (/Firefox\//i.test(ua)) return 'Firefox'
	if (/Chrome\//i.test(ua)) return 'Chrome'
	if (/Safari\//i.test(ua)) return 'Safari'
	return '当前浏览器'
}

// --- 服务端契约 ------------------------------------------------------------

interface UserDto {
	id: string
	username: string
	displayName: string
	isAdmin: boolean
	createdAt: number
}

interface ServerDto {
	id: string
	name: string
	host: string
	relayHost: string
	apiHost: string
	publicKey: string
	note: string
	favorite: boolean
	createdAt: number
	updatedAt: number
}

interface PeerDto {
	/** 地址簿条目的主键，取密码要用它。 */
	id: string
	peerId: string
	alias: string
	groupName: string
	tags: string[]
	note: string
	favorite: boolean
	/** 服务端存了这个设备的密码，可以免输入直接连。 */
	hasPassword?: boolean
	lastSeenAt: number
	createdAt: number
	updatedAt: number
	/** `/peers` 自带的在线快照，`/online` 拉不到时拿它兜底。 */
	online?: boolean
}

interface OnlinePeerDto {
	id: string
	ip: string
	registeredAt: number
}

interface MeResponse {
	user: UserDto
}

interface ServersResponse {
	servers: ServerDto[]
}

interface PeersResponse {
	now: number
	peers: PeerDto[]
}

interface OnlineResponse {
	now: number
	known: string[]
	peers: OnlinePeerDto[]
}

interface CredentialResponse {
	password: string
}

class ApiError extends Error {
	constructor(readonly status: number, message: string) {
		super(message)
		this.name = 'ApiError'
	}
}

function errorText(body: unknown): string {
	if (body && typeof body === 'object' && 'error' in body) {
		const value = (body as { error?: unknown }).error
		if (typeof value === 'string' && value) {
			return value
		}
	}
	return ''
}

/** 同源 + Cookie。HttpOnly 的会话浏览器自己会带，不用也不该在 JS 里碰。 */
async function api<T>(path: string, init?: RequestInit): Promise<T> {
	const response = await fetch(path, { ...init, credentials: 'same-origin' })
	let body: unknown = null
	try {
		body = await response.json()
	} catch {
		body = null
	}
	if (!response.ok) {
		throw new ApiError(
			response.status,
			errorText(body) || `请求失败（HTTP ${response.status}）`,
		)
	}
	return body as T
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

/**
 * 失败原因是不是「对端不认这个密码」。
 *
 * 只认 `session.ts` 真实抛出的文案：`login()` 在拿到 `LoginResponse{error}` 后
 * 走 `translateLoginError()`，把对端的 `Wrong Password` 翻成「密码错误」；
 * 它没收录的短语会原样透出，所以英文原串也认一遍。
 *
 * 反过来不能只看「密码」两个字：握手阶段的进度文案是「正在验证密码」，
 * 登录超时文案是「…对端没设固定密码时…」，都带「密码」，拿它们判定会把
 * 正常的超时当成密码错，白白触发一次重连。
 */
function isPasswordRejected(reason: string): boolean {
	const text = reason.toLowerCase()
	if (text.includes('wrong password')) {
		return true
	}
	// 翻译表漏掉的短语会原样透出，所以「密码」后面跟的几种说法都认。
	return text.includes('密码') && ['错误', '不对', '不正确', '有误'].some((word) => text.includes(word))
}

// --- DOM -------------------------------------------------------------------

interface Elements {
	loginGate: HTMLElement
	gateNote: HTMLElement
	app: HTMLElement
	userName: HTMLElement
	logout: HTMLButtonElement
	search: HTMLInputElement
	peerList: HTMLElement
	credentialRow: HTMLElement
	credentialTitle: HTMLElement
	credentialPassword: HTMLInputElement
	credentialConnect: HTMLButtonElement
	credentialCancel: HTMLButtonElement
	manualId: HTMLInputElement
	manualConnect: HTMLButtonElement
	banner: HTMLElement
	stage: HTMLElement
	stageHint: HTMLElement
	canvas: HTMLCanvasElement
	overlay: HTMLCanvasElement
	remoteText: HTMLInputElement
	touchPointer: HTMLElement
	touchControls: HTMLElement
	touchToggle: HTMLButtonElement
	touchLeft: HTMLButtonElement
	touchRight: HTMLButtonElement
	touchDrag: HTMLButtonElement
	touchScrollUp: HTMLButtonElement
	touchScrollDown: HTMLButtonElement
	touchKeyboard: HTMLButtonElement
	touchClose: HTMLButtonElement
	status: HTMLElement
	disconnectButton: HTMLButtonElement
	fullscreenButton: HTMLButtonElement
	panelToggle: HTMLButtonElement
	remoteControls: HTMLFieldSetElement
	shortcut: HTMLSelectElement
	sendShortcut: HTMLButtonElement
	displaySelect: HTMLSelectElement
	resolutionSelect: HTMLSelectElement
	applyResolution: HTMLButtonElement
	restoreResolution: HTMLButtonElement
	refreshVideo: HTMLButtonElement
	quality: HTMLSelectElement
	fps: HTMLSelectElement
	viewMode: HTMLSelectElement
	controlNote: HTMLElement
	shortcutNote: HTMLElement
	transport: HTMLElement
}

function byId<T extends HTMLElement>(id: string): T {
	const element = document.getElementById(id)
	if (!element) {
		throw new Error(`缺少元素 #${id}`)
	}
	return element as T
}

function collect(): Elements {
	return {
		loginGate: byId('login-gate'),
		gateNote: byId('gate-note'),
		app: byId('app'),
		userName: byId('user-name'),
		logout: byId<HTMLButtonElement>('logout'),
		search: byId<HTMLInputElement>('peer-search'),
		peerList: byId('peer-list'),
		credentialRow: byId('credential-row'),
		credentialTitle: byId('credential-title'),
		credentialPassword: byId<HTMLInputElement>('credential-password'),
		credentialConnect: byId<HTMLButtonElement>('credential-connect'),
		credentialCancel: byId<HTMLButtonElement>('credential-cancel'),
		manualId: byId<HTMLInputElement>('manual-id'),
		manualConnect: byId<HTMLButtonElement>('manual-connect'),
		banner: byId('banner'),
		stage: byId('stage'),
		stageHint: byId('stage-hint'),
		canvas: byId<HTMLCanvasElement>('screen'),
		overlay: byId<HTMLCanvasElement>('cursor'),
		remoteText: byId<HTMLInputElement>('remote-text'),
		touchPointer: byId('touch-pointer'),
		touchControls: byId('touch-controls'),
		touchToggle: byId<HTMLButtonElement>('touch-toggle'),
		touchLeft: byId<HTMLButtonElement>('touch-left'),
		touchRight: byId<HTMLButtonElement>('touch-right'),
		touchDrag: byId<HTMLButtonElement>('touch-drag'),
		touchScrollUp: byId<HTMLButtonElement>('touch-scroll-up'),
		touchScrollDown: byId<HTMLButtonElement>('touch-scroll-down'),
		touchKeyboard: byId<HTMLButtonElement>('touch-keyboard'),
		touchClose: byId<HTMLButtonElement>('touch-close'),
		status: byId('status'),
		disconnectButton: byId<HTMLButtonElement>('disconnect'),
		fullscreenButton: byId<HTMLButtonElement>('fullscreen'),
		panelToggle: byId<HTMLButtonElement>('panel-toggle'),
		remoteControls: byId<HTMLFieldSetElement>('remote-controls'),
		shortcut: byId<HTMLSelectElement>('shortcut'),
		sendShortcut: byId<HTMLButtonElement>('send-shortcut'),
		displaySelect: byId<HTMLSelectElement>('display-select'),
		resolutionSelect: byId<HTMLSelectElement>('resolution-select'),
		applyResolution: byId<HTMLButtonElement>('apply-resolution'),
		restoreResolution: byId<HTMLButtonElement>('restore-resolution'),
		refreshVideo: byId<HTMLButtonElement>('refresh-video'),
		quality: byId<HTMLSelectElement>('quality'),
		fps: byId<HTMLSelectElement>('fps'),
		viewMode: byId<HTMLSelectElement>('view-mode'),
		controlNote: byId('control-note'),
		shortcutNote: byId('shortcut-note'),
		transport: byId('transport'),
	}
}

/** 行上的小标（已存密码 / 收藏 / 离线）。 */
function mark(text: string, kind: string): HTMLSpanElement {
	const node = document.createElement('span')
	node.className = `mark ${kind}`
	node.textContent = text
	return node
}

/** `KeyboardEvent.code` → RustDesk 的 `ControlKey`。 */
const CONTROL_KEYS: Record<string, message.ControlKey> = {
	Enter: message.ControlKey.Return,
	NumpadEnter: message.ControlKey.NumpadEnter,
	Backspace: message.ControlKey.Backspace,
	Tab: message.ControlKey.Tab,
	Escape: message.ControlKey.Escape,
	Delete: message.ControlKey.Delete,
	Insert: message.ControlKey.Insert,
	Home: message.ControlKey.Home,
	End: message.ControlKey.End,
	PageUp: message.ControlKey.PageUp,
	PageDown: message.ControlKey.PageDown,
	ArrowLeft: message.ControlKey.LeftArrow,
	ArrowRight: message.ControlKey.RightArrow,
	ArrowUp: message.ControlKey.UpArrow,
	ArrowDown: message.ControlKey.DownArrow,
	ShiftLeft: message.ControlKey.Shift,
	ShiftRight: message.ControlKey.RShift,
	ControlLeft: message.ControlKey.Control,
	ControlRight: message.ControlKey.RControl,
	AltLeft: message.ControlKey.Alt,
	AltRight: message.ControlKey.RAlt,
	MetaLeft: message.ControlKey.Meta,
	MetaRight: message.ControlKey.RWin,
	CapsLock: message.ControlKey.CapsLock,
	NumLock: message.ControlKey.NumLock,
	ScrollLock: message.ControlKey.Scroll,
	PrintScreen: message.ControlKey.Snapshot,
	Pause: message.ControlKey.Pause,
	ContextMenu: message.ControlKey.Apps,
	Space: message.ControlKey.Space,
	Minus: message.ControlKey.Subtract,
	Equal: message.ControlKey.Equals,
	Semicolon: message.ControlKey.Unknown,
	Comma: message.ControlKey.Unknown,
	Period: message.ControlKey.Unknown,
	Slash: message.ControlKey.Divide,
	Backslash: message.ControlKey.Unknown,
	Backquote: message.ControlKey.Unknown,
	BracketLeft: message.ControlKey.Unknown,
	BracketRight: message.ControlKey.Unknown,
	Quote: message.ControlKey.Unknown,
	F1: message.ControlKey.F1,
	F2: message.ControlKey.F2,
	F3: message.ControlKey.F3,
	F4: message.ControlKey.F4,
	F5: message.ControlKey.F5,
	F6: message.ControlKey.F6,
	F7: message.ControlKey.F7,
	F8: message.ControlKey.F8,
	F9: message.ControlKey.F9,
	F10: message.ControlKey.F10,
	F11: message.ControlKey.F11,
	F12: message.ControlKey.F12,
}

const NUMPAD: Record<string, message.ControlKey> = {
	Numpad0: message.ControlKey.Numpad0,
	Numpad1: message.ControlKey.Numpad1,
	Numpad2: message.ControlKey.Numpad2,
	Numpad3: message.ControlKey.Numpad3,
	Numpad4: message.ControlKey.Numpad4,
	Numpad5: message.ControlKey.Numpad5,
	Numpad6: message.ControlKey.Numpad6,
	Numpad7: message.ControlKey.Numpad7,
	Numpad8: message.ControlKey.Numpad8,
	Numpad9: message.ControlKey.Numpad9,
	NumpadAdd: message.ControlKey.Add,
	NumpadSubtract: message.ControlKey.Subtract,
	NumpadMultiply: message.ControlKey.Multiply,
	NumpadDivide: message.ControlKey.Divide,
	NumpadDecimal: message.ControlKey.Decimal,
}

function modifiersOf(event: KeyboardEvent | MouseEvent): message.ControlKey[] {
	const modifiers: message.ControlKey[] = []
	if (event.ctrlKey) modifiers.push(message.ControlKey.Control)
	if (event.shiftKey) modifiers.push(message.ControlKey.Shift)
	if (event.altKey) modifiers.push(message.ControlKey.Alt)
	if (event.metaKey) modifiers.push(message.ControlKey.Meta)
	return modifiers
}

const STORAGE_KEY = 'rd-webclient-server-key'
const POLL_INTERVAL_MS = 20_000

/**
 * 一条 Key 都拿不到时的唯一出口。
 *
 * 正常情况下总有一条路能拿到 Key（`?key=` / 账号配置 / 页面 meta / 缓存），
 * 走到这里基本是「没从控制台的网页连接入口进来」，所以让用户回到正确入口，
 * 而不是去控制台里瞎找某个配置项。
 */
const NO_SERVER_KEY = '无法确定服务器 Key，请从控制台「网页连接」入口进入'

/**
 * 密码被拒时的横幅。
 *
 * 认证算法已经和原生一致（`src/webclient/password.ts`：salt + challenge 两次
 * SHA-256），所以被拒只有一种含义：**这里存的密码和被控端的永久密码不一致**。
 * 措辞要落在这一点上，别再让人去猜算法；同时保留首尾空白那条提醒——
 * 粘贴带进来的空格 / 换行在界面上看不见，原样入库后会算出一个不同的 h1。
 */
const PASSWORD_REJECTED = [
	'设备拒绝了密码。',
	'这台设备存下来的密码和被控端设的永久密码不一致。到控制台「地址簿」里编辑它，把设备密码重新存一次（注意大小写、全半角，别带首尾空格/换行）；设备设了永久密码时这里不能留空。',
].join('\n')

/** 密码行标题的后半句：留空只在设备没设永久密码时成立。 */
const CREDENTIAL_HINT = '设备没设永久密码才能留空'

/** 连接状态机：只有 idle 能发起新连接，只有 connected 才收键鼠。 */
type Phase = 'idle' | 'connecting' | 'connected'

/** 一次 `attempt()` 的结局，调用方据此决定是重试还是收摊。 */
type AttemptResult =
	/** 连上了，事件循环已经在跑。 */
	| 'connected'
	/** 对端拒绝了这个密码。 */
	| 'rejected'
	/** 其他原因失败（离线、超时、Key 不对…），横幅已经写好。 */
	| 'failed'
	/** 用户中途点了断开，别再往横幅里塞东西。 */
	| 'aborted'

interface PendingPeer {
	peerId: string
	title: string
}

class App {
	private readonly elements = collect()
	private readonly params = new URLSearchParams(location.search)
	private servers: ServerDto[] = []
	private peers: PeerDto[] = []
	private online = new Set<string>()
	private query = ''
	private phase: Phase = 'idle'
	private activePeerId: string | null = null
	/** 等用户填密码（或确认留空）的目标设备。 */
	private pending: PendingPeer | null = null
	private serverKey = ''
	/** 最近一次 `onStatus` 的文案：密码错可能先落在这里，判定时和异常消息一起看。 */
	private lastStatusDetail = ''
	private pollTimer: number | null = null
	private session: WebSession | null = null
	private renderer: VideoRenderer | null = null
	private cursor: CursorPainter | null = null
	private pendingMove: { x: number; y: number } | null = null
	private moveScheduled = false
	private peerInfo: message.PeerInfo | null = null
	private readonly pressedKeys = new Map<string, message.KeyEvent>()
	/** 触控板：手指相对移动，驱动远端光标；关闭时恢复直接点画面。 */
	private touchPointer = false
	/** 直接点画面时记住的远端位置，切到触控板要接着这个点走。 */
	private lastPointer: { x: number; y: number } | null = null
	/** 放大触控板命中区域时不改远端坐标，只放大 CSS 尺寸。 */
	private readonly touchMouse = new TouchMouse({
		move: (x, y) => this.sendMouse(MouseKind.MOVE, x, y, 0),
		button: (down, button, x, y) => this.sendMouse(
			down ? MouseKind.DOWN : MouseKind.UP,
			x,
			y,
			button === 'right' ? MouseButton.RIGHT : MouseButton.LEFT,
		),
		wheel: (x, y, delta) => {
			try {
				this.session?.wheel(x, y, delta)
			} catch {
				/* 通道已断开。 */
			}
		},
	})
	/**
	 * 直接触控模式按下的触点。必须跨事件保存在实例上：切后台时浏览器不一定补发
	 * `touchend`，监听器里的局部变量丢了就再也补不了那次左键松开。
	 */
	private readonly touchContacts = new Map<number, { x: number; y: number }>()

	start(): void {
		this.bindChrome()
		this.bindControls()
		// 键鼠监听只绑一次：每连一次绑一遍的话，重连后 rAF 节流会被上一轮的
		// 监听器抢走，鼠标事件全发给已经关掉的会话。
		this.bindInput()

		if (!webCodecsSupported()) {
			this.setBanner('这个浏览器不支持 WebCodecs，请用 Chrome / Edge 111+')
		}
		void this.bootstrap()
	}

	// --- 启动 ---------------------------------------------------------------

	private bindChrome(): void {
		const elements = this.elements
		elements.logout.addEventListener('click', () => void this.logout())
		elements.search.addEventListener('input', () => {
			this.query = elements.search.value
			this.renderPeers()
		})
		elements.manualConnect.addEventListener('click', () => this.startManual())
		elements.manualId.addEventListener('keydown', (event) => {
			if (event.key === 'Enter') {
				this.startManual()
			}
		})
		elements.credentialConnect.addEventListener('click', () => void this.commitCredential())
		elements.credentialPassword.addEventListener('keydown', (event) => {
			if (event.key === 'Enter') {
				void this.commitCredential()
			}
		})
		elements.credentialCancel.addEventListener('click', () => this.cancelCredential())
		elements.disconnectButton.addEventListener('click', () => this.stop('已断开'))
		elements.fullscreenButton.addEventListener('click', () => void this.toggleFullscreen())
		elements.panelToggle.addEventListener('click', () => this.setCompactMode(!this.compactMode()))
		elements.touchToggle.addEventListener('click', () => this.setTouchPointer(!this.touchPointer))
		elements.touchClose.addEventListener('click', () => this.setTouchPointer(false))
		elements.touchLeft.addEventListener('click', () => this.touchClick('left'))
		elements.touchRight.addEventListener('click', () => this.touchClick('right'))
		elements.touchDrag.addEventListener('click', () => {
			this.control(() => {
				this.touchMouse.toggleDrag()
				this.syncTouchDrag()
			})
		})
		elements.touchScrollUp.addEventListener('click', () => this.touchScroll(-1))
		elements.touchScrollDown.addEventListener('click', () => this.touchScroll(1))
		// 手机软键盘必须由真实用户手势同步 focus 可编辑元素才会弹起。这里不能
		// setTimeout/await —— iOS Safari 只允许手势调用栈内的 focus 弹键盘。
		// 先把值清空，避免上一轮未提交的候选串被重复发送。
		elements.touchKeyboard.addEventListener('click', () => {
			elements.remoteText.value = ''
			elements.remoteText.focus({ preventScroll: true })
		})
		// 手机点面板按钮会把焦点夺走，键盘输入（方向键、组合键）之后就发不出去。
		// 每次点击后把焦点还给画布；`preventScroll` 避免顺带把页面滚一下。
		// 「键盘」按钮例外：它的目的就是让 remoteText 保持焦点以弹软键盘，回焦
		// 画布会立刻把键盘收起来。
		elements.touchControls.addEventListener('click', (event) => {
			if (!this.touchPointer) return
			if (event.target instanceof Node && elements.touchKeyboard.contains(event.target)) return
			elements.canvas.focus({ preventScroll: true })
		})
		// 手机横竖屏、切全屏都会改可见区域，命中范围跟着画面走。
		window.addEventListener('resize', () => this.syncTouchBounds())
		document.addEventListener('fullscreenchange', () => this.syncTouchBounds())
		// 切后台/锁屏时浏览器可能不补 `touchend`：客户端状态在页面这边，
		// 只有这里能补发那次松开，否则远端会一直按着左键。
		document.addEventListener('visibilitychange', () => {
			if (document.visibilityState === 'visible') return
			this.releaseAllInput()
		})
	}

	/** 触控板开关：只在已连接时可用，断开后由 `stop()` 复位。 */
	private setTouchPointer(enabled: boolean): void {
		if (enabled && this.phase !== 'connected') return
		// 无条件收口（幂等）：直接触控按住的左键和触控板锁定的拖动，松开发送不同，
		// 必须先按旧模式补完再切状态。也顺手兜住「模式没变但仍有残留触点」的情况，
		// 否则远端左键会一直按着。
		this.releaseAllInput()
		this.touchPointer = enabled
		const { touchToggle, touchControls, touchPointer } = this.elements
		touchToggle.setAttribute('aria-pressed', String(enabled))
		touchToggle.textContent = enabled ? '退出触控板' : '触控板'
		touchControls.hidden = !enabled
		touchPointer.hidden = !enabled
		if (!enabled) {
			// 触控板模式从不在页面上发 DOWN，左键由 `reset()` 收口（已在上面做过），
			// 这里只把本地覆盖层的位置清掉。
			this.elements.touchPointer.style.removeProperty('left')
			this.elements.touchPointer.style.removeProperty('top')
			return
		}
		const last = this.lastPointer
		// 先按真实尺寸建界、算比例，再接续直接模式留下的位置。
		// 有 `last` 时不要在这里发钳位/居中的 MOVE：远端本来就停在 `last`，
		// 发了反而先把它拉到中心，再靠下一次滑动跳回来。
		this.syncTouchBounds(!last)
		if (last) {
			this.touchMouse.place(last.x, last.y)
		} else {
			// 新会话：同尺寸重连时 `setBounds` 会提前返回、不会自动居中，位置还停在
			// 上一台设备留下的坐标。这里显式回到中心，并同步一次远端指针。
			const remote = this.remoteSize()
			this.touchMouse.place(remote.width / 2, remote.height / 2)
			const home = this.touchMouse.position
			this.sendMouse(MouseKind.MOVE, home.x, home.y, 0)
		}
		this.placeTouchPointer()
	}

	private syncTouchDrag(): void {
		const dragging = this.touchMouse.dragging
		this.elements.touchDrag.setAttribute('aria-pressed', String(dragging))
		const label = dragging ? '松开左键拖动' : '锁定左键拖动'
		this.elements.touchDrag.setAttribute('aria-label', label)
		this.elements.touchDrag.title = label
		this.elements.touchControls.classList.toggle('dragging', dragging)
	}

	private syncTouchFeedback(): void {
		const count = this.touchPointer ? this.touchContacts.size : 0
		this.elements.touchControls.classList.toggle('scrolling', count === 2)
		byId('touch-move').classList.toggle('moving', count === 1)
	}

	private touchClick(button: 'left' | 'right'): void {
		this.control(() => {
			// 点击会强制松开锁定的拖动，按钮状态要跟着复位。
			this.touchMouse.click(button)
			this.syncTouchDrag()
			this.placeTouchPointer()
		})
	}

	private touchScroll(direction: number): void {
		this.control(() => {
			const point = this.touchMouse.position
			this.session?.wheel(point.x, point.y, direction * 100)
		})
	}

	private remoteSize(): { width: number; height: number } {
		const size = this.session?.remoteSize ?? { width: 0, height: 0 }
		return {
			width: size.width || this.elements.canvas.width,
			height: size.height || this.elements.canvas.height,
		}
	}

	/**
	 * 触控板命中区域按画面实际显示大小算，指针位置按远端像素算。
	 *
	 * `emitClampMove` 控制钳位/居中后要不要给远端补一条 `MOVE`：转屏、换显示器、
	 * 改分辨率时要（否则远端指针还停在旧坐标）；开启触控板时不要，因为紧接着
	 * 会用 `place()` 接续直接模式的位置，那条中心点的 `MOVE` 走反了。
	 */
	private syncTouchBounds(emitClampMove = true): void {
		const remote = this.remoteSize()
		const before = this.touchMouse.position
		this.touchMouse.setBounds(remote.width, remote.height)
		const rect = this.elements.canvas.getBoundingClientRect()
		if (rect.width > 0 && rect.height > 0) {
			this.touchMouse.setScale(remote.width / rect.width, remote.height / rect.height)
		}
		const after = this.touchMouse.position
		const moved = after.x !== before.x || after.y !== before.y
		if (emitClampMove && moved && this.phase === 'connected') {
			this.sendMouse(MouseKind.MOVE, after.x, after.y, 0)
		}
		this.placeTouchPointer()
		// `setBounds` 换尺寸时会顺手 `releaseDrag()`：锁定状态没了，按钮文案和
		// aria-pressed 必须跟着复位，否则用户点「松开」反而又按下一次。
		this.syncTouchDrag()
	}

	/** 把触控板光标画在手指该点的位置；超出画面就贴边。 */
	private placeTouchPointer(): void {
		const { touchPointer, canvas } = this.elements
		if (!this.touchPointer || touchPointer.hidden) return
		const remote = this.remoteSize()
		const rect = canvas.getBoundingClientRect()
		if (!remote.width || !remote.height || !rect.width || !rect.height) return
		const point = this.touchMouse.position
		touchPointer.style.left = `${(point.x / remote.width) * rect.width}px`
		touchPointer.style.top = `${(point.y / remote.height) * rect.height}px`
	}

	/**
	 * 所有鼠标发送走这一层：连接断了就丢，别让旧会话收到重连后的输入。
	 * `modifiers` 必须一路透传：Ctrl/Shift+点击在远端是「多选」「拖选」，
	 * 丢掉修饰键就退化成普通单击。
	 */
	private sendMouse(
		kind: MouseKind,
		x: number,
		y: number,
		button: number,
		modifiers: message.ControlKey[] = [],
	): void {
		if (this.phase !== 'connected') return
		const session = this.session
		if (!session) return
		this.lastPointer = { x, y }
		try {
			session.mouse(kind, x, y, button, modifiers)
		} catch {
			/* 通道已断开，`onClosed` 会负责收尾。 */
		}
	}

	private bindControls(): void {
		const e = this.elements
		for (const shortcut of SHORTCUTS) e.shortcut.add(new Option(shortcut.label, shortcut.id))
		e.sendShortcut.addEventListener('click', () => this.control(() => {
			if (e.shortcut.value === 'alt-f4' && !confirm('将关闭远端当前窗口，是否发送 Alt+F4？')) return
			this.session!.shortcut(e.shortcut.value)
			e.controlNote.textContent = `已发送 ${e.shortcut.selectedOptions[0]?.text ?? ''}（执行结果由远端权限与系统决定）`
			e.canvas.focus()
		}))
		e.displaySelect.addEventListener('change', () => this.control(() => {
			this.session!.switchDisplay(Number(e.displaySelect.value))
			e.controlNote.textContent = '正在切换显示器，等待远端确认…'
			e.applyResolution.disabled = true
			e.restoreResolution.disabled = true
		}))
		e.applyResolution.addEventListener('click', () => this.applyResolution())
		e.restoreResolution.addEventListener('click', () => {
			const info = this.peerInfo
			const original = info?.displays[info.currentDisplay]?.originalResolution
			if (original) this.applyResolution(original.width, original.height)
		})
		const quality = () => this.control(() => {
			const selected = e.quality.value
			if (selected !== 'low' && selected !== 'balanced' && selected !== 'best') return
			this.session!.setQuality(selected, Number(e.fps.value))
			e.controlNote.textContent = '画质和帧率请求已发送'
		})
		e.quality.addEventListener('change', quality)
		e.fps.addEventListener('change', quality)
		e.refreshVideo.addEventListener('click', () => this.control(() => {
			this.renderer?.requestKeyframe()
			this.session!.refreshVideo()
			e.controlNote.textContent = '已请求远端重发关键帧'
		}))
		e.viewMode.addEventListener('change', () => {
			e.stage.classList.toggle('actual', e.viewMode.value === 'actual')
			// 「实际大小」取消了 max-width/height 限制，canvas 显示尺寸会变。
			if (this.touchPointer) this.syncTouchBounds()
		})
	}

	private control(action: () => void): void {
		if (!this.session || this.phase !== 'connected') return
		try { action() } catch (error) { this.elements.controlNote.textContent = describe(error) }
	}

	private applyResolution(width?: number, height?: number): void {
		this.control(() => {
			const selected = this.elements.resolutionSelect.value.split('x').map(Number)
			const w = width ?? selected[0]
			const h = height ?? selected[1]
			if (!confirm(`将远端桌面分辨率改为 ${w}×${h}，可能影响正在使用这台设备的人。继续？`)) return
			this.session!.changeResolution(w, h)
			this.elements.controlNote.textContent = `已请求 ${w}×${h}，等待远端确认…`
		})
	}

	private updateControls(info: message.PeerInfo): void {
		this.peerInfo = info
		const e = this.elements
		e.displaySelect.replaceChildren()
		info.displays.forEach((display, index) => {
			const option = new Option(`显示器 ${index + 1} · ${display.width}×${display.height}`, String(index))
			// 某些旧客户端不填 online，但仍会将当前屏幕作为有效显示器上报。
			option.disabled = !display.online && index !== info.currentDisplay
			e.displaySelect.add(option)
		})
		e.displaySelect.value = String(info.currentDisplay)
		e.displaySelect.disabled = info.displays.length < 2
		const current = info.displays[info.currentDisplay]
		const choices = resolutionChoices(info)
		e.resolutionSelect.replaceChildren(...choices.map(item => new Option(`${item.width}×${item.height}`, `${item.width}x${item.height}`)))
		if (current) e.resolutionSelect.value = `${current.width}x${current.height}`
		e.applyResolution.disabled = choices.length < 2
		e.resolutionSelect.disabled = !choices.length
		e.restoreResolution.disabled = !current?.originalResolution?.width || !current?.originalResolution?.height
		const unavailable: string[] = []
		for (const option of Array.from(e.shortcut.options)) {
			const spec = SHORTCUTS.find(item => item.id === option.value)
			const reason = shortcutUnavailableReason(option.value, info)
			option.disabled = !!reason
			option.textContent = `${spec?.label ?? option.value}${reason ? '（不可用）' : ''}`
			option.title = reason ?? ''
			if (reason) unavailable.push(`${spec?.label ?? option.value}：${reason}`)
		}
		e.shortcutNote.hidden = !unavailable.length
		e.shortcutNote.textContent = unavailable.join('\n')
		if (e.shortcut.selectedOptions[0]?.disabled) e.shortcut.value = 'alt-tab'
		if (!info.resolutions?.resolutions.length) e.controlNote.textContent = '对端未上报可选分辨率；可用恢复原始（若有）或本地适应窗口。'
	}

	private async bootstrap(): Promise<void> {
		let me: MeResponse
		try {
			me = await api<MeResponse>('/api/auth/me')
		} catch (error) {
			// 401 是正常状态（没登录）；其他错误也得说清楚，别让人以为登录过期了。
			this.showGate(error instanceof ApiError && error.status === 401
				? ''
				: `无法确认登录状态：${describe(error)}`)
			return
		}

		this.elements.userName.textContent = me.user.displayName || me.user.username
		this.elements.loginGate.hidden = true
		this.elements.app.hidden = false

		// 两个接口分开收：服务器配置挂了不该把设备列表也清空。
		const notes: string[] = []
		const [servers, peers] = await Promise.allSettled([
			api<ServersResponse>('/api/servers'),
			api<PeersResponse>('/api/peers'),
		])
		if (servers.status === 'fulfilled') {
			this.servers = servers.value.servers ?? []
		} else {
			notes.push(`加载服务器配置失败：${describe(servers.reason)}`)
		}
		if (peers.status === 'fulfilled') {
			this.peers = peers.value.peers ?? []
		} else {
			notes.push(`加载设备列表失败：${describe(peers.reason)}`)
		}

		this.serverKey = this.resolveServerKey()
		// 隔离模式：页面可能是登录前打开的，meta 里没有 Key。登录后必须重新取一次
		// 当前账号的公钥，否则会拿空 Key 去连接、或者沿用上一个账号的残留。
		if (this.accountIsolation()) {
			try {
				const connection = await api<{ publicKey?: string }>('/api/account/connection')
				const fresh = connection.publicKey?.trim() ?? ''
				if (fresh) {
					this.serverKey = fresh
				}
			} catch (error) {
				notes.push(`加载账号 Key 失败：${describe(error)}`)
			}
		}
		if (this.serverKey && !this.accountIsolation()) {
			try {
				// 账号里的配置被删了也还能连上一次，属于兜底而不是主路径。
				localStorage.setItem(STORAGE_KEY, this.serverKey)
			} catch {
				// 无痕模式里 localStorage 可能直接抛，兜底失败不影响本次连接。
			}
		} else {
			// 页面 meta 也救不了才会走到这里，说明进来时就没带 Key。
			notes.push(NO_SERVER_KEY)
		}
		this.setBanner(notes.join('\n'))

		if (!(await this.refreshOnline())) {
			// 在线接口挂了就拿 `/peers` 自带的快照兜底，至少别全是灰点。
			this.online = new Set(
				this.peers.filter((peer) => peer.online === true).map((peer) => peer.peerId),
			)
		}
		this.renderPeers()
		this.startPolling()
		void this.followDeepLink()
	}

	/**
	 * Key 的四个来源，从新到旧：
	 *
	 * 1. `?key=`——控制台「网页连接」现拼的，刚换过 Key 时最准。
	 * 2. 账号里的第一个服务器配置。
	 * 3. 页面 meta——服务端从签名私钥派生后注入。账号里一条服务器配置都没有
	 *    时靠它，所以新账号也能连。
	 * 4. localStorage——上次连成功的那个，只在前面全空时兜底。
	 */
	private accountIsolation(): boolean {
		return document
			.querySelector('meta[name="rd-account-isolation"]')
			?.getAttribute('content') === '1'
	}

	private resolveServerKey(): string {
		if (this.accountIsolation()) {
			return document.querySelector('meta[name="rd-server-key"]')?.getAttribute('content')?.trim() ?? ''
		}
		const preset = this.params.get('key')?.trim()
		if (preset) {
			return preset
		}
		const saved = this.servers[0]?.publicKey?.trim()
		if (saved) {
			return saved
		}
		const injected = document
			.querySelector('meta[name="rd-server-key"]')
			?.getAttribute('content')
			?.trim()
		if (injected) {
			return injected
		}
		return (localStorage.getItem(STORAGE_KEY) ?? '').trim()
	}

	private async followDeepLink(): Promise<void> {
		const id = this.params.get('id')?.trim()
		if (!id) {
			return
		}
		this.elements.manualId.value = id

		const peer = this.peers.find((item) => item.peerId === id)
		if (!peer) {
			// 不在地址簿里（比如「已发现」里看到的设备），走手动那条路。
			this.select(id)
			this.openCredential(id, id)
			return
		}
		if (peer.hasPassword === true) {
			await this.connectWithStoredPassword(peer)
			return
		}
		this.select(peer.peerId)
		this.openCredential(peer.peerId, peer.alias || peer.peerId)
	}

	private async logout(): Promise<void> {
		try {
			await api<{ ok: boolean }>('/api/auth/logout', { method: 'POST' })
		} catch {
			// 服务端没删掉也照样跳走：Cookie 总会过期，至少能重新登录。
		}
		location.href = '/'
	}

	private showGate(note: string): void {
		this.stopPolling()
		this.elements.app.hidden = true
		this.elements.loginGate.hidden = false
		this.elements.gateNote.textContent = note
		this.elements.gateNote.hidden = note.length === 0
	}

	// --- 设备列表 -----------------------------------------------------------

	private renderPeers(): void {
		const list = this.elements.peerList
		list.textContent = ''

		const visible = this.peers.filter((peer) => this.matches(peer)).sort(comparePeers)
		if (visible.length === 0) {
			const empty = document.createElement('div')
			empty.className = 'empty'
			empty.textContent = this.peers.length === 0
				? '地址簿是空的。去控制台加一台设备，或者在下面手动输入 ID。'
				: '没有匹配的设备。'
			list.append(empty)
		} else {
			for (const peer of visible) {
				list.append(this.renderRow(peer))
			}
		}

		// 在线但不在地址簿的设备（hbbs 报上来的）。没有这一段，新账号进来
		// 只会看到一片空白，还得先去控制台手动建条目才能连 —— 多余的仪式。
		const discovered = this.discoveredPeers()
		if (discovered.length > 0) {
			const head = document.createElement('div')
			head.className = 'section-head'
			head.textContent = `已发现 · 在线 ${discovered.length} 台（不在地址簿）`
			list.append(head)
			for (const peerId of discovered) {
				list.append(this.renderDiscoveredRow(peerId))
			}
		}
	}

	/** 在线设备里去掉地址簿已有的，再按当前搜索词过一遍。 */
	private discoveredPeers(): string[] {
		const known = new Set(this.peers.map((peer) => peer.peerId))
		const query = this.query.trim().toLowerCase()
		return [...this.online]
			.filter((peerId) => !known.has(peerId))
			.filter((peerId) => !query || peerId.toLowerCase().indexOf(query) >= 0)
			.sort()
	}

	private renderDiscoveredRow(peerId: string): HTMLElement {
		const row = document.createElement('div')
		row.className = peerId === this.activePeerId ? 'peer-row discovered active' : 'peer-row discovered'
		row.title = peerId

		const dot = document.createElement('span')
		dot.className = 'dot on'
		row.append(dot)

		const main = document.createElement('span')
		main.className = 'main'
		const title = document.createElement('span')
		title.className = 'title'
		title.textContent = peerId
		const sub = document.createElement('span')
		sub.className = 'sub'
		sub.textContent = '未加入地址簿'
		main.append(title, sub)
		row.append(main)

		const join = document.createElement('button')
		join.type = 'button'
		join.className = 'join'
		join.textContent = '+ 地址簿'
		join.title = '加入地址簿，之后就能存密码并一键连接'
		// 行本身是「点一下就连」，加号按钮必须截住冒泡，否则点加号也触发连接。
		join.addEventListener('click', (event) => {
			event.stopPropagation()
			void this.joinPeer(peerId)
		})
		row.append(join)

		row.addEventListener('click', () => {
			if (this.phase !== 'idle') {
				return
			}
			this.select(peerId)
			this.openCredential(peerId, peerId)
		})
		return row
	}

	private async joinPeer(peerId: string): Promise<void> {
		this.setBanner('')
		try {
			await api<{ peer: PeerDto }>('/api/peers', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ peerId }),
			})
			const next = await api<PeersResponse>('/api/peers')
			this.peers = next.peers ?? []
			this.renderPeers()
		} catch (error) {
			this.setBanner(`加入地址簿失败：${describe(error)}`)
		}
	}

	/** 和 `src/ui.ts` 的 `peerMatches` 一致：ID/别名/分组/备注/标签一起搜。 */
	private matches(peer: PeerDto): boolean {
		const query = this.query.trim().toLowerCase()
		if (!query) {
			return true
		}
		const haystack = [
			peer.peerId, peer.alias, peer.groupName, peer.note, (peer.tags ?? []).join(' '),
		].join(' ').toLowerCase()
		return haystack.indexOf(query) >= 0
	}

	private renderRow(peer: PeerDto): HTMLButtonElement {
		const online = this.online.has(peer.peerId)
		const row = document.createElement('button')
		row.type = 'button'
		row.className = peer.peerId === this.activePeerId ? 'peer-row active' : 'peer-row'
		row.title = peer.note || peer.peerId

		const dot = document.createElement('span')
		dot.className = online ? 'dot on' : 'dot'
		row.append(dot)

		const main = document.createElement('span')
		main.className = 'main'
		const title = document.createElement('span')
		title.className = 'title'
		title.textContent = peer.alias || peer.peerId
		const sub = document.createElement('span')
		sub.className = 'sub'
		sub.textContent = [peer.peerId, peer.groupName].filter(Boolean).join(' · ')
		main.append(title, sub)
		row.append(main)

		if (peer.hasPassword === true) {
			row.append(mark('已存密码', 'lock'))
		}
		if (peer.favorite) {
			row.append(mark('★', 'fav'))
		}
		// 离线也允许点：在线状态是 20 秒前的快照，可能刚上线。
		if (!online) {
			row.append(mark('离线', 'off'))
		}

		row.addEventListener('click', () => void this.onPeerClick(peer))
		return row
	}

	private select(peerId: string | null): void {
		this.activePeerId = peerId
		this.renderPeers()
	}

	private async onPeerClick(peer: PeerDto): Promise<void> {
		if (this.phase !== 'idle') {
			return
		}
		this.select(peer.peerId)
		if (peer.hasPassword === true) {
			await this.connectWithStoredPassword(peer)
			return
		}
		this.openCredential(peer.peerId, peer.alias || peer.peerId)
	}

	private async connectWithStoredPassword(peer: PeerDto): Promise<void> {
		this.setBanner('')
		this.elements.status.textContent = '正在读取设备密码…'

		let password = ''
		try {
			const result = await api<CredentialResponse>(
				`/api/peers/${encodeURIComponent(peer.id)}/credential`,
			)
			password = result.password ?? ''
		} catch (error) {
			// 这台设备本来有已存密码，只是拉不下来 —— 标题里那句「没设永久密码才能
			// 留空」对它不成立，会误导人去点「留空连接」。改成让用户手动补一次。
			this.setBanner(`读取设备密码失败：${describe(error)}`)
			this.elements.status.textContent = '未连接'
			this.select(peer.peerId)
			this.openCredential(peer.peerId, peer.alias || peer.peerId, '已存密码读取失败，请手动输入')
			return
		}
		await this.connect(peer.peerId, password, peer.alias || peer.peerId)
	}

	// --- 手动输入 -----------------------------------------------------------

	private startManual(): void {
		if (this.phase !== 'idle') {
			return
		}
		const id = this.elements.manualId.value.trim()
		if (!id) {
			this.setBanner('先填设备 ID')
			return
		}
		this.setBanner('')
		// 手动 ID 没有地址簿条目，也就没有「已存密码」，一律走密码输入行。
		this.select(id)
		this.openCredential(id, id)
	}

	// --- 密码输入行 ---------------------------------------------------------

	private openCredential(peerId: string, title: string, hint = CREDENTIAL_HINT): void {
		// 同一个目标重试时保留上次输入（密码输错很常见），换目标才清空。
		if (this.pending?.peerId !== peerId) {
			this.elements.credentialPassword.value = ''
		}
		this.pending = { peerId, title }
		// 「留空就能等对端点确认」只在设备没设永久密码时成立；设了的话留空必失败，
		// 所以把前提写进标题，别让用户以为留空是万能选项。
		this.elements.credentialTitle.textContent = `连接 ${title} · ${hint}`
		this.elements.credentialRow.hidden = false
		this.elements.credentialPassword.focus()
	}

	/** 只收起，不清 `pending`：连接失败后点同一台设备能带着原密码重试。 */
	private hideCredential(): void {
		this.elements.credentialRow.hidden = true
	}

	private cancelCredential(): void {
		this.pending = null
		this.elements.credentialPassword.value = ''
		this.hideCredential()
		if (this.phase === 'idle') {
			this.select(null)
		}
	}

	private async commitCredential(): Promise<void> {
		const pending = this.pending
		if (!pending || this.phase !== 'idle') {
			return
		}
		await this.connect(pending.peerId, this.elements.credentialPassword.value, pending.title)
	}

	// --- 连接 ---------------------------------------------------------------

	/**
	 * 连接入口。
	 *
	 * 第一轮一定用原样的密码：后端刻意不 trim，真有首尾空格的密码必须原样发，
	 * 擅自 trim 会把能连的密码改坏。只有「对端按密码错拒了 + 密码确实带首尾
	 * 空白」这两条同时成立时，才用 trim 后的密码再走一次 `attempt()` ——
	 * 粘贴带进来的空格/换行在界面上完全看不见，这是唯一能自动救回来的场景。
	 * 重试复用同一个 `attempt()`，状态机、渲染器、断线处理都只有一份实现。
	 */
	private async connect(peerId: string, password: string, title: string): Promise<void> {
		if (this.phase !== 'idle') {
			return
		}
		if (!this.serverKey) {
			this.setBanner(NO_SERVER_KEY)
			this.elements.status.textContent = '未连接'
			return
		}

		this.hideCredential()
		this.setBanner('')

		let result = await this.attempt(peerId, password, title)
		if (result !== 'rejected') {
			return
		}

		const trimmed = password.trim()
		if (trimmed !== password) {
			this.setBanner('密码错误，正在用去掉首尾空白的密码重试一次…')
			result = await this.attempt(peerId, trimmed, title)
			if (result === 'connected') {
				// 连上了才提示，失败的话下面有更重要的可操作文案要占地。
				this.setBanner('已自动去掉密码首尾的空格并连上了。建议到控制台「地址簿」把这台设备的密码重新存一次。')
				return
			}
			if (result === 'aborted') {
				// 用户重试途中点了断开：别把「正在重试…」留在画面上。
				this.setBanner('')
				return
			}
			if (result !== 'rejected') {
				// `failed` 的横幅是超时/离线这种更具体的原因，别用密码文案盖掉。
				return
			}
		}
		this.setBanner(PASSWORD_REJECTED)
		// 手动输入 ID 的设备不在地址簿里，横幅里那句「去控制台地址簿改」对它没法执行；
		// 把密码行放回来，用户可以就地重输（设备设了永久密码时必须填）。
		// `stop()` 已经把选中行清掉了，这里重新选上，否则看不出密码行属于哪台设备。
		this.select(peerId)
		this.openCredential(peerId, title)
		// 输入框里如果还是刚才那份带空白的密码，换成 trim 后的，省得他再粘一遍还带空白。
		// 走「已存密码」那条路时输入框本来就是空的，这里不会把库里的密码摊到 DOM 上。
		if (this.elements.credentialPassword.value === password) {
			this.elements.credentialPassword.value = trimmed
		}
	}

	/**
	 * 一次完整尝试：建会话、连、失败或结束后把界面复位。
	 *
	 * 只负责「这一次」的结果，横幅留给 `connect()` 按整体结果决定 ——
	 * 否则重试时会先闪一条「密码错误」再被覆盖。
	 */
	private async attempt(peerId: string, password: string, title: string): Promise<AttemptResult> {
		this.phase = 'connecting'
		// 每次尝试从空白开始，否则上一轮的「密码错误」会污染这一轮的判定。
		this.lastStatusDetail = ''
		this.activePeerId = peerId
		this.renderPeers()
		// 连接期间不轮询：在线状态这会儿没用，还白占一条请求。
		this.stopPolling()
		this.elements.status.textContent = '正在连接…'
		this.elements.disconnectButton.disabled = false
		this.showHint(`正在连接 ${title}…`)

		this.renderer = new VideoRenderer(
			this.elements.canvas,
			(width, height) => this.syncOverlaySize(width, height),
			(reason) => this.setBanner(`画面：${reason}`),
			// 解码队列积压到丢帧时，主动要一个关键帧，让画面追上"现在"。
			() => {
				try {
					this.session?.refreshVideo()
				} catch {
					// 未连接或通道已关：忽略，下次积压再试。
				}
			},
		)
		this.cursor = new CursorPainter(this.elements.overlay)

		const session = new WebSession({
			id: peerId,
			password,
			serverKey: this.serverKey,
			origin: location.origin,
		}, {
			onStatus: (_status, detail) => {
				this.lastStatusDetail = detail
				this.elements.status.textContent = detail
			},
			onPeerInfo: (info) => {
				this.updateControls(info)
				const display = info.displays[info.currentDisplay] ?? info.displays[0]
				this.elements.status.textContent = display
					? `${info.hostname || info.platform} · ${display.width}×${display.height}`
					: info.hostname || '已连接'
				this.syncOverlaySize(display?.width ?? 0, display?.height ?? 0)
				// 换显示器或改分辨率后远端尺寸变了，触控板的命中范围和比例要重算。
				if (this.touchPointer) this.syncTouchBounds()
			},
			onVideoFrame: (frame) => this.renderer?.handle(frame),
			onCursor: (data) => this.cursor?.update(data),
			onClipboard: (text) => {
				if (text) {
					void navigator.clipboard?.writeText(text).catch(() => undefined)
				}
			},
			onTransport: (info) => {
				// 回退原因必须直接看得见：只放在 title 里，用户根本不会去悬停，
				// 于是每次只能反馈「还是走中继」，排查又得从头猜一遍。
				const reason = info.fallbackReason?.trim()
				// 浏览器没给 WebRTC 时，把浏览器名写进去：截图就能判断是不是
				// 该换 Chrome/Edge，不用再问一轮。
				const detail = reason?.startsWith('浏览器未提供 WebRTC')
					? `${reason.split('，')[0]}（${browserName()}）`
					: reason
				// 实测指标（RTT / 接收速率）单独一段，和回退原因并列显示。
				const metrics = info.detail?.trim()
				this.elements.transport.textContent = [info.path, detail, metrics].filter(Boolean).join(' · ')
				// 带上 UA：从截图就能看出是哪个浏览器/内嵌 WebView，不用再问一遍。
				this.elements.transport.title = [
					reason ? `回退原因：${reason}` : '实际选中的数据通道',
					metrics ? `实测：${metrics}` : '',
					`浏览器：${navigator.userAgent}`,
				].filter(Boolean).join('\n')
				this.elements.transport.classList.toggle('fallback', Boolean(reason))
			},
			onNotice: (text) => {
				if (this.peerInfo) this.updateControls(this.peerInfo)
				this.elements.controlNote.textContent = text
			},
			onClosed: (reason) => this.stop(reason),
		})
		this.session = session

		try {
			await session.connect()
		} catch (error) {
			// `this.session` 已经不是它了，说明用户自己点了断开（或 `onClosed`
			// 先跑过一轮），这时别再往横幅里塞一条「失败」。
			if (this.session !== session) {
				return 'aborted'
			}
			const message = describe(error)
			// 密码错走的是 `login()` 里 `loginResponse.error` 分支抛出的文案；
			// 状态栏里也可能先落了同一条，两边都看一眼再下结论。
			const rejected = isPasswordRejected(message) || isPasswordRejected(this.lastStatusDetail)
			this.stop(rejected ? '密码错误' : '连接失败')
			if (!rejected) {
				this.setBanner(message)
				return 'failed'
			}
			return 'rejected'
		}
		if (this.session !== session) {
			// 握手期间用户已经点了断开。
			return 'aborted'
		}
		this.phase = 'connected'
		this.elements.remoteControls.disabled = false
		this.elements.touchToggle.disabled = false
		// 手机优先：尺寸稳定的设备直接进触控板，桌面保持原来的直接点选。
		if (window.matchMedia?.('(pointer: coarse)').matches) {
			this.setTouchPointer(true)
		}
		// 连上就把设备栏和控制条让给画面；页脚的按钮保留手动展开入口。
		this.elements.panelToggle.disabled = false
		this.setCompactMode(true)
		this.showHint(null)
		// 连上了就别把密码留在 DOM 里。
		this.elements.credentialPassword.value = ''
		return 'connected'
	}

	private stop(reason: string): void {
		const session = this.session
		// 统一收口：补发按住键和直接触控左键的松开，并释放锁定的拖动。必须在
		// `session` 和 `phase` 还活着时做，否则这些松开会被 `sendMouse` 直接吞掉，
		// 远端键就一直按着。
		this.releaseAllInput()
		this.touchContacts.clear()
		// 不清掉的话，重连另一台（或同尺寸的同一台）会从上一台设备的坐标开始。
		this.lastPointer = null
		this.touchPointer = false
		this.elements.touchToggle.disabled = true
		this.elements.touchToggle.setAttribute('aria-pressed', 'false')
		this.elements.touchToggle.textContent = '触控板'
		this.elements.touchControls.hidden = true
		this.elements.touchPointer.hidden = true
		// 断开时收起软键盘、丢掉未提交的候选串，否则下次连接会残留文本。
		this.elements.remoteText.value = ''
		this.elements.remoteText.blur()
		this.syncTouchDrag()
		this.session = null
		this.phase = 'idle'
		this.peerInfo = null
		this.elements.remoteControls.disabled = true
		this.elements.panelToggle.disabled = true
		this.elements.shortcutNote.hidden = true
		this.elements.shortcutNote.textContent = ''
		this.setCompactMode(false)
		this.elements.transport.textContent = ''
		this.elements.controlNote.textContent = '分辨率修改作用于远端桌面；本地显示只调整网页缩放。'
		this.pressedKeys.clear()
		session?.close()

		this.renderer?.close()
		this.renderer = null
		this.cursor = null
		this.pendingMove = null
		this.clearScreen()

		this.elements.disconnectButton.disabled = true
		this.elements.status.textContent = reason
		this.showHint('从左侧选一台设备')
		this.activePeerId = null
		this.renderPeers()
		this.startPolling()
	}

	private clearScreen(): void {
		// 断开后别把最后一帧留在画布上，看着像还连着。
		const { canvas, overlay } = this.elements
		canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
		overlay.getContext('2d')?.clearRect(0, 0, overlay.width, overlay.height)
	}

	private syncOverlaySize(width: number, height: number): void {
		if (!width || !height) {
			return
		}
		const ratio = window.devicePixelRatio || 1
		this.elements.overlay.width = Math.round(width * ratio)
		this.elements.overlay.height = Math.round(height * ratio)
	}

	private async toggleFullscreen(): Promise<void> {
		if (document.fullscreenElement) {
			await document.exitFullscreen()
			return
		}
		await this.elements.stage.requestFullscreen().catch(() => undefined)
	}

	private compactMode(): boolean {
		return this.elements.app.classList.contains('compact')
	}

	/**
	 * 紧凑模式只改可见性，不解绑事件、不销毁控件：断开后要原样恢复，
	 * 连接期间的远控选择项也得留着，不能因为手动展开一次就全重置。
	 */
	private setCompactMode(compact: boolean): void {
		const { app, panelToggle } = this.elements
		app.classList.toggle('compact', compact)
		panelToggle.textContent = compact ? '展开面板' : '收起面板'
		panelToggle.setAttribute('aria-expanded', String(!compact))
		panelToggle.title = compact ? '展开左侧设备栏和顶部控制条' : '收起左侧设备栏和顶部控制条'
		// 收起/展开会重排画面，canvas 的显示尺寸跟着变：触控板的 CSS→远端像素
		// 比例必须重算，否则手机首次连接（先开触控板、后收面板）增益会偏大。
		if (this.touchPointer) this.syncTouchBounds()
	}

	// --- 在线状态 -----------------------------------------------------------

	private startPolling(): void {
		this.stopPolling()
		this.pollTimer = window.setInterval(() => void this.refreshOnline(), POLL_INTERVAL_MS)
	}

	private stopPolling(): void {
		if (this.pollTimer !== null) {
			window.clearInterval(this.pollTimer)
			this.pollTimer = null
		}
	}

	/** 返回是否拿到新数据；失败就保留上一次的集合，别拿横幅骚扰用户。 */
	private async refreshOnline(): Promise<boolean> {
		if (this.phase !== 'idle') {
			return false
		}
		try {
			const result = await api<OnlineResponse>('/api/online')
			this.online = new Set(result.peers.map((peer) => peer.id))
			this.renderPeers()
			return true
		} catch {
			return false
		}
	}

	// --- 画面与输入 ---------------------------------------------------------

	private setBanner(text: string): void {
		this.elements.banner.textContent = text
		this.elements.banner.hidden = text.length === 0
	}

	private showHint(text: string | null): void {
		const hint = this.elements.stageHint
		if (text === null) {
			hint.hidden = true
			return
		}
		hint.textContent = text
		hint.hidden = false
	}

	/** 屏幕坐标 → 远端画面像素。 */
	private toRemote(event: MouseEvent): { x: number; y: number } {
		const rect = this.elements.canvas.getBoundingClientRect()
		const size = this.session?.remoteSize ?? { width: 0, height: 0 }
		const width = size.width || this.elements.canvas.width
		const height = size.height || this.elements.canvas.height
		return {
			x: ((event.clientX - rect.left) / rect.width) * width,
			y: ((event.clientY - rect.top) / rect.height) * height,
		}
	}

	private bindInput(): void {
		const canvas = this.elements.canvas

		canvas.addEventListener('contextmenu', (event) => event.preventDefault())

		canvas.addEventListener('mousemove', (event) => {
			if (this.touchPointer) return
			const point = this.toRemote(event)
			this.paintLocalCursor(event)
			this.queueMove(point.x, point.y, modifiersOf(event))
		})

		canvas.addEventListener('mousedown', (event) => {
			event.preventDefault()
			canvas.focus()
			if (this.touchPointer) return
			const point = this.toRemote(event)
			const button = event.button === 2
				? MouseButton.RIGHT
				: event.button === 1
					? MouseButton.WHEEL_UP
					: MouseButton.LEFT
			this.sendMouse(MouseKind.DOWN, point.x, point.y, button, modifiersOf(event))
		})

		canvas.addEventListener('mouseup', (event) => {
			if (this.touchPointer) return
			const point = this.toRemote(event)
			const button = event.button === 2
				? MouseButton.RIGHT
				: event.button === 1
					? MouseButton.WHEEL_UP
					: MouseButton.LEFT
			this.sendMouse(MouseKind.UP, point.x, point.y, button, modifiersOf(event))
		})

		canvas.addEventListener('wheel', (event) => {
			if (this.phase !== 'connected') return
			event.preventDefault()
			const point = this.touchPointer ? this.touchMouse.position : this.toRemote(event)
			try {
				this.session?.wheel(point.x, point.y, event.deltaY)
			} catch {
				/* 通道已断开。 */
			}
		}, { passive: false })

		this.bindTouch(canvas)
		this.bindTouch(byId('touch-move'))

		canvas.addEventListener('keydown', (event) => this.onKey(event, true))
		canvas.addEventListener('keyup', (event) => this.onKey(event, false))
		this.bindRemoteText()
		const release = () => this.releaseAllInput()
		canvas.addEventListener('blur', (event) => {
			// 触控板模式下拖动是显式锁定的：只有「松开」按钮或断开才释放。手机上
			// 点按钮时焦点会从画布移走（iOS 的 blur 还不带 relatedTarget），
			// 按失焦就放掉会变成「点了松开却又按下」。这里只补键盘松开。
			if (this.touchPointer) {
				this.releaseKeys()
				return
			}
			// 触控板按钮属于同一套输入面板：点“松开”时不能先 reset，
			// 否则随后的 toggleDrag 会把刚释放的左键重新按下。
			const next = event.relatedTarget
			if (next instanceof Node && this.elements.touchControls.contains(next)) {
				this.releaseKeys()
				return
			}
			release()
		})
		window.addEventListener('blur', release)
	}

	/**
	 * 失焦、切后台、断开前统一收口：补发按住键的松开、清空触点、释放拖动。
	 * 直接触控模式下按住的左键也要在这里补 `UP`，不能只清本地记录。
	 */
	private releaseAllInput(): void {
		this.releaseKeys()
		// 只有直接触控模式需要补左键松开：触控板模式下页面从不发 DOWN，
		// 锁定的拖动由 `touchMouse.reset()` 自己补，不能在这里重复发。
		if (!this.touchPointer && this.touchContacts.size > 0) {
			// 末点用 `lastPointer` 而不是 `touchMouse.position`：后者是触控板的相对
			// 坐标，直接模式下可能还停在初始化时的 (0, 0)。
			const point = this.lastPointer ?? this.touchMouse.position
			this.sendMouse(MouseKind.UP, point.x, point.y, MouseButton.LEFT)
		}
		this.touchContacts.clear()
		// 这一步会顺手把锁定的拖动也松开；必须在 `session` 还活着时做。
		this.touchMouse.reset()
		this.syncTouchDrag()
		this.syncTouchFeedback()
	}

	/**
	 * 只补发按键松开。焦点从画布移到触控面板的按钮上时用：那属于同一个输入
	 * 面板，不能整段 `releaseAllInput()`（会把刚锁定的拖动也放掉）。
	 */
	private releaseKeys(): void {
		const session = this.session
		if (this.phase === 'connected' && session) {
			for (const key of this.pressedKeys.values()) {
				try {
					session.key(message.KeyEvent.create({ ...key, down: false, press: false, modifiers: [] }))
				} catch {
					/* 通道已断开。 */
				}
			}
		}
		this.pressedKeys.clear()
	}

	/**
	 * 触摸输入。手机浏览器不保证合成鼠标事件，而且合成长按/拖动没法表达，
	 * 所以自己接管：
	 * - 直接模式：手指点哪儿就在哪儿按下，抬起在抬起的位置松。
	 * - 触控板模式：手指只做相对移动，轻点算左键，双指滚动，右键由按钮发。
	 *
	 * `preventDefault` 同时抑制页面的滚动、缩放和后续合成鼠标事件，避免一次点两下。
	 */
	private bindTouch(surface: HTMLElement): void {
		const canvas = this.elements.canvas
		const active = this.touchContacts

		const local = (touch: Touch) => {
			const rect = canvas.getBoundingClientRect()
			return { x: touch.clientX - rect.left, y: touch.clientY - rect.top }
		}

		surface.addEventListener('touchstart', (event) => {
			if (this.phase !== 'connected') return
			event.preventDefault()
			canvas.focus()
			// 以浏览器当前的触点全集为准：切后台回来时可能只补发部分 touchend，
			// 只靠 `Map` 增量会一直以为还有手指按着，后续手势全被当成多指。
			const live = new Set(Array.from(event.touches).map((touch) => touch.identifier))
			for (const id of Array.from(active.keys())) {
				if (live.has(id)) continue
				active.delete(id)
				// 页面恢复后浏览器可能已经丢了 touchend；core 也必须同步丢掉旧触点，
				// 否则下一次 tap 仍会和幽灵手指组成双指手势。
				if (this.touchPointer) this.touchMouse.end(id, event.timeStamp, true)
			}
			for (const touch of Array.from(event.changedTouches)) {
				const point = local(touch)
				active.set(touch.identifier, point)
				if (this.touchPointer) {
					// 第一根手指按下光标；第二根手指只累计滚动，不挪光标。
					this.touchMouse.start(touch.identifier, point.x, point.y, event.timeStamp)
					continue
				}
				if (active.size === 1) {
					const remote = this.toRemotePoint(point)
					this.sendMouse(MouseKind.MOVE, remote.x, remote.y, 0)
					this.sendMouse(MouseKind.DOWN, remote.x, remote.y, MouseButton.LEFT)
					this.cursor?.moveTo(point.x, point.y)
				}
			}
			this.syncTouchFeedback()
		}, { passive: false })

		surface.addEventListener('touchmove', (event) => {
			if (this.phase !== 'connected') return
			event.preventDefault()
			for (const touch of Array.from(event.changedTouches)) {
				const point = local(touch)
				if (!active.has(touch.identifier)) continue
				active.set(touch.identifier, point)
				if (this.touchPointer) {
					this.touchMouse.move(touch.identifier, point.x, point.y)
					continue
				}
				if (active.size !== 1) continue
				const remote = this.toRemotePoint(point)
				this.sendMouse(MouseKind.MOVE, remote.x, remote.y, 0)
				this.cursor?.moveTo(point.x, point.y)
			}
			if (this.touchPointer) this.placeTouchPointer()
		}, { passive: false })

		const end = (event: TouchEvent) => {
			if (this.phase !== 'connected') {
				active.clear()
				this.syncTouchFeedback()
				return
			}
			if (event.cancelable) event.preventDefault()
			for (const touch of Array.from(event.changedTouches)) {
				if (!active.has(touch.identifier)) continue
				const point = local(touch)
				active.delete(touch.identifier)
				if (this.touchPointer) {
					// 浏览器会合并末尾的 touchmove，抬手位置可能比最后一次 move 新。
					// 非 cancelled 先补一次，保证 tap 的位移判定看到真实终点；
					// cancelled 不补，避免在取消手势上再产出一档滚动。
					if (event.type !== 'touchcancel') {
						this.touchMouse.move(touch.identifier, point.x, point.y)
					}
					this.touchMouse.end(touch.identifier, event.timeStamp, event.type === 'touchcancel')
					continue
				}
				// 多指直接模式下不猜意图：只松开最初按下的左键。
				if (active.size > 0) continue
				const remote = this.toRemotePoint(point)
				this.sendMouse(MouseKind.UP, remote.x, remote.y, MouseButton.LEFT)
			}
			if (this.touchPointer) {
				this.placeTouchPointer()
				this.syncTouchDrag()
			}
			this.syncTouchFeedback()
		}
		surface.addEventListener('touchend', end, { passive: false })
		surface.addEventListener('touchcancel', end, { passive: false })
	}

	private toRemotePoint(point: { x: number; y: number }): { x: number; y: number } {
		const rect = this.elements.canvas.getBoundingClientRect()
		const size = this.remoteSize()
		if (!rect.width || !rect.height) return { x: 0, y: 0 }
		// 远端坐标是 0..width-1，取 width 会点到最后一列的边界外。
		const maxX = Math.max(0, size.width - 1)
		const maxY = Math.max(0, size.height - 1)
		return {
			x: Math.min(maxX, Math.max(0, (point.x / rect.width) * size.width)),
			y: Math.min(maxY, Math.max(0, (point.y / rect.height) * size.height)),
		}
	}

	/** 直接模式的本地光标提示：颜色由 `CursorPainter` 决定，这里只挪位置。 */
	private paintLocalCursor(event: MouseEvent): void {
		const rect = this.elements.canvas.getBoundingClientRect()
		this.cursor?.moveTo(event.clientX - rect.left, event.clientY - rect.top)
	}

	/** 鼠标移动一帧发一次：`mousemove` 一秒能来几百条，全发会把上行塞满。 */
	private queueMove(x: number, y: number, modifiers: message.ControlKey[]): void {
		const session = this.session
		if (!session) return
		this.lastPointer = { x, y }
		this.pendingMove = { x, y }
		if (this.moveScheduled) return
		this.moveScheduled = true
		requestAnimationFrame(() => {
			this.moveScheduled = false
			const pending = this.pendingMove
			if (!pending || this.session !== session || this.phase !== 'connected') return
			try {
				session.mouse(MouseKind.MOVE, pending.x, pending.y, 0, modifiers)
			} catch {
				/* 通道已断开。 */
			}
		})
	}

	/**
	 * 手机软键盘的文字入口。canvas 不是可编辑元素，移动端浏览器不会为它弹键盘；
	 * 必须用一个隐藏但可聚焦的 input 承接软键盘，再把文本送进协议。
	 *
	 * - 可打印文本走 `seq`（Legacy 模式），这是 RustDesk 被控端 process_seq 的路径，
	 *   支持中文/emoji/任意 Unicode；`chr` 是扫描码语义，承载不了这些字符。
	 * - 退格/回车/方向键等功能键仍走 onKey 的 ControlKey 分支。
	 * - 中文输入法组字期间（composition）跳过 input，只在 compositionend 提交一次，
	 *   否则会把未成词的拼音逐字母发给远端。
	 */
	private bindRemoteText(): void {
		const input = this.elements.remoteText
		let composing = false

		const sendText = (text: string): void => {
			const session = this.session
			if (!text || !session || this.phase !== 'connected') return
			session.key(message.KeyEvent.create({
				down: true,
				press: true,
				union: { oneofKind: 'seq', seq: text },
				modifiers: [],
				mode: message.KeyboardMode.Legacy,
			}))
		}

		input.addEventListener('compositionstart', () => { composing = true })
		input.addEventListener('compositionend', () => {
			composing = false
			// input 事件里跳过了组字过程，这里提交最终成词文本。
			sendText(input.value)
			input.value = ''
		})
		input.addEventListener('input', () => {
			if (composing) return
			const value = input.value
			// 每次发完就清空，value 就是本次新增的文本；避免重复发送。
			sendText(value)
			input.value = ''
		})

		// 功能键（退格/回车/方向键/Esc）在软键盘上也会产生 keydown，交给原来的
		// ControlKey 映射处理。可打印字符不用 keydown，避免和 input 双发。
		input.addEventListener('keydown', (event) => {
			if (event.isComposing || [...event.key].length !== 1) {
				this.onKey(event, true)
			}
		})
		input.addEventListener('keyup', (event) => {
			if (event.isComposing || [...event.key].length !== 1) {
				this.onKey(event, false)
			}
		})
	}

	private onKey(event: KeyboardEvent, down: boolean): void {
		// 浏览器自己要用这几个组合键，抢过来会把用户锁死在页面里。
		if ((event.ctrlKey || event.metaKey) && ['r', 't', 'w', 'n'].includes(event.key.toLowerCase())) {
			return
		}
		const session = this.session
		if (!session || this.phase !== 'connected' || event.isComposing) return
		event.preventDefault()
		const control = CONTROL_KEYS[event.code] ?? NUMPAD[event.code]
		if (control !== undefined && control !== message.ControlKey.Unknown) {
			const key = message.KeyEvent.create({
				down, press: false, union: { oneofKind: 'controlKey', controlKey: control },
				modifiers: modifiersOf(event), mode: message.KeyboardMode.Legacy,
			})
			if (down) this.pressedKeys.set(event.code, key)
			else this.pressedKeys.delete(event.code)
			session.key(key)
			return
		}
		if (!down || [...event.key].length !== 1) return
		// Map.chr 代表平台扫描码，不是 Unicode。网页没有平台扫描码，必须用 Legacy。
		session.key(message.KeyEvent.create({
			down: true, press: true, union: { oneofKind: 'chr', chr: event.key.codePointAt(0) ?? 0 },
			modifiers: modifiersOf(event), mode: message.KeyboardMode.Legacy,
		}))
	}
}

/** 收藏优先，再按显示名排——和 `src/ui.ts` 的「可访问的设备」一致。 */
function comparePeers(left: PeerDto, right: PeerDto): number {
	if (left.favorite !== right.favorite) {
		return left.favorite ? -1 : 1
	}
	return (left.alias || left.peerId).localeCompare(right.alias || right.peerId)
}

new App().start()
