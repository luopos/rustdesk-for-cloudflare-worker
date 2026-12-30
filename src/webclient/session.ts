/**
 * 浏览器里的 RustDesk 会话。
 *
 * 整条链路（全部按 1.5.3 的真实行为对齐）：
 *
 * 1. 优先通过 WSS 交换 WebRTC SDP / ICE，画面和输入走 DataChannel。
 *    浏览器不支持 WebRTC、对端未应答或 ICE 失败时，重新申请强制中继。
 * 2. hbbs 回 `RelayResponse{uuid, relay_server, pk}`，同时给被控端推
 *    `RequestRelay{secure:true}`，被控端自己去连中继。
 * 3. 我们连 `wss://host/ws/relay`，发 `RequestRelay{uuid, licence_key}`，
 *    hbbr 按 uuid 把两条 socket 配对，之后透传字节。
 * 4. 被控端先发 `Message.signed_id` → 我们验签拿到它的 box 公钥 →
 *    回 `Message.public_key` → 之后整条连接 secretbox 加密。
 * 5. 收 `Message.hash{salt, challenge}` → 算两次 SHA-256 →
 *    发 `Message.login_request{password}` → 收 `login_response`。
 * 6. 收 `peer_info` / `video_frame` / `cursor_data`，发 `mouse_event` / `key_event`。
 *
 * 中继 socket 全程只装一个 `FrameQueue`：握手、登录、事件循环都从同一个队列取。
 * 每阶段各建一个队列会在阶段切换的空档丢帧——`await` 之间到达的帧没人接。
 */
import * as message from '../message'
import * as rendezvous from '../rendezvous'
import {
	createSymmetricKeyMsg,
	ed25519PublicKey,
	FrameCipher,
	initCrypto,
	randomBytes,
	verifySigned,
} from './crypto'
import { passwordProof } from './password'
import { PATH_UNKNOWN, WebRtcTransport, resolvePeerConnection, verifyDtlsFingerprint } from './webrtc'
import { shortcutUnavailableReason, shortcutEvents, resolutionChoices, resolutionRequest, switchDisplayRequest, qualityRequest } from './controls'

/** 报给对端的版本号。只影响它选编码器，不影响协议本身。 */
const CLIENT_VERSION = '1.5.3'
const CONNECT_TIMEOUT_MS = 15_000
const HANDSHAKE_TIMEOUT_MS = 20_000
const LOGIN_TIMEOUT_MS = 25_000
const DIRECT_TIMEOUT_MS = 25_000
// 留出大关键帧的余量，但不能让未消费的信令/画面无限占用浏览器内存。
const MAX_QUEUED_FRAMES = 256
const MAX_QUEUED_BYTES = 32 * 1024 * 1024
const MAX_SOCKET_BUFFERED_BYTES = 4 * 1024 * 1024

export interface TransportInfo {
	path: string
	fallbackReason?: string
	/** 实测指标，仅 WebRTC 直连时有：RTT 与接收速率。 */
	detail?: string
}

interface RelayInfo {
	uuid: string
	relayServer: string
	socketAddr: Uint8Array
	peerSignKey: Uint8Array
}

export type SessionStatus =
	| 'connecting'
	| 'direct'
	| 'relay'
	| 'handshake'
	| 'login'
	| 'connected'
	| 'closed'

export interface SessionEvents {
	onStatus(status: SessionStatus, detail: string): void
	onPeerInfo(info: message.PeerInfo): void
	onVideoFrame(frame: message.VideoFrame): void
	onCursor(data: message.CursorData): void
	onClipboard(text: string): void
	onClosed(reason: string): void
	/** 只有实际数据通道建立后报告；不把信令应答当作 P2P。 */
	onTransport?(info: TransportInfo): void
	onNotice?(text: string): void
}

export interface ConnectOptions {
	/** 目标设备 ID。 */
	id: string
	/** 设备密码；空串表示走「接受端确认」模式。 */
	password: string
	/** hbbs 的 Ed25519 公钥（base64），同时用作 relay 的 licence_key。 */
	serverKey: string
	/** 控制台同源 origin，例如 `https://rd.example.com`。 */
	origin: string
	/** 诊断时可显式禁用直连，默认尝试 WebRTC。 */
	preferDirect?: boolean
}

function wsUrl(origin: string, path: string): string {
	return `${origin.replace(/^http/, 'ws')}${path}`
}

/** 把 socket 读成一条条二进制帧；超限只能终止通道，不能丢帧后继续使用密文序号。 */
class FrameQueue {
	private readonly frames: Uint8Array[] = []
	private readonly waiters: ((frame: Uint8Array | null) => void)[] = []
	private queuedBytes = 0
	private failure: Error | null = null

	constructor(private readonly onOverflow: (error: Error) => void) {}

	get failed(): boolean {
		return this.failure !== null
	}

	push(frame: Uint8Array): void {
		if (this.failure) return
		// 单帧也受字节上限约束，即使此时有消费者正在等待。
		if (frame.byteLength > MAX_QUEUED_BYTES || (!this.waiters.length && (
			this.frames.length >= MAX_QUEUED_FRAMES || this.queuedBytes + frame.byteLength > MAX_QUEUED_BYTES
		))) {
			const error = new Error('接收队列积压超过限制（256 帧 / 32 MiB），已关闭连接')
			this.fail(error)
			this.onOverflow(error)
			return
		}
		const waiter = this.waiters.shift()
		if (waiter) {
			waiter(frame)
			return
		}
		this.frames.push(frame)
		this.queuedBytes += frame.byteLength
	}

	fail(error: Error): void {
		if (this.failure) return
		this.failure = error
		this.frames.length = 0
		this.queuedBytes = 0
		for (const waiter of this.waiters.splice(0)) {
			waiter(null)
		}
	}

	async next(timeoutMs: number, label: string): Promise<Uint8Array> {
		if (this.failure) {
			throw this.failure
		}
		const queued = this.frames.shift()
		if (queued) {
			this.queuedBytes -= queued.byteLength
			return queued
		}
		const frame = await new Promise<Uint8Array>((resolve, reject) => {
			const receive = (frame: Uint8Array | null) => {
				clearTimeout(timer)
				if (frame) resolve(frame)
				else reject(this.failure ?? new Error(`${label} 被中断`))
			}
			const timer = setTimeout(() => {
				const index = this.waiters.indexOf(receive)
				if (index >= 0) this.waiters.splice(index, 1)
				reject(new Error(`${label} 超时（${Math.round(timeoutMs / 1000)}s）`))
			}, timeoutMs)
			this.waiters.push(receive)
		})
		// waiter 刚被满足、消费者尚未恢复时也可能溢出/断线，不能再 dispatch 旧帧。
		if (this.failure) throw this.failure
		return frame
	}
}

function closeSocket(socket: WebSocket): void {
	socket.onopen = null
	socket.onmessage = null
	socket.onclose = null
	socket.onerror = null
	socket.close()
}

/** WebSocket 没有发送背压；调用方必须将失败视为终止，不能丢密文后重用序号。 */
function sendSocket(socket: WebSocket, bytes: Uint8Array): void {
	if (socket.bufferedAmount + bytes.byteLength > MAX_SOCKET_BUFFERED_BYTES) {
		throw new Error('WebSocket 发送积压超过限制（4 MiB），已关闭连接')
	}
	socket.send(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)
}

function openSocket(url: string, timeoutMs: number): Promise<WebSocket> {
	return new Promise((resolve, reject) => {
		let settled = false
		const socket = new WebSocket(url)
		socket.binaryType = 'arraybuffer'
		const timer = setTimeout(() => {
			if (settled) return
			settled = true
			socket.close()
			reject(new Error(`连接 ${url} 超时`))
		}, timeoutMs)

		socket.onopen = () => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			resolve(socket)
		}
		socket.onerror = () => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			reject(new Error(`连接 ${url} 失败`))
		}
	})
}

export class WebSession {
	private wsId: WebSocket | null = null
	private wsRelay: WebSocket | null = null
	private relayQueue: FrameQueue | null = null
	private signalQueue: FrameQueue | null = null
	private cipher: FrameCipher | null = null
	private closed = false
	private rtc: WebRtcTransport | null = null
	private pathTimer: ReturnType<typeof setInterval> | null = null
	private lastSample: { at: number; bytes: number } | null = null
	private transportInfo: TransportInfo = { path: '尚未建立数据通道' }
	private peerWidth = 0
	private peerHeight = 0
	private peerInfo: message.PeerInfo | null = null
	private authenticated = false
	private keyboardAllowed = true
	private displayPending: number | null = null
	private displayTimer: ReturnType<typeof setTimeout> | null = null
	private resolutionTimer: ReturnType<typeof setTimeout> | null = null
	private requestedResolution: { display: number; width: number; height: number } | null = null
	/** 本次会话是否落在中继上；只影响起步的编码档位，不影响协议。 */
	private relayMode = false

	constructor(
		private readonly options: ConnectOptions,
		private readonly events: SessionEvents,
	) {}

	get targetId(): string {
		return this.options.id
	}

	/** 目标机的当前分辨率，输入事件按它归一化。 */
	get remoteSize(): { width: number; height: number } {
		return { width: this.peerWidth, height: this.peerHeight }
	}

	async connect(): Promise<void> {
		try {
			await initCrypto()
			this.assertActive()
			const serverKey = ed25519PublicKey(this.options.serverKey)
			let fallbackReason = ''
			let direct = false
			if (this.options.preferDirect !== false && resolvePeerConnection()) {
				try {
					await this.openDirect(serverKey)
					direct = true
				} catch (error) {
					this.assertActive()
					fallbackReason = error instanceof Error ? error.message : 'WebRTC 直连失败'
					this.resetTransport()
				}
			} else {
				fallbackReason = this.options.preferDirect === false
					? '已选择仅中继'
					// 浏览器没给 WebRTC 接口（应用内嵌 WebView 常见）。这跟被控端
					// 支不支持是两件事：本地 RustDesk 走的是自己的 UDP 打洞，
					// 完全不经过这个接口。
					: '浏览器未提供 WebRTC 接口，换 Chrome/Edge 打开可直连'
			}
			if (!direct) {
				this.events.onStatus('relay', `直连未建立，正在回退中继：${fallbackReason}`)
				const relay = await this.requestRelay(serverKey)
				await this.openRelaySocket(relay)
				await this.handshake(relay.peerSignKey)
				this.reportTransport({ path: 'WebSocket · CF中继', fallbackReason })
				// 中继实测只有个位数 Mbps、单向延迟几百毫秒，默认按「清晰」推 1080p
				// 必然卡成幻灯片。先用轻量档起步，用户想要画质可以在界面上调回去。
				this.relayMode = true
				this.events.onNotice?.('当前走 CF 中继：已按低画质 / 15 FPS 起步，画面会更流畅但更糊；想要清晰可在「画质 / 帧率」里手动调高。')
			}
			// 密码拒绝属于认证失败，绝不以换通道的方式重复尝试密码。
			await this.login()
			this.assertActive()
			if (direct) {
				void this.refreshPath()
				this.pathTimer = setInterval(() => void this.refreshPath(), 5000)
			}
			void this.eventLoop()
		} catch (error) {
			this.close()
			throw error
		}
	}

	get transport(): TransportInfo {
		return { ...this.transportInfo }
	}

	private assertActive(): void {
		if (this.closed) throw new Error('会话已关闭')
	}

	private reportTransport(info: TransportInfo): void {
		this.transportInfo = info
		this.events.onTransport?.({ ...info })
	}

	private async refreshPath(): Promise<void> {
		const rtc = this.rtc
		if (!rtc || this.closed) return
		const [path, stats] = await Promise.all([rtc.describePath(), rtc.telemetry()])
		if (this.rtc !== rtc || this.closed) return
		const detail = this.describeTelemetry(stats)
		// 5 秒一次的刷新如果一时拿不到选中候选，别把已经确认过的「P2P直连」
		// 改回「路径待确认」——那会让用户以为直连掉了。
		if (path === PATH_UNKNOWN && this.transportInfo.path.startsWith('WebRTC · ') && this.transportInfo.path !== PATH_UNKNOWN) {
			// 路径保持上一次的结论，但指标照常更新。
			this.reportTransport({ ...this.transportInfo, detail })
			return
		}
		this.reportTransport({ path, detail })
	}

	/** RTT 直接显示；速率用两次采样的差值算，避免把累计字节当速率。 */
	private describeTelemetry(stats: { rttMs?: number; bytesReceived?: number }): string | undefined {
		const now = Date.now()
		let mbps: number | undefined
		if (stats.bytesReceived !== undefined) {
			const last = this.lastSample
			if (last && now > last.at) {
				const bits = Math.max(0, stats.bytesReceived - last.bytes) * 8
				mbps = bits / ((now - last.at) / 1000) / 1_000_000
			}
			this.lastSample = { at: now, bytes: stats.bytesReceived }
		}
		const parts: string[] = []
		if (stats.rttMs !== undefined) parts.push(`${stats.rttMs}ms`)
		if (mbps !== undefined) parts.push(`${mbps.toFixed(1)}Mbps`)
		return parts.length ? parts.join(' · ') : undefined
	}

	private resetTransport(): void {
		if (this.pathTimer !== null) clearInterval(this.pathTimer)
		this.pathTimer = null
		// 先让队列进入终态，再关闭 producer；迟到的帧不能重新持有数据或推进密文序号。
		const error = new Error('连接通道已关闭')
		this.relayQueue?.fail(error)
		this.signalQueue?.fail(error)
		this.relayQueue = null
		this.signalQueue = null
		this.rtc?.close()
		this.rtc = null
		if (this.wsId) closeSocket(this.wsId)
		if (this.wsRelay) closeSocket(this.wsRelay)
		this.wsId = null
		this.wsRelay = null
		this.cipher = null
	}

	close(): void {
		if (this.closed) {
			return
		}
		this.closed = true
		this.authenticated = false
		if (this.displayTimer) clearTimeout(this.displayTimer)
		if (this.resolutionTimer) clearTimeout(this.resolutionTimer)
		this.resetTransport()
	}

	/** WSS 仅做 SDP/ICE 撮合，成功后的逻辑帧不经过 Worker。 */
	private async openDirect(serverKey: Uint8Array): Promise<void> {
		let stage = '创建offer'
		const setStage = (next: string) => {
			stage = next
			this.events.onStatus('direct', `WebRTC：${stage}（失败自动中继）`)
		}
		setStage(stage)
		let signalSocket: WebSocket | undefined
		let transportFailure: Error | null = null
		const failTransport = (error: Error): void => {
			dataQueue.fail(error)
			signalQueue.fail(error)
			// 即使之前已失败，也要清掉随后才完成 openSocket 的迟到 socket。
			if (signalSocket) closeSocket(signalSocket)
			if (transportFailure) return
			transportFailure = error
			rtc.close()
		}
		const dataQueue = new FrameQueue(failTransport)
		const signalQueue = new FrameQueue(failTransport)
		this.relayQueue = dataQueue
		this.signalQueue = signalQueue
		const rtc = new WebRtcTransport(frame => dataQueue.push(frame), failTransport)
		this.rtc = rtc
		const deadline = Date.now() + DIRECT_TIMEOUT_MS
		const timer = setTimeout(() => {
			failTransport(new Error(`WebRTC 直连协商超时（${stage}，对端可能不支持或网络阻断）`))
		}, DIRECT_TIMEOUT_MS)
		try {
			const offer = await rtc.createOffer()
			this.assertActive()
			if (transportFailure) throw transportFailure
			setStage('连接信令')
			const socket = await openSocket(wsUrl(this.options.origin, '/ws/id'), Math.max(1, deadline - Date.now()))
			signalSocket = socket
			this.assertActive()
			if (transportFailure) throw transportFailure
			this.wsId = socket
			socket.onmessage = event => {
				if (this.closed || signalQueue.failed || !(event.data instanceof ArrayBuffer) || !event.data.byteLength) return
				try {
					const packet = rendezvous.RendezvousMessage.fromBinary(new Uint8Array(event.data))
					if (packet.union.oneofKind === 'iceCandidate') {
						if (packet.union.iceCandidate.sessionKey === offer.sessionKey) {
							void rtc.addCandidate(packet.union.iceCandidate.candidate).catch(error => {
								failTransport(error instanceof Error ? error : new Error('ICE candidate 无效'))
							})
						}
					} else signalQueue.push(new Uint8Array(event.data))
				} catch {
					failTransport(new Error('WebRTC 信令格式无效'))
				}
			}
			socket.onclose = () => signalQueue.fail(new Error('WebRTC 信令连接断开'))
			socket.onerror = () => failTransport(new Error('WebRTC 信令连接错误'))
			setStage('等待SDP应答')
			sendSocket(socket, rendezvous.RendezvousMessage.toBinary(rendezvous.RendezvousMessage.create({ union: {
				oneofKind: 'punchHoleRequest', punchHoleRequest: rendezvous.PunchHoleRequest.create({
					id: this.options.id, licenceKey: this.options.serverKey,
					forceRelay: false, connType: rendezvous.ConnType.DEFAULT_CONN,
					natType: rendezvous.NatType.UNKNOWN_NAT, version: CLIENT_VERSION,
					webrtcSdpOffer: offer.endpoint,
				}),
			} })))
			rtc.setLocalCandidateHandler(candidate => {
				if (this.closed || signalQueue.failed || socket.readyState !== WebSocket.OPEN) return
				try {
					sendSocket(socket, rendezvous.RendezvousMessage.toBinary(rendezvous.RendezvousMessage.create({ union: {
						oneofKind: 'iceCandidate', iceCandidate: rendezvous.IceCandidate.create({
							id: this.options.id, sessionKey: offer.sessionKey, candidate,
						}),
					} })))
				} catch (error) {
					failTransport(error instanceof Error ? error : new Error(String(error)))
				}
			})
			for (;;) {
				const packet = rendezvous.RendezvousMessage.fromBinary(await signalQueue.next(Math.max(1, deadline - Date.now()), '等待 WebRTC 应答'))
				let answer = ''
				let signedPk = new Uint8Array(0)
				if (packet.union.oneofKind === 'punchHoleResponse') {
					const response = packet.union.punchHoleResponse
					if (response.failure || response.otherFailure) throw new Error(describePunchFailure(response.failure, response.otherFailure))
					answer = response.webrtcSdpAnswer
					signedPk = response.pk
				} else if (packet.union.oneofKind === 'relayResponse') {
					const response = packet.union.relayResponse
					answer = response.webrtcSdpAnswer
					signedPk = response.union.oneofKind === 'pk' ? response.union.pk : new Uint8Array(0)
				} else continue
				if (!answer) throw new Error('对端未提供 WebRTC 应答（客户端版本或配置不支持）')
				setStage('应用SDP')
				const peerSignKey = this.verifyPeerKey(signedPk, serverKey)
				await rtc.applyAnswer(answer)
				setStage('等待ICE数据通道')
				await rtc.waitOpen(Math.max(1, deadline - Date.now()))
				this.assertActive()
				setStage('验证身份')
				await this.handshake(peerSignKey, rtc, Math.max(1, deadline - Date.now()))
				this.reportTransport({ path: await rtc.describePath() })
				return
			}
		} catch (error) {
			// 包括中途取消时尚未来得及交给 this.wsId 的 socket。
			failTransport(error instanceof Error ? error : new Error(String(error)))
			throw new Error(`WebRTC [${stage}]：${error instanceof Error ? error.message : String(error)}`)
		} finally {
			clearTimeout(timer)
		}
	}

	private verifyPeerKey(signedPk: Uint8Array, serverKey: Uint8Array): Uint8Array {
		if (!signedPk.length) throw new Error('对端未提供可信身份公钥')
		const idPk = rendezvous.IdPk.fromBinary(verifySigned(signedPk, serverKey))
		if (idPk.id !== this.options.id || idPk.pk.length !== 32) throw new Error('ID 服务器返回的身份和目标不一致')
		return idPk.pk
	}

	// --- 1. 找中继 ---------------------------------------------------------

	private async requestRelay(serverKey: Uint8Array): Promise<{
		uuid: string
		relayServer: string
		socketAddr: Uint8Array
		peerSignKey: Uint8Array
	}> {
		this.events.onStatus('connecting', '正在向 ID 服务器申请中继')
		const socket = await openSocket(wsUrl(this.options.origin, '/ws/id'), CONNECT_TIMEOUT_MS)
		this.wsId = socket
		const stop = (error: Error): void => {
			queue.fail(error)
			closeSocket(socket)
		}
		const queue = new FrameQueue(stop)
		this.signalQueue = queue
		socket.onmessage = (event: MessageEvent) => {
			if (!this.closed && !queue.failed && event.data instanceof ArrayBuffer && event.data.byteLength > 0) {
				queue.push(new Uint8Array(event.data))
			}
		}
		socket.onclose = () => stop(new Error('ID 服务器断开了连接'))
		socket.onerror = () => stop(new Error('ID 服务器连接错误'))

		try {
			this.assertActive()
			sendSocket(socket, rendezvous.RendezvousMessage.toBinary(rendezvous.RendezvousMessage.create({
				union: {
					oneofKind: 'punchHoleRequest',
					punchHoleRequest: rendezvous.PunchHoleRequest.create({
						id: this.options.id,
						licenceKey: this.options.serverKey,
						// 浏览器只能走中继：没有 UDP，也没有真实源端口。
						forceRelay: true,
						connType: rendezvous.ConnType.DEFAULT_CONN,
						natType: rendezvous.NatType.UNKNOWN_NAT,
						version: CLIENT_VERSION,
					}),
				},
			})))

			const deadline = Date.now() + CONNECT_TIMEOUT_MS
			for (;;) {
				const remaining = deadline - Date.now()
				if (remaining <= 0) {
					throw new Error('向 ID 服务器申请中继超时')
				}
				const frame = await queue.next(remaining, '申请中继')
				const msg = rendezvous.RendezvousMessage.fromBinary(frame)

				if (msg.union?.oneofKind === 'relayResponse') {
					const res = msg.union.relayResponse
					if (!res.uuid) {
						throw new Error('中继服务器没有分配 uuid')
					}
					const pk = res.union?.oneofKind === 'pk' ? res.union.pk : new Uint8Array(0)
					if (pk.length === 0) {
						throw new Error('对端没有配置密钥，无法建立加密会话')
					}
					// `pk` 是 hbbs 用自己的私钥签过的 IdPk，里面装着被控端的签名公钥。
					const idPk = rendezvous.IdPk.fromBinary(verifySigned(pk, serverKey))
					if (idPk.id && idPk.id !== this.options.id) {
						throw new Error('ID 服务器返回的身份和目标不一致')
					}
					return {
						uuid: res.uuid,
						relayServer: res.relayServer,
						socketAddr: res.socketAddr,
						peerSignKey: idPk.pk,
					}
				}

				if (msg.union?.oneofKind === 'punchHoleResponse') {
					// 走 force_relay 时正常只会拿到 RelayResponse，收到 PunchHoleResponse
					// 就一定是拒绝，没有「成功」这种可能。
					const res = msg.union.punchHoleResponse
					throw new Error(describePunchFailure(res.failure, res.otherFailure))
				}
			}
		} finally {
			stop(new Error('中继申请已结束'))
			if (this.signalQueue === queue) this.signalQueue = null
			if (this.wsId === socket) this.wsId = null
		}
	}

	// --- 2. 连中继 ---------------------------------------------------------

	private async openRelaySocket(relay: {
		uuid: string
		relayServer: string
		socketAddr: Uint8Array
	}): Promise<void> {
		const socket = await openSocket(wsUrl(this.options.origin, '/ws/relay'), CONNECT_TIMEOUT_MS)
		this.wsRelay = socket

		const stop = (error: Error): void => {
			queue.fail(error)
			closeSocket(socket)
		}
		const queue = new FrameQueue(stop)
		this.relayQueue = queue
		// 握手阶段是明文，`this.cipher` 一装上同一个 pump 就自动开始解密。
		socket.onmessage = (event: MessageEvent) => {
			if (this.closed || queue.failed || !(event.data instanceof ArrayBuffer) || event.data.byteLength === 0) {
				return
			}
			const raw = new Uint8Array(event.data)
			try {
				queue.push(this.cipher ? this.cipher.open(raw) : raw)
			} catch (error) {
				stop(error instanceof Error ? error : new Error(String(error)))
			}
		}
		socket.onclose = () => stop(new Error('中继连接被对端关闭'))
		socket.onerror = () => stop(new Error('中继连接错误'))

		try {
			this.assertActive()
			sendSocket(socket, rendezvous.RendezvousMessage.toBinary(rendezvous.RendezvousMessage.create({
				union: {
					oneofKind: 'requestRelay',
					requestRelay: rendezvous.RequestRelay.create({
						id: this.options.id,
						uuid: relay.uuid,
						socketAddr: relay.socketAddr,
						relayServer: relay.relayServer,
						licenceKey: this.options.serverKey,
						secure: true,
					}),
				},
			})))
		} catch (error) {
			stop(error instanceof Error ? error : new Error(String(error)))
			throw error
		}
	}

	// --- 3. 密钥交换 -------------------------------------------------------

	private async handshake(peerSignKey: Uint8Array, rtc?: WebRtcTransport, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<void> {
		this.events.onStatus('handshake', rtc ? '正在验证 WebRTC 对端身份和 DTLS 指纹' : '正在和对端交换密钥')
		const queue = this.requireQueue()
		const first = message.Message.fromBinary(await queue.next(timeoutMs, '等待对端身份'))
		if (first.union?.oneofKind !== 'signedId') {
			throw new Error('对端没有发身份信息')
		}

		const idPk = rendezvous.IdPk.fromBinary(verifySigned(first.union.signedId.id, peerSignKey))
		if (idPk.id !== this.options.id) {
			throw new Error('对端身份校验失败：ID 不匹配')
		}
		if (rtc) verifyDtlsFingerprint(idPk.dtlsFingerprint, rtc.remoteFingerprint)
		if (idPk.pk.length !== 32) {
			throw new Error('对端公钥长度不对')
		}

		const kx = createSymmetricKeyMsg(idPk.pk)
		this.sendRaw(message.Message.toBinary(message.Message.create({
			union: {
				oneofKind: 'publicKey',
				publicKey: message.PublicKey.create({
					asymmetricValue: kx.ourPk,
					symmetricValue: kx.sealedKey,
					// 0 = 单密钥双向。对端 advertise 1，但 0 也被接受，
					// 省掉 blake2b 派生这一步。
					kxVersion: 0,
				}),
			},
		})))
		// 原生 WebRTCStream::set_key 不启用 secretbox，DTLS 已提供加密。
		// 再套 secretbox 会让对端把密文当 protobuf，导致登录黑屏。
		this.cipher = rtc ? null : new FrameCipher(kx.key)
	}

	// --- 4. 登录 -----------------------------------------------------------

	private async login(): Promise<void> {
		this.events.onStatus('login', '正在验证密码')
		const queue = this.requireQueue()
		const deadline = Date.now() + LOGIN_TIMEOUT_MS

		// 先等设备的挑战。`Message.hash` 在 `login_response` 之前到，而且每次连接
		// 都不一样；照着自己的密码算死值是过不了校验的。
		//
		// 空密码不走这一步：它表示「请对端人工点接受」，原协议直接发空字节。
		// 设备没设永久密码时也未必会下发 `hash`，在这里干等只会白等到超时。
		let proof: Uint8Array
		if (this.options.password === '') {
			proof = new Uint8Array(0)
		} else {
			const challenge = await this.awaitChallenge(queue, deadline)
			// `undefined` = 对端已经把 `peer_info` 推过来了，这条路已经通了。
			if (!challenge) {
				return
			}
			proof = await passwordProof(this.options.password, challenge)
		}

		this.send(message.Message.create({
			union: {
				oneofKind: 'loginRequest',
				loginRequest: message.LoginRequest.create({
					username: this.options.id,
					password: proof,
					myId: randomNumericId(),
					myName: '网页客户端',
					myPlatform: 'Web',
					version: CLIENT_VERSION,
					sessionId: BigInt(Date.now()),
					// 我们不做逐帧 ack，声明不需要，否则对端会等 ack 卡住码流。
					videoAckRequired: false,
					option: message.OptionMessage.create({
						// 中继带宽只有个位数 Mbps，起步就该是轻量档；直连给均衡档。
						imageQuality: this.relayMode ? message.ImageQuality.Low : message.ImageQuality.Balanced,
						// 0 表示用对端默认帧率；中继显式压到 15。
						customFps: this.relayMode ? 15 : 0,
						showRemoteCursor: message.OptionMessage_BoolOption.Yes,
						disableAudio: message.OptionMessage_BoolOption.Yes,
						disableClipboard: message.OptionMessage_BoolOption.No,
						supportedDecoding: message.SupportedDecoding.create({
							abilityVp8: 10,
							abilityVp9: 10,
							abilityAv1: 0,
							abilityH264: 0,
							// 首选 VP8：WebCodecs 里它只需要 `codec: 'vp8'`，
							// 没有 profile 串、没有 SPS/PPS、也没有空间分层，
							// 是兼容性最好的一条路。VP9 能力留着，改这一个字段
							// 就能切过去。
							prefer: message.SupportedDecoding_PreferCodec.VP8,
						}),
					}),
				}),
			},
		}))

		for (;;) {
			const remaining = deadline - Date.now()
			if (remaining <= 0) {
				// 走到这里通常是：对端没设密码，正在等人工点「接受」，而没人点。
				throw new Error('等待对端确认超时。对端没设固定密码时要有人在它那边点「接受」。')
			}
			const msg = message.Message.fromBinary(await queue.next(remaining, '等待登录结果'))
			const kind = msg.union?.oneofKind

			if (kind === 'loginResponse') {
				const res = msg.union.loginResponse
				if (res.union.oneofKind === 'error') {
					throw new Error(translateLoginError(res.union.error))
				}
				if (res.union.oneofKind === 'peerInfo') {
					this.handlePeerInfo(res.union.peerInfo)
					this.events.onStatus('connected', '已连接')
					return
				}
				continue
			}

			if (kind === 'peerInfo') {
				this.handlePeerInfo(msg.union.peerInfo)
				this.events.onStatus('connected', '已连接')
				return
			}

			// 对端可能在登录结果之前先推点别的，收下继续等。
			this.dispatch(msg)
		}
	}

	/**
	 * 等被控端的 `Message.hash`。
	 *
	 * 返回 `undefined` 表示对端已经推了 `peer_info`——没设密码也不需要确认，
	 * 这条路直接就通了，调用方不该再发登录请求。
	 *
	 * 挑战是**每次都新生成**的，拿上一次的重复用会被服务端拒；同样也不能
	 * 把 `salt` 缓存到设备记录里，因为换设备/改密码后盐值会变。
	 */
	private async awaitChallenge(
		queue: FrameQueue,
		deadline: number,
	): Promise<message.Hash | undefined> {
		for (;;) {
			const remaining = deadline - Date.now()
			if (remaining <= 0) {
				throw new Error(
					'等待设备认证挑战超时。设备可能没设永久密码，把密码留空再试。',
				)
			}
			const msg = message.Message.fromBinary(await queue.next(remaining, '等待设备认证挑战'))
			const kind = msg.union?.oneofKind

			if (kind === 'hash') {
				return msg.union.hash
			}
			if (kind === 'loginResponse') {
				const res = msg.union.loginResponse
				if (res.union.oneofKind === 'error') {
					throw new Error(translateLoginError(res.union.error))
				}
				if (res.union.oneofKind === 'peerInfo') {
					this.handlePeerInfo(res.union.peerInfo)
					this.events.onStatus('connected', '已连接')
					return undefined
				}
			}
			// 挑战之前对端可能先推点别的（test_delay 之类），收下继续等。
			this.dispatch(msg)
		}
	}

	// --- 5. 事件循环 -------------------------------------------------------
	private async eventLoop(): Promise<void> {
		const queue = this.relayQueue
		if (!queue) {
			return
		}
		try {
			for (;;) {
				const frame = await queue.next(24 * 60 * 60 * 1000, '会话')
				this.dispatch(message.Message.fromBinary(frame))
			}
		} catch (error) {
			if (!this.closed) {
				this.events.onClosed(error instanceof Error ? error.message : String(error))
			}
			this.close()
		}
	}

	private dispatch(msg: message.Message): void {
		const kind = msg.union?.oneofKind
		switch (kind) {
			case 'videoFrame':
				this.events.onVideoFrame(msg.union.videoFrame)
				break
			case 'peerInfo':
				this.handlePeerInfo(msg.union.peerInfo)
				break
			case 'cursorData':
				this.events.onCursor(msg.union.cursorData)
				break
			case 'misc': {
				const update = msg.union.misc.union
				if (update.oneofKind === 'switchDisplay') {
					const display = update.switchDisplay
					if (!this.peerInfo || display.width <= 0 || display.height <= 0 || !this.peerInfo.displays[display.display]) break
					this.peerInfo.currentDisplay = display.display
					Object.assign(this.peerInfo.displays[display.display], {
						x: display.x, y: display.y, width: display.width, height: display.height,
						cursorEmbedded: display.cursorEmbedded, originalResolution: display.originalResolution,
					})
					this.peerInfo.resolutions = display.resolutions
					this.peerWidth = display.width
					this.peerHeight = display.height
					this.displayPending = null
					if (this.displayTimer) clearTimeout(this.displayTimer)
					this.events.onPeerInfo(message.PeerInfo.clone(this.peerInfo))
					const wanted = this.requestedResolution
					if (wanted?.display === display.display && wanted.width === display.width && wanted.height === display.height) {
						if (this.resolutionTimer) clearTimeout(this.resolutionTimer)
						this.requestedResolution = null
						this.events.onNotice?.(`远端分辨率已确认：${display.width}×${display.height}`)
					} else this.events.onNotice?.(`当前显示器 ${display.display + 1}：${display.width}×${display.height}`)
				} else if (update.oneofKind === 'permissionInfo' && update.permissionInfo.permission === message.PermissionInfo_Permission.Keyboard) {
					this.keyboardAllowed = update.permissionInfo.enabled
					if (!this.keyboardAllowed) this.events.onNotice?.('被控端已关闭键鼠控制权限')
				} else if (update.oneofKind === 'closeReason') {
					throw new Error(update.closeReason || '对端关闭会话')
				}
				break
			}
			case 'clipboard':
				if (!msg.union.clipboard.compress) {
					this.events.onClipboard(new TextDecoder().decode(msg.union.clipboard.content))
				}
				break
			case 'testDelay':
				// 回一条同样的时间戳，让对端算得出 RTT。
				this.send(message.Message.create({
					union: {
						oneofKind: 'testDelay',
						testDelay: message.TestDelay.create({
							time: msg.union.testDelay.time,
							fromClient: false,
						}),
					},
				}))
				break
			default:
				break
		}
	}

	private handlePeerInfo(info: message.PeerInfo): void {
		const previous = this.peerInfo
		// 只有 displays 的显示服务更新不能覆盖登录时的完整 PeerInfo。带
		// platform/hostname/username 的完整 PeerInfo 仍以新消息为准。
		const fullUpdate = Boolean(info.platform || info.hostname || info.username)
		if (!previous || fullUpdate) {
			this.peerInfo = message.PeerInfo.clone(info)
		} else {
			const merged = message.PeerInfo.clone(previous)
			if (info.displays.length) {
				merged.displays = info.displays.map(display => message.DisplayInfo.clone(display))
				// current_display 由 switchDisplay 维护，显示更新不覆盖用户当前选中的屏幕。
				if (!merged.displays[merged.currentDisplay]) merged.currentDisplay = 0
			}
			if (info.resolutions?.resolutions.length) merged.resolutions = message.SupportedResolutions.clone(info.resolutions)
			if (info.platformAdditions) merged.platformAdditions = info.platformAdditions
			if (info.version) merged.version = info.version
			if (info.features) merged.features = message.Features.clone(info.features)
			if (info.encoding) merged.encoding = message.SupportedEncoding.clone(info.encoding)
			if (info.windowsSessions) merged.windowsSessions = message.WindowsSessions.clone(info.windowsSessions)
			this.peerInfo = merged
		}
		this.authenticated = true
		const current = this.peerInfo.displays[this.peerInfo.currentDisplay] ?? this.peerInfo.displays[0]
		if (current) {
			this.peerWidth = current.width
			this.peerHeight = current.height
		}
		this.events.onPeerInfo(message.PeerInfo.clone(this.peerInfo))
	}

	// --- 6. 发送 -----------------------------------------------------------

	private requireQueue(): FrameQueue {
		if (!this.relayQueue) {
			throw new Error('数据通道尚未建立')
		}
		return this.relayQueue
	}

	private requireRelay(): WebSocket {
		if (!this.wsRelay || this.wsRelay.readyState !== WebSocket.OPEN) {
			throw new Error('中继连接已断开')
		}
		return this.wsRelay
	}

	private sendRaw(bytes: Uint8Array): void {
		this.assertActive()
		try {
			if (this.rtc) {
				this.rtc.send(bytes)
				return
			}
			sendSocket(this.requireRelay(), bytes)
		} catch (error) {
			const failure = error instanceof Error ? error : new Error(String(error))
			this.relayQueue?.fail(failure)
			const notify = this.authenticated
			// seal 可能已经推进发送序号；失败后必须终止，不能丢掉此帧再发下一帧。
			if (notify) {
				this.close()
				this.events.onClosed(failure.message)
			} else this.resetTransport()
			throw failure
		}
	}

	private send(payload: message.Message): void {
		if (this.closed) return
		const bytes = message.Message.toBinary(payload)
		this.sendRaw(this.cipher ? this.cipher.seal(bytes) : bytes)
	}

	private requireControl(): message.PeerInfo {
		this.assertActive()
		if (!this.authenticated || !this.peerInfo) throw new Error('请先连接设备')
		return this.peerInfo
	}

	shortcut(id: string): void {
		const info = this.requireControl()
		if (!this.keyboardAllowed) throw new Error('被控端未允许键盘控制')
		const reason = shortcutUnavailableReason(id, info)
		if (reason) throw new Error(reason)
		for (const event of shortcutEvents(id, info.platform)) this.key(event)
	}

	changeResolution(width: number, height: number): void {
		const info = this.requireControl()
		if (this.displayPending !== null) throw new Error('请等待显示器切换完成')
		if (!resolutionChoices(info).some(item => item.width === width && item.height === height)) throw new Error('对端没有上报支持这个分辨率')
		this.send(resolutionRequest(info.currentDisplay, width, height))
		if (this.resolutionTimer) clearTimeout(this.resolutionTimer)
		this.requestedResolution = { display: info.currentDisplay, width, height }
		this.resolutionTimer = setTimeout(() => {
			this.requestedResolution = null
			this.events.onNotice?.('分辨率请求未获确认：对端可能不允许更改或驱动不支持，当前尺寸以实际回报为准')
		}, 8000)
	}

	switchDisplay(display: number): void {
		const info = this.requireControl()
		if (!info.displays[display] || info.displays[display].online === false) throw new Error('显示器不可用')
		this.send(switchDisplayRequest(display))
		// 与原生单画面窗口一致，切换采集订阅，避免仍收到旧屏幕的码流。
		this.send(message.Message.create({ union: { oneofKind: 'misc', misc: message.Misc.create({ union: {
			oneofKind: 'captureDisplays', captureDisplays: message.CaptureDisplays.create({ set: [display] }),
		} }) } }))
		this.displayPending = display
		if (this.displayTimer) clearTimeout(this.displayTimer)
		this.displayTimer = setTimeout(() => {
			this.displayPending = null
			this.events.onNotice?.('显示器切换未获确认，请重新选择')
		}, 8000)
	}

	setQuality(quality: 'low' | 'balanced' | 'best', fps: number): void {
		this.requireControl()
		this.send(qualityRequest(quality, fps))
	}

	refreshVideo(): void {
		this.requireControl()
		this.send(message.Message.create({ union: { oneofKind: 'misc', misc: message.Misc.create({
			union: { oneofKind: 'refreshVideo', refreshVideo: true },
		}) } }))
	}

	/** 坐标是相对显示画面的像素，服务端按 `peerWidth/peerHeight` 解释。 */
	mouse(kind: MouseKind, x: number, y: number, button = 0, modifiers: message.ControlKey[] = []): void {
		if (!this.authenticated || !this.keyboardAllowed || this.displayPending !== null || this.closed) return
		this.send(message.Message.create({
			union: {
				oneofKind: 'mouseEvent',
				mouseEvent: message.MouseEvent.create({
					mask: kind | (button << 3),
					x: Math.round(x) + (this.peerInfo?.displays[this.peerInfo.currentDisplay]?.x ?? 0),
					y: Math.round(y) + (this.peerInfo?.displays[this.peerInfo.currentDisplay]?.y ?? 0),
					modifiers,
				}),
			},
		}))
	}

	wheel(x: number, y: number, deltaY: number): void {
		this.mouse(MouseKind.WHEEL, x, y, deltaY < 0 ? MouseButton.WHEEL_UP : MouseButton.WHEEL_DOWN)
	}

	key(event: message.KeyEvent): void {
		if (!this.authenticated || !this.keyboardAllowed || this.closed) return
		this.send(message.Message.create({ union: { oneofKind: 'keyEvent', keyEvent: event } }))
	}
}

export const enum MouseKind {
	MOVE = 0,
	DOWN = 1,
	UP = 2,
	WHEEL = 3,
	TRACKPAD = 4,
}

export const enum MouseButton {
	LEFT = 0x01,
	RIGHT = 0x02,
	WHEEL_UP = 0x04,
	WHEEL_DOWN = 0x08,
	BACK = 0x10,
	FORWARD = 0x20,
}

function randomNumericId(): string {
	const bytes = randomBytes(6)
	let value = ''
	for (const byte of bytes) {
		value += (byte % 10).toString()
	}
	return value.replace(/^0+/, '') || '1'
}

function describePunchFailure(
	failure: rendezvous.PunchHoleResponse_Failure,
	other: string,
): string {
	switch (failure) {
		case rendezvous.PunchHoleResponse_Failure.ID_NOT_EXIST:
			return '设备 ID 不存在'
		case rendezvous.PunchHoleResponse_Failure.OFFLINE:
			return '设备不在线'
		case rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH:
			return '服务器 Key 不匹配'
		default:
			return other || '中继申请被拒绝'
	}
}

/** 对端返回的是英文短语，翻成能看懂的话；认不出来的原样透出。 */
function translateLoginError(raw: string): string {
	const text = raw.trim()
	const known: Record<string, string> = {
		'Wrong Password': '密码错误',
		'Connection Not Allowed': '对端不允许连接',
		'Invalid ID': '设备 ID 无效',
		'Offline': '设备已离线',
		'Session Mismatch': '会话不匹配',
	}
	return known[text] ?? (text || '登录被拒绝')
}
