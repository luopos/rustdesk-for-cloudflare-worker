export const MAX_FRAGMENT_PAYLOAD = 60_000
export const MAX_FRAME_LENGTH = 0x3fff_ffff
export const MAX_BUFFERED_BYTES = 8 * 1024 * 1024
export const MAX_PENDING_CANDIDATES = 128
const MAX_CANDIDATE_LENGTH = 8 * 1024
const MAX_CANDIDATE_BYTES = 256 * 1024
const MAX_SDP_LENGTH = 128 * 1024
const MAX_PENDING_MESSAGES = 1024
export const PATH_UNKNOWN = 'WebRTC · 路径待确认'

export const DEFAULT_STUN_SERVERS = [
	'stun:stun.cloudflare.com:3478',
	'stun:stun.l.google.com:19302',
	'stun:stun.antisip.com:3478',
	'stun:stun.nextcloud.com:443',
] as const

function normalizeFingerprint(value: string): string {
	const match = /^sha-256[ \t]+(.+)$/i.exec(value.trim())
	if (!match || !/^(?:[\da-f]{64}|[\da-f]{2}(?:[: \t-][\da-f]{2}){31})$/i.test(match[1])) {
		throw new Error('DTLS 指纹必须是 sha-256 的 32 字节摘要')
	}
	return match[1].replace(/[: \t-]/g, '').toUpperCase()
}

export function verifyDtlsFingerprint(signed: string, actual: string): void {
	const expected = normalizeFingerprint(signed)
	const received = normalizeFingerprint(actual)
	let difference = 0
	for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ received.charCodeAt(i)
	if (difference !== 0) throw new Error('DTLS 指纹不匹配')
}

export function extractDtlsFingerprint(sdp: string): string {
	let section = 'session'
	let fingerprint = ''
	let normalized = ''
	for (const line of sdp.split(/\r?\n/)) {
		if (line.startsWith('m=')) section = line.slice(2).split(/[ \t]/, 1)[0]
		if ((section !== 'session' && section !== 'application') || !line.startsWith('a=fingerprint:')) continue
		const value = line.slice('a=fingerprint:'.length).trim()
		const next = normalizeFingerprint(value)
		if (normalized && normalized !== next) throw new Error('SDP 包含相互冲突的 DTLS 指纹')
		if (!fingerprint) fingerprint = value
		normalized = next
	}
	if (!fingerprint) throw new Error('SDP 缺少应用通道的 DTLS 指纹')
	return fingerprint
}

export function stripIceCandidates(sdp: string): string {
	return sdp.split(/\r?\n/)
		.filter(line => !line.startsWith('a=candidate:') && !line.startsWith('a=end-of-candidates'))
		.join('\r\n')
}

export function encodeWebRtcEndpoint(type: 'offer' | 'answer', sdp: string): string {
	if (!sdp || sdp.length > MAX_SDP_LENGTH) throw new Error('SDP 长度无效')
	const bytes = new TextEncoder().encode(JSON.stringify({ type, sdp: stripIceCandidates(sdp), ice_policy: 'all' }))
	let binary = ''
	for (const byte of bytes) binary += String.fromCharCode(byte)
	return `webrtc://${btoa(binary)}`
}

export function decodeWebRtcEndpoint(endpoint: string): { type: 'offer' | 'answer'; sdp: string } {
	if (!endpoint.startsWith('webrtc://') || endpoint.length > MAX_SDP_LENGTH * 8) {
		throw new Error('WebRTC endpoint 无效')
	}
	try {
		const encoded = endpoint.slice('webrtc://'.length)
		if (!encoded || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
			throw new Error()
		}
		const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0))
		const envelope: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
		if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw new Error()
		const { type, sdp, ice_policy } = envelope as Record<string, unknown>
		if ((type !== 'offer' && type !== 'answer') || typeof sdp !== 'string' || !sdp || sdp.length > MAX_SDP_LENGTH
			|| (ice_policy !== undefined && ice_policy !== 'all' && ice_policy !== 'relay')) throw new Error()
		return { type, sdp }
	} catch {
		throw new Error('WebRTC SDP envelope 无效')
	}
}

export function* fragmentFrame(frame: Uint8Array, maxPayload = MAX_FRAGMENT_PAYLOAD): Generator<Uint8Array> {
	if (frame.byteLength > MAX_FRAME_LENGTH) throw new Error('WebRTC 逻辑帧超过协议上限')
	if (!Number.isInteger(maxPayload) || maxPayload < 1 || maxPayload > MAX_FRAGMENT_PAYLOAD) {
		throw new Error('WebRTC 分片上限无效')
	}
	for (let offset = 0; offset < frame.byteLength || offset === 0; offset += maxPayload) {
		const end = Math.min(offset + maxPayload, frame.byteLength)
		const fragment = new Uint8Array(end - offset + 1)
		fragment[0] = end < frame.byteLength ? 1 : 0
		fragment.set(frame.subarray(offset, end), 1)
		yield fragment
	}
}

export class FrameReassembler {
	private buffer = new Uint8Array(0)
	private length = 0

	constructor(private readonly maxLength = MAX_BUFFERED_BYTES) {
		if (!Number.isSafeInteger(maxLength) || maxLength < 0 || maxLength > MAX_FRAME_LENGTH) {
			throw new Error('WebRTC 重组上限无效')
		}
	}

	reset(): void {
		this.buffer = new Uint8Array(0)
		this.length = 0
	}

	push(chunk: Uint8Array): Uint8Array | undefined {
		if (!chunk.length || chunk.length > MAX_FRAGMENT_PAYLOAD + 1
			|| (chunk[0] !== 0 && chunk[0] !== 1) || (chunk[0] === 1 && chunk.length === 1)) {
			this.reset()
			throw new Error('WebRTC 分片头或长度无效')
		}
		const payload = chunk.subarray(1)
		const nextLength = this.length + payload.length
		if (nextLength > this.maxLength) {
			this.reset()
			throw new Error('WebRTC 逻辑帧重组溢出')
		}
		if (!this.length && chunk[0] === 0) return payload.slice()
		if (nextLength > this.buffer.length) {
			const grown = new Uint8Array(Math.min(this.maxLength, Math.max(nextLength, this.buffer.length * 2, 1024)))
			grown.set(this.buffer.subarray(0, this.length))
			this.buffer = grown
		}
		this.buffer.set(payload, this.length)
		this.length = nextLength
		if (chunk[0] === 1) return undefined
		const frame = this.buffer.slice(0, this.length)
		this.reset()
		return frame
	}
}

function parseCandidate(wire: string): RTCIceCandidateInit {
	if (wire.length > MAX_CANDIDATE_LENGTH) throw new Error('ICE candidate 过长')
	let value: unknown
	try { value = JSON.parse(wire) } catch { throw new Error('ICE candidate JSON 无效') }
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ICE candidate 无效')
	const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = value as Record<string, unknown>
	if (typeof candidate !== 'string'
		|| (sdpMid != null && typeof sdpMid !== 'string')
		|| (sdpMLineIndex != null && (!Number.isInteger(sdpMLineIndex) || (sdpMLineIndex as number) < 0 || (sdpMLineIndex as number) > 65535))
		|| (usernameFragment != null && typeof usernameFragment !== 'string')) throw new Error('ICE candidate 字段无效')
	return { candidate, sdpMid, sdpMLineIndex, usernameFragment } as RTCIceCandidateInit
}

function addressFamily(address: unknown): 'IPv4' | 'IPv6' | undefined {
	if (typeof address !== 'string') return undefined
	const ipv4 = (value: string) => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value) && value.split('.').every(part => Number(part) <= 255)
	if (ipv4(address)) return 'IPv4'
	let value = address.replace(/^\[([^\]]+)\]$/, '$1')
	if (!value.includes(':')) return undefined
	if (value.includes('.')) {
		const index = value.lastIndexOf(':')
		if (!ipv4(value.slice(index + 1))) return undefined
		value = `${value.slice(0, index)}:0:0`
	}
	const halves = value.split('::')
	if (halves.length > 2) return undefined
	const groups = halves.flatMap(half => half ? half.split(':') : [])
	if (!groups.every(group => /^[\da-f]{1,4}$/i.test(group))) return undefined
	return (halves.length === 2 ? groups.length < 8 : groups.length === 8) ? 'IPv6' : undefined
}

export function describeWebRtcPath(reports: readonly Record<string, unknown>[]): string {
	const byId = new Map(reports.map(report => [report.id, report]))
	const transportIds = reports.filter(report => report.type === 'transport' && typeof report.selectedCandidatePairId === 'string')
		.map(report => report.selectedCandidatePairId)
	const selectedIds = new Set(transportIds.length ? transportIds : reports
		.filter(report => report.type === 'candidate-pair' && report.selected === true).map(report => report.id))
	if (selectedIds.size !== 1) return PATH_UNKNOWN
	const pair = byId.get([...selectedIds][0])
	if (!pair || pair.type !== 'candidate-pair' || pair.state !== 'succeeded') return PATH_UNKNOWN
	const local = byId.get(pair.localCandidateId)
	const remote = byId.get(pair.remoteCandidateId)
	if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') return 'WebRTC · TURN中继'
	const directTypes = ['host', 'srflx', 'prflx']
	if (local?.type !== 'local-candidate' || remote?.type !== 'remote-candidate'
		|| !directTypes.includes(local.candidateType as string) || !directTypes.includes(remote.candidateType as string)) return PATH_UNKNOWN
	const family = addressFamily(local.address ?? local.ip)
	return family && family === addressFamily(remote.address ?? remote.ip) ? `WebRTC · P2P直连(${family})` : PATH_UNKNOWN
}

type PeerConnectionCtor = new (config?: RTCConfiguration) => RTCPeerConnection

/**
 * 拿浏览器暴露的 PeerConnection 构造函数。
 *
 * 老 WebKit 只给 `webkitRTCPeerConnection`；而在应用内嵌 WebView（微信、QQ、
 * 部分国产浏览器）里两个都没有 —— 那是浏览器禁用了 WebRTC，不是设备不支持。
 */
export function resolvePeerConnection(): PeerConnectionCtor | undefined {
	if (typeof RTCPeerConnection !== 'undefined') return RTCPeerConnection as PeerConnectionCtor
	const legacy = (globalThis as { webkitRTCPeerConnection?: PeerConnectionCtor }).webkitRTCPeerConnection
	return typeof legacy === 'function' ? legacy : undefined
}

function asError(error: unknown): Error {
	return error instanceof Error ? error : new Error('WebRTC 操作失败')
}

type OpenWaiter = (error?: Error) => void
type IncomingMessage = ArrayBuffer | Blob

export class WebRtcTransport {
	private readonly pc: RTCPeerConnection
	private readonly channel: RTCDataChannel
	private readonly unlisten: (() => void)[] = []
	private readonly waiters = new Set<OpenWaiter>()
	private readonly reassembler = new FrameReassembler()
	private terminalError?: Error
	private fingerprint = ''
	private offerPromise?: Promise<{ endpoint: string; sessionKey: string }>
	private answerStarted = false
	private remoteReady = false
	private remoteQueue: { init: RTCIceCandidateInit; bytes: number }[] = []
	private remoteCount = 0
	private remoteBytes = 0
	private remoteDrain?: Promise<void>
	private localQueue: string[] = []
	private localBytes = 0
	private localHandler?: (candidate: string) => void
	private localDraining = false
	private localEndSignaled = false
	private incoming: IncomingMessage[] = []
	private incomingCount = 0
	private incomingBytes = 0
	private receiving = false

	constructor(private readonly onFrame: (frame: Uint8Array) => void, private readonly onError: (error: Error) => void) {
		const PeerConnection = resolvePeerConnection()
		if (!PeerConnection) throw new Error('当前浏览器未提供 WebRTC 接口')
		this.pc = new PeerConnection({ iceServers: DEFAULT_STUN_SERVERS.map(url => ({ urls: url })), iceTransportPolicy: 'all' })
		try {
			this.channel = this.pc.createDataChannel('bootstrap', { ordered: true })
			this.channel.binaryType = 'arraybuffer'
		} catch (error) {
			this.pc.close()
			throw error
		}
		this.listen(this.pc, 'icecandidate', event => this.gatherCandidate((event as RTCPeerConnectionIceEvent).candidate))
		this.listen(this.pc, 'connectionstatechange', () => this.checkState())
		this.listen(this.pc, 'iceconnectionstatechange', () => this.checkState())
		this.listen(this.pc, 'datachannel', event => {
			// 不允许额外通道替换或混入 bootstrap 的有序分片流。
			;(event as RTCDataChannelEvent).channel.close()
		})
		this.listen(this.channel, 'open', () => this.checkState())
		this.listen(this.channel, 'close', () => this.fail(new Error('WebRTC 数据通道已关闭')))
		this.listen(this.channel, 'error', () => this.fail(new Error('WebRTC 数据通道错误')))
		this.listen(this.channel, 'message', event => this.receive((event as MessageEvent).data))
	}

	private listen(target: EventTarget, type: string, listener: (event: Event) => void): void {
		target.addEventListener(type, listener)
		this.unlisten.push(() => target.removeEventListener(type, listener))
	}

	private assertActive(): void {
		this.checkState()
		if (this.terminalError) throw this.terminalError
	}

	private checkState(): void {
		if (this.terminalError) return
		if (this.pc.connectionState === 'failed' || this.pc.iceConnectionState === 'failed') {
			this.fail(new Error('WebRTC 连接失败'))
		} else if (this.pc.connectionState === 'closed' || this.pc.iceConnectionState === 'closed'
			|| this.channel.readyState === 'closed' || this.channel.readyState === 'closing') {
			this.fail(new Error('WebRTC 连接已关闭'))
		} else if (this.channel.readyState === 'open') {
			for (const finish of [...this.waiters]) finish()
		}
	}

	private terminate(error: Error): boolean {
		if (this.terminalError) return false
		this.terminalError = error
		for (const remove of this.unlisten.splice(0)) remove()
		for (const finish of [...this.waiters]) finish(error)
		this.localHandler = undefined
		this.localQueue = []
		this.localBytes = 0
		this.remoteQueue = []
		this.remoteCount = this.remoteBytes = 0
		this.incoming = []
		this.incomingCount = this.incomingBytes = 0
		this.reassembler.reset()
		try { this.channel.close() } catch { /* 其余资源仍须释放。 */ }
		try { this.pc.close() } catch { /* 关闭保持幂等。 */ }
		return true
	}

	private fail(error: Error): void {
		if (this.terminate(error)) this.onError(error)
	}

	createOffer(): Promise<{ endpoint: string; sessionKey: string }> {
		if (this.terminalError) return Promise.reject(this.terminalError)
		if (!this.offerPromise) this.offerPromise = this.makeOffer()
		return this.offerPromise
	}

	private async makeOffer(): Promise<{ endpoint: string; sessionKey: string }> {
		try {
			this.assertActive()
			const offer = await this.pc.createOffer()
			this.assertActive()
			if (!offer.sdp) throw new Error('WebRTC offer 缺少 SDP')
			const sessionKey = extractDtlsFingerprint(offer.sdp)
			const endpoint = encodeWebRtcEndpoint('offer', offer.sdp)
			await this.pc.setLocalDescription(offer)
			this.assertActive()
			return { endpoint, sessionKey }
		} catch (error) {
			this.fail(asError(error))
			throw this.terminalError ?? asError(error)
		}
	}

	setLocalCandidateHandler(handler: (candidate: string) => void): void {
		this.assertActive()
		this.localHandler = handler
		this.flushLocalCandidates()
	}

	private gatherCandidate(candidate: RTCIceCandidate | null): void {
		if (this.terminalError) return
		try {
			// SDP 中已剥离 end-of-candidates；完整 gathering 的 null 也必须经有序
			// trickle 队列发给对端。用非空 JSON，兼容会忽略空 wire 的原生信令。
			const init: RTCIceCandidateInit = !candidate ? { candidate: '' } : typeof candidate.toJSON === 'function' ? candidate.toJSON() : {
				candidate: candidate.candidate, sdpMid: candidate.sdpMid,
				sdpMLineIndex: candidate.sdpMLineIndex, usernameFragment: candidate.usernameFragment,
			}
			const wire = JSON.stringify(init)
			parseCandidate(wire)
			if (init.candidate === '') {
				if (this.localEndSignaled) return
				this.localEndSignaled = true
			}
			const bytes = new TextEncoder().encode(wire).length
			// 完成标记额外保留一格，不能让恰好满额的有效候选因 null 事件断链。
			const limit = MAX_PENDING_CANDIDATES + (init.candidate === '' ? 1 : 0)
			if (this.localQueue.length >= limit || this.localBytes + bytes > MAX_CANDIDATE_BYTES) {
				throw new Error('本地 ICE candidate 缓冲溢出')
			}
			this.localQueue.push(wire)
			this.localBytes += bytes
			this.flushLocalCandidates()
		} catch (error) { this.fail(asError(error)) }
	}

	private flushLocalCandidates(): void {
		if (this.localDraining) return
		this.localDraining = true
		try {
			while (!this.terminalError && this.localHandler && this.localQueue.length) {
				const wire = this.localQueue.shift()!
				this.localBytes -= new TextEncoder().encode(wire).length
				this.localHandler(wire)
			}
		} catch (error) { this.fail(asError(error)) }
		finally { this.localDraining = false }
	}

	async applyAnswer(endpoint: string): Promise<void> {
		this.assertActive()
		if (!this.offerPromise) throw new Error('请先创建 WebRTC offer')
		if (this.answerStarted) throw new Error('WebRTC answer 已设置')
		const answer = decodeWebRtcEndpoint(endpoint)
		if (answer.type !== 'answer') throw new Error('WebRTC endpoint 不是 answer')
		const fingerprint = extractDtlsFingerprint(answer.sdp)
		this.answerStarted = true
		try {
			await this.offerPromise
			this.assertActive()
			await this.pc.setRemoteDescription(answer)
			this.assertActive()
			this.fingerprint = fingerprint
			this.remoteReady = true
			await this.flushRemoteCandidates()
		} catch (error) {
			this.fail(asError(error))
			throw this.terminalError ?? asError(error)
		}
	}

	async addCandidate(candidate: string): Promise<void> {
		this.assertActive()
		if (!candidate) return
		const init = parseCandidate(candidate)
		const bytes = new TextEncoder().encode(candidate).length
		const limit = MAX_PENDING_CANDIDATES + (init.candidate === '' ? 1 : 0)
		if (this.remoteCount >= limit || this.remoteBytes + bytes > MAX_CANDIDATE_BYTES) {
			const error = new Error('远端 ICE candidate 缓冲溢出')
			this.fail(error)
			throw error
		}
		this.remoteQueue.push({ init, bytes })
		this.remoteCount++
		this.remoteBytes += bytes
		if (this.remoteReady) await this.flushRemoteCandidates()
	}

	private async flushRemoteCandidates(): Promise<void> {
		// 复用唯一 drain；退出边界收到新 candidate 时重新检查队列，避免漏唤醒。
		do {
			this.assertActive()
			if (!this.remoteDrain) {
				this.remoteDrain = Promise.resolve().then(() => this.drainRemoteCandidates())
					.finally(() => { this.remoteDrain = undefined })
			}
			await this.remoteDrain
			this.assertActive()
		} while (this.remoteQueue.length)
	}

	private async drainRemoteCandidates(): Promise<void> {
		try {
			while (!this.terminalError && this.remoteReady && this.remoteQueue.length) {
				const item = this.remoteQueue.shift()!
				try {
					await this.pc.addIceCandidate(item.init)
				} catch (error) {
					// 某个地址/ICE generation 不可用并不等于整条连接失败；浏览器
					// 以 OperationError 拒绝单条候选时继续尝试其余 host/srflx。
					if (!(error instanceof Error) || error.name !== 'OperationError') throw error
				}
				this.assertActive()
				this.remoteCount--
				this.remoteBytes -= item.bytes
			}
			this.assertActive()
		} catch (error) {
			this.fail(asError(error))
			throw this.terminalError ?? asError(error)
		}
	}

	waitOpen(timeoutMs: number): Promise<void> {
		this.checkState()
		if (this.terminalError) return Promise.reject(this.terminalError)
		if (this.channel.readyState === 'open') return Promise.resolve()
		if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 0x7fff_ffff) return Promise.reject(new Error('WebRTC 等待超时值无效'))
		return new Promise((resolve, reject) => {
			const finish: OpenWaiter = error => {
				clearTimeout(timer)
				this.waiters.delete(finish)
				if (error) reject(error)
				else resolve()
			}
			const timer = setTimeout(() => finish(new Error('等待 WebRTC 数据通道超时')), timeoutMs)
			this.waiters.add(finish)
		})
	}

	send(frame: Uint8Array): void {
		this.assertActive()
		if (this.channel.readyState !== 'open') throw new Error('WebRTC 数据通道尚未打开')
		// SCTP 可协商到小于原生分片上限的消息大小。0/Infinity 表示不限；
		// 老浏览器没有 sctp 时仍采用原来的 60000-byte payload。
		const maxMessageSize = this.pc.sctp?.maxMessageSize
		const maxPayload = maxMessageSize !== undefined && Number.isFinite(maxMessageSize) && maxMessageSize > 0
			? Math.min(MAX_FRAGMENT_PAYLOAD, Math.floor(maxMessageSize) - 1) : MAX_FRAGMENT_PAYLOAD
		if (maxPayload < 1) throw new Error('WebRTC SCTP 消息上限过小')
		const wireLength = frame.byteLength + Math.max(1, Math.ceil(frame.byteLength / maxPayload))
		if (frame.byteLength > MAX_FRAME_LENGTH || wireLength + this.channel.bufferedAmount > MAX_BUFFERED_BYTES) {
			throw new Error('WebRTC 发送缓冲溢出')
		}
		try {
			for (const fragment of fragmentFrame(frame, maxPayload)) this.channel.send(fragment.buffer as ArrayBuffer)
		} catch (error) {
			this.fail(asError(error))
			throw this.terminalError ?? asError(error)
		}
	}

	private receive(data: unknown): void {
		if (this.terminalError) return
		const size = data instanceof ArrayBuffer ? data.byteLength : typeof Blob !== 'undefined' && data instanceof Blob ? data.size : -1
		if (size < 1 || size > MAX_FRAGMENT_PAYLOAD + 1 || this.incomingCount >= MAX_PENDING_MESSAGES
			|| this.incomingBytes + size > MAX_BUFFERED_BYTES) {
			this.fail(new Error('WebRTC 二进制分片或接收缓冲无效'))
			return
		}
		this.incoming.push(data as IncomingMessage)
		this.incomingCount++
		this.incomingBytes += size
		if (!this.receiving) void this.drainReceived()
	}

	private async drainReceived(): Promise<void> {
		this.receiving = true
		try {
			while (!this.terminalError && this.incoming.length) {
				const item = this.incoming.shift()!
				const buffer = item instanceof ArrayBuffer ? item : await item.arrayBuffer()
				if (this.terminalError) return
				this.incomingCount--
				this.incomingBytes -= buffer.byteLength
				const frame = this.reassembler.push(new Uint8Array(buffer))
				if (frame !== undefined) this.onFrame(frame)
			}
		} catch (error) { this.fail(asError(error)) }
		finally { this.receiving = false }
	}

	close(): void {
		this.terminate(new Error('WebRTC 连接已关闭'))
	}

	get remoteFingerprint(): string {
		return this.fingerprint
	}

	async describePath(): Promise<string> {
		if (this.terminalError) return PATH_UNKNOWN
		try {
			const stats = await this.pc.getStats()
			if (this.terminalError) return PATH_UNKNOWN
			const reports: Record<string, unknown>[] = []
			stats.forEach(report => reports.push(report))
			return describeWebRtcPath(reports)
		} catch { return PATH_UNKNOWN }
	}

	/** 选中候选对的实测指标。拿不到就返回空对象，不猜。 */
	async telemetry(): Promise<{ rttMs?: number; bytesReceived?: number; bytesSent?: number }> {
		if (this.terminalError) return {}
		try {
			const stats = await this.pc.getStats()
			const reports: Record<string, unknown>[] = []
			stats.forEach(report => reports.push(report))
			return describeWebRtcTelemetry(reports)
		} catch { return {} }
	}
}

export function describeWebRtcTelemetry(reports: readonly Record<string, unknown>[]): {
	rttMs?: number
	bytesReceived?: number
	bytesSent?: number
} {
	const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
	const pair = reports.find(report => report.type === 'candidate-pair'
		&& report.state === 'succeeded'
		&& (report.selected === true || report.nominated === true))
	if (!pair) return {}
	const rtt = number(pair.currentRoundTripTime)
	return {
		rttMs: rtt === undefined ? undefined : Math.round(rtt * 1000),
		bytesReceived: number(pair.bytesReceived),
		bytesSent: number(pair.bytesSent),
	}
}
