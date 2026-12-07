import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	DEFAULT_STUN_SERVERS, FrameReassembler, MAX_BUFFERED_BYTES, MAX_FRAGMENT_PAYLOAD, MAX_FRAME_LENGTH,
	MAX_PENDING_CANDIDATES, WebRtcTransport, decodeWebRtcEndpoint, describeWebRtcPath, resolvePeerConnection,
	encodeWebRtcEndpoint, extractDtlsFingerprint, fragmentFrame, verifyDtlsFingerprint,
} from '../src/webclient/webrtc'

const fingerprint = `sha-256 ${Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(2, '0').toUpperCase()).join(':')}`
const otherFingerprint = `sha-256 ${'FF:'.repeat(31)}FF`
const sdp = (fp = fingerprint) => `v=0\r\ns=测试会话\r\na=fingerprint:${fp}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\na=ice-ufrag:ufrag\r\na=ice-pwd:password\r\na=setup:actpass\r\na=sctp-port:5000\r\na=candidate:1 1 UDP 1 192.0.2.1 1234 typ host\r\na=end-of-candidates\r\n`
const candidate = (id: number) => JSON.stringify({ candidate: `candidate:${id} 1 UDP 1 192.0.2.1 1234 typ host`, sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'ufrag' })
const emptyFrame = () => new Uint8Array([0]).buffer
const microtasks = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }

class MockEvents {
	readonly listeners = new Map<string, Set<(event: unknown) => void>>()
	addEventListener(type: string, listener: (event: unknown) => void): void {
		if (!this.listeners.has(type)) this.listeners.set(type, new Set())
		this.listeners.get(type)!.add(listener)
	}
	removeEventListener(type: string, listener: (event: unknown) => void): void { this.listeners.get(type)?.delete(listener) }
	emit(type: string, event: unknown = {}): void { for (const listener of [...this.listeners.get(type) ?? []]) listener(event) }
	get listenerCount(): number { return [...this.listeners.values()].reduce((sum, listeners) => sum + listeners.size, 0) }
}

class MockChannel extends MockEvents {
	readyState = 'connecting'
	binaryType = 'blob'
	bufferedAmount = 0
	readonly sent: Uint8Array[] = []
	failSendAt = -1
	readonly send = vi.fn((buffer: ArrayBuffer) => {
		if (this.sent.length === this.failSendAt) throw new Error('模拟 SCTP 发送失败')
		const bytes = new Uint8Array(buffer).slice()
		this.sent.push(bytes)
		this.bufferedAmount += bytes.length
	})
	readonly close = vi.fn(() => { this.readyState = 'closed'; this.emit('close') })
	open(): void { this.readyState = 'open'; this.emit('open') }
}

class MockPeer extends MockEvents {
	static instances: MockPeer[] = []
	readonly channel = new MockChannel()
	connectionState = 'new'
	iceConnectionState = 'new'
	localDescription: unknown = null
	remoteDescription: unknown = null
	sctp: { maxMessageSize: number } | null = null
	stats: Record<string, unknown>[] = []
	readonly createDataChannel = vi.fn(() => this.channel)
	readonly createOffer = vi.fn(async () => ({ type: 'offer', sdp: sdp() }))
	readonly setLocalDescription = vi.fn(async (description: unknown) => { this.localDescription = description })
	readonly setRemoteDescription = vi.fn(async (description: unknown) => { this.remoteDescription = description })
	readonly addIceCandidate = vi.fn(async (_init: unknown) => {})
	readonly getStats = vi.fn(async () => new Map(this.stats.map(report => [report.id, report])))
	readonly close = vi.fn(() => { this.connectionState = 'closed'; this.emit('connectionstatechange') })
	constructor(readonly config: unknown) { super(); MockPeer.instances.push(this) }
	localCandidate(id: number): void { this.emit('icecandidate', { candidate: { toJSON: () => JSON.parse(candidate(id)) } }) }
}

const transports: WebRtcTransport[] = []
function setup() {
	const onFrame = vi.fn<(frame: Uint8Array) => void>()
	const onError = vi.fn<(error: Error) => void>()
	const transport = new WebRtcTransport(onFrame, onError)
	transports.push(transport)
	return { transport, peer: MockPeer.instances.at(-1)!, onFrame, onError }
}

beforeEach(() => {
	MockPeer.instances = []
	vi.stubGlobal('RTCPeerConnection', MockPeer)
})
afterEach(() => {
	for (const transport of transports.splice(0)) transport.close()
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

describe('SDP envelope 与 DTLS 指纹', () => {
	it('仅在构造时访问浏览器 WebRTC API', () => {
		vi.stubGlobal('RTCPeerConnection', undefined)
		expect(() => encodeWebRtcEndpoint('offer', sdp())).not.toThrow()
		expect(() => new WebRtcTransport(() => {}, () => {})).toThrow('未提供 WebRTC 接口')
	})

	it('老 WebKit 只暴露 webkit 前缀时仍然可用', () => {
		vi.stubGlobal('RTCPeerConnection', undefined)
		vi.stubGlobal('webkitRTCPeerConnection', MockPeer)
		expect(resolvePeerConnection()).toBe(MockPeer)
	})

	it('以 UTF-8 标准 base64 编码并剥离 trickle candidate，保留协商字段', () => {
		const endpoint = encodeWebRtcEndpoint('offer', sdp())
		const envelope = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(endpoint.slice(9)), char => char.charCodeAt(0))))
		expect(envelope).toMatchObject({ type: 'offer', ice_policy: 'all' })
		expect(envelope.sdp).toContain('测试会话')
		for (const field of ['fingerprint', 'ice-ufrag', 'ice-pwd', 'setup', 'sctp-port', 'mid']) expect(envelope.sdp).toContain(`a=${field}:`)
		expect(envelope.sdp).not.toContain('a=candidate:')
		expect(envelope.sdp).not.toContain('a=end-of-candidates')
		expect(decodeWebRtcEndpoint(endpoint)).toEqual({ type: 'offer', sdp: envelope.sdp })
	})

	it.each(['', 'https://invalid', 'webrtc://!', 'webrtc://e30=', 'webrtc://W10=', 'webrtc://bnVsbA==',
		`webrtc://${btoa(JSON.stringify({ type: 'pranswer', sdp: 'v=0' }))}`,
		`webrtc://${btoa(JSON.stringify({ type: 'answer', sdp: 1 }))}`,
		`webrtc://${btoa(JSON.stringify({ type: 'answer', sdp: 'v=0', ice_policy: false }))}`,
		'webrtc:///w==',
	])('拒绝无效 envelope：%s', value => {
		expect(() => decodeWebRtcEndpoint(value)).toThrow()
	})

	it('接受旧版没有 ice_policy 的原生 answer', () => {
		const wire = `webrtc://${btoa(JSON.stringify({ type: 'answer', sdp: 'v=0' }))}`
		expect(decodeWebRtcEndpoint(wire)).toEqual({ type: 'answer', sdp: 'v=0' })
	})

	it('指纹大小写与分隔符可规范化，但返回的 sessionKey 不改原始格式', () => {
		const compact = fingerprint.slice(8).replaceAll(':', '').toLowerCase()
		expect(() => verifyDtlsFingerprint(fingerprint, `SHA-256 ${compact}`)).not.toThrow()
		expect(() => verifyDtlsFingerprint(fingerprint, fingerprint.toLowerCase().replaceAll(':', '-'))).not.toThrow()
		expect(() => verifyDtlsFingerprint(fingerprint, fingerprint.replaceAll(':', ' '))).not.toThrow()
		expect(extractDtlsFingerprint(sdp(fingerprint.toLowerCase()))).toBe(fingerprint.toLowerCase())
	})

	it.each(['', 'sha-1 ' + '00'.repeat(32), 'sha256 ' + '00'.repeat(32), '00'.repeat(32),
		'sha-256 ' + '00'.repeat(31), 'sha-256 ' + '00'.repeat(33), 'sha-256 ' + 'GG'.repeat(32),
		'sha-256 ' + '0:'.repeat(63) + '0',
	])('拒绝不完整或非法的指纹：%s', invalid => {
		expect(() => verifyDtlsFingerprint(invalid, fingerprint)).toThrow()
		expect(() => verifyDtlsFingerprint(fingerprint, invalid)).toThrow()
	})

	it('拒绝 mismatch 与 session/application 或不同 application 的冲突', () => {
		expect(() => verifyDtlsFingerprint(fingerprint, otherFingerprint)).toThrow('不匹配')
		expect(() => extractDtlsFingerprint(sdp() + `a=fingerprint:${otherFingerprint}\r\n`)).toThrow('冲突')
		const application = `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:${fingerprint}\r\n`
		expect(extractDtlsFingerprint(application)).toBe(fingerprint)
		expect(() => extractDtlsFingerprint(application + `m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:${otherFingerprint}\r\n`)).toThrow('冲突')
		expect(extractDtlsFingerprint(sdp() + `a=fingerprint:${fingerprint.toLowerCase()}\r\n`)).toBe(fingerprint)
		expect(() => extractDtlsFingerprint(`v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=fingerprint:${fingerprint}\r\n`)).toThrow('缺少')
	})
})

describe('原生 MORE/END 分片', () => {
	it.each([0, 1, 59_999, 60_000, 60_001, 130_000])('顺序重组 %i 字节', length => {
		const frame = Uint8Array.from({ length }, (_, index) => index % 251)
		const fragments = [...fragmentFrame(frame)]
		const receiver = new FrameReassembler()
		expect(fragments.length).toBe(Math.max(1, Math.ceil(length / MAX_FRAGMENT_PAYLOAD)))
		fragments.forEach((fragment, index) => {
			expect(fragment.length).toBeLessThanOrEqual(60_001)
			expect(fragment[0]).toBe(index === fragments.length - 1 ? 0 : 1)
			const result = receiver.push(fragment)
			if (index === fragments.length - 1) expect(result).toEqual(frame)
			else expect(result).toBeUndefined()
		})
		expect(receiver.push(new Uint8Array([0]))).toEqual(new Uint8Array())
	})

	it.each([new Uint8Array(), new Uint8Array([2, 1]), new Uint8Array([255]), new Uint8Array([1]), new Uint8Array(60_002)])('拒绝无效分片并清空旧重组状态', fragment => {
		const receiver = new FrameReassembler()
		receiver.push(new Uint8Array([1, 7]))
		expect(() => receiver.push(fragment)).toThrow()
		expect(receiver.push(new Uint8Array([0, 9]))).toEqual(new Uint8Array([9]))
	})

	it('先验证累计大小再分配，允许零长度 END 并在溢出后释放状态', () => {
		const receiver = new FrameReassembler(3)
		receiver.push(new Uint8Array([1, 1, 2]))
		expect(receiver.push(new Uint8Array([0]))).toEqual(new Uint8Array([1, 2]))
		receiver.push(new Uint8Array([1, 1, 2]))
		expect(() => receiver.push(new Uint8Array([0, 3, 4]))).toThrow('溢出')
		expect(receiver.push(new Uint8Array([0, 5, 6, 7]))).toEqual(new Uint8Array([5, 6, 7]))
		expect(() => receiver.push(new Uint8Array([0, 1, 2, 3, 4]))).toThrow('溢出')
		expect(() => new FrameReassembler(MAX_FRAME_LENGTH + 1)).toThrow()
	})

	it('发送端在分配分片前拒绝超过协议上限的长度', () => {
		const oversized = { byteLength: MAX_FRAME_LENGTH + 1 } as Uint8Array
		expect(() => fragmentFrame(oversized).next()).toThrow('协议上限')
	})

	it.each([0, -1, 1.5, NaN, Infinity, MAX_FRAGMENT_PAYLOAD + 1])('拒绝非法自定义分片大小 %s', maxPayload => {
		expect(() => fragmentFrame(new Uint8Array(), maxPayload).next()).toThrow('分片上限无效')
	})

	it('默认未认证内存上限为 8 MiB，而非直接分配协议理论上限', () => {
		const receiver = new FrameReassembler()
		const chunk = new Uint8Array(60_001)
		chunk[0] = 1
		for (let i = 0; i < Math.floor(MAX_BUFFERED_BYTES / 60_000); i++) receiver.push(chunk)
		expect(() => receiver.push(chunk)).toThrow('溢出')
		expect(receiver.push(new Uint8Array([0]))).toEqual(new Uint8Array())
	})
})

describe('传输信令、缓冲与清理', () => {
	it('建立可靠有序 bootstrap，返回原始 SDP 指纹，重复 offer 复用同一协商', async () => {
		const { transport, peer } = setup()
		expect(peer.config).toEqual({ iceServers: DEFAULT_STUN_SERVERS.map(url => ({ urls: url })), iceTransportPolicy: 'all' })
		expect(peer.createDataChannel).toHaveBeenCalledWith('bootstrap', { ordered: true })
		expect(peer.channel.binaryType).toBe('arraybuffer')
		const pending = transport.createOffer()
		expect(transport.createOffer()).toBe(pending)
		const offer = await pending
		expect(offer.sessionKey).toBe(fingerprint)
		expect(decodeWebRtcEndpoint(offer.endpoint).sdp).not.toContain('candidate')
		expect(peer.createOffer).toHaveBeenCalledTimes(1)
		const extra = new MockChannel()
		peer.emit('datachannel', { channel: extra })
		expect(extra.close).toHaveBeenCalledOnce()
	})

	it('本地 candidate 在 handler 安装前有序缓冲，使用 toJSON 原生字段', () => {
		const { transport, peer, onError } = setup()
		peer.localCandidate(1)
		peer.localCandidate(2)
		const seen: string[] = []
		transport.setLocalCandidateHandler(wire => {
			seen.push(wire)
			if (seen.length === 1) peer.localCandidate(3)
		})
		expect(seen).toEqual([candidate(1), candidate(2), candidate(3)])
		peer.localCandidate(4)
		expect(seen[3]).toBe(candidate(4))
		expect(onError).not.toHaveBeenCalled()
	})

	it('完整 gathering 的 null 通过非空 JSON 在所有候选之后仅发送一次', () => {
		const { transport, peer, onError } = setup()
		peer.localCandidate(1)
		peer.localCandidate(2)
		peer.emit('icecandidate', { candidate: null })
		peer.emit('icecandidate', { candidate: null })
		const seen: string[] = []
		transport.setLocalCandidateHandler(wire => seen.push(wire))
		peer.emit('icecandidate', { candidate: null })
		expect(seen).toEqual([candidate(1), candidate(2), JSON.stringify({ candidate: '' })])
		expect(onError).not.toHaveBeenCalled()
	})

	it('浏览器已发出空 candidate 时 null 完成事件不重复结束信令', () => {
		const { transport, peer } = setup()
		const end = { candidate: '', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'ufrag' }
		peer.localCandidate(1)
		peer.emit('icecandidate', { candidate: { toJSON: () => end } })
		peer.emit('icecandidate', { candidate: null })
		const seen: string[] = []
		transport.setLocalCandidateHandler(wire => seen.push(wire))
		expect(seen).toEqual([candidate(1), JSON.stringify(end)])
	})

	it('完成信令在 remoteDescription 之前缓冲并排在远端候选之后', async () => {
		const { transport, peer } = setup()
		await transport.createOffer()
		await transport.addCandidate(candidate(1))
		await transport.addCandidate(JSON.stringify({ candidate: '' }))
		expect(peer.addIceCandidate).not.toHaveBeenCalled()
		await transport.applyAnswer(encodeWebRtcEndpoint('answer', sdp()))
		expect(peer.addIceCandidate.mock.calls.map(([init]) => init)).toEqual([
			JSON.parse(candidate(1)), { candidate: '', sdpMid: undefined, sdpMLineIndex: undefined, usernameFragment: undefined },
		])
	})

	it('完成标记保留一格，不使满额的有效候选缓冲失败', async () => {
		const { transport, peer, onError } = setup()
		await transport.createOffer()
		for (let id = 0; id < MAX_PENDING_CANDIDATES; id++) {
			peer.localCandidate(id)
			await transport.addCandidate(candidate(id))
		}
		peer.emit('icecandidate', { candidate: null })
		await transport.addCandidate(JSON.stringify({ candidate: '' }))
		const seen: string[] = []
		transport.setLocalCandidateHandler(wire => seen.push(wire))
		await transport.applyAnswer(encodeWebRtcEndpoint('answer', sdp()))
		expect(seen).toHaveLength(MAX_PENDING_CANDIDATES + 1)
		expect(seen.at(-1)).toBe(JSON.stringify({ candidate: '' }))
		expect(peer.addIceCandidate).toHaveBeenCalledTimes(MAX_PENDING_CANDIDATES + 1)
		expect(onError).not.toHaveBeenCalled()
	})

	it('本地 candidate 缓冲溢出只通知一次并移除全部监听', async () => {
		const { transport, peer, onError } = setup()
		for (let i = 0; i <= MAX_PENDING_CANDIDATES; i++) peer.localCandidate(i)
		expect(onError).toHaveBeenCalledOnce()
		expect(peer.listenerCount + peer.channel.listenerCount).toBe(0)
		await expect(transport.waitOpen(100)).rejects.toThrow('溢出')
		transport.close()
		peer.emit('connectionstatechange')
		expect(onError).toHaveBeenCalledOnce()
	})

	it('远端 candidate 等待 remoteDescription 完成后有序提交，包括提交中的新 candidate', async () => {
		const { transport, peer } = setup()
		await transport.createOffer()
		await transport.addCandidate(candidate(1))
		await transport.addCandidate(candidate(2))
		expect(peer.addIceCandidate).not.toHaveBeenCalled()
		let release!: () => void
		peer.setRemoteDescription.mockImplementationOnce(async description => {
			await new Promise<void>(resolve => { release = resolve })
			peer.remoteDescription = description
		})
		const applying = transport.applyAnswer(encodeWebRtcEndpoint('answer', sdp(otherFingerprint)))
		await microtasks()
		await transport.addCandidate(candidate(3))
		expect(peer.addIceCandidate).not.toHaveBeenCalled()
		expect(transport.remoteFingerprint).toBe('')
		release()
		await applying
		expect(peer.addIceCandidate.mock.calls.map(([init]) => init)).toEqual([1, 2, 3].map(id => JSON.parse(candidate(id))))
		expect(transport.remoteFingerprint).toBe(otherFingerprint)
		await transport.addCandidate(candidate(4))
		expect(peer.addIceCandidate).toHaveBeenLastCalledWith(JSON.parse(candidate(4)))
	})

	it('串行提交远端 candidate，慢 addIceCandidate 不允许超越或并发', async () => {
		const { transport, peer } = setup()
		await transport.createOffer()
		await transport.applyAnswer(encodeWebRtcEndpoint('answer', sdp()))
		let release!: () => void
		peer.addIceCandidate.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
		const first = transport.addCandidate(candidate(1))
		const second = transport.addCandidate(candidate(2))
		await microtasks()
		expect(peer.addIceCandidate).toHaveBeenCalledTimes(1)
		release()
		await Promise.all([first, second])
		expect(peer.addIceCandidate.mock.calls.map(([init]) => init)).toEqual([1, 2].map(id => JSON.parse(candidate(id))))
	})

	it('旧 candidate drain 退出时追加的新 candidate 不会滞留', async () => {
		const { transport, peer } = setup()
		await transport.createOffer()
		await transport.applyAnswer(encodeWebRtcEndpoint('answer', sdp()))
		let late: Promise<void> | undefined
		peer.addIceCandidate.mockImplementationOnce(async () => {
			queueMicrotask(() => {
				queueMicrotask(() => { late = transport.addCandidate(candidate(2)) })
			})
		})
		await transport.addCandidate(candidate(1))
		await microtasks()
		await late
		expect(peer.addIceCandidate.mock.calls.map(([init]) => init)).toEqual([1, 2].map(id => JSON.parse(candidate(id))))
	})

	it('远端缓冲有界，非法 candidate 不进入浏览器 API', async () => {
		const { transport, peer, onError } = setup()
		for (const invalid of ['x', 'null', '[]', '{}', '{"candidate":1}', '{"candidate":"x","sdpMLineIndex":-1}', 'x'.repeat(8193)]) {
			await expect(transport.addCandidate(invalid)).rejects.toThrow()
		}
		await transport.addCandidate('')
		for (let i = 0; i < MAX_PENDING_CANDIDATES; i++) await transport.addCandidate(candidate(i))
		await expect(transport.addCandidate(candidate(129))).rejects.toThrow('溢出')
		expect(peer.addIceCandidate).not.toHaveBeenCalled()
		expect(onError).toHaveBeenCalledOnce()
	})

	it('candidate 字节总量同样受限', async () => {
		const { transport, onError } = setup()
		const large = JSON.stringify({ candidate: 'x'.repeat(8000) })
		for (let i = 0; i < 32; i++) await transport.addCandidate(large)
		await expect(transport.addCandidate(large)).rejects.toThrow('溢出')
		expect(onError).toHaveBeenCalledOnce()
	})

	it('拒绝错误 answer 类型或冲突指纹，不交给浏览器', async () => {
		const { transport, peer } = setup()
		await transport.createOffer()
		await expect(transport.applyAnswer(encodeWebRtcEndpoint('offer', sdp()))).rejects.toThrow('answer')
		await expect(transport.applyAnswer(encodeWebRtcEndpoint('answer', sdp() + `a=fingerprint:${otherFingerprint}\r\n`))).rejects.toThrow('冲突')
		expect(peer.setRemoteDescription).not.toHaveBeenCalled()
		await transport.applyAnswer(encodeWebRtcEndpoint('answer', sdp()))
		await expect(transport.applyAnswer(encodeWebRtcEndpoint('answer', sdp()))).rejects.toThrow('已设置')
	})

	it('协商异步返回前 close，不会复活连接或发布远端指纹', async () => {
		const { transport, peer, onError } = setup()
		await transport.createOffer()
		let release!: () => void
		peer.setRemoteDescription.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
		const applying = transport.applyAnswer(encodeWebRtcEndpoint('answer', sdp()))
		await microtasks()
		transport.close()
		release()
		await expect(applying).rejects.toThrow('关闭')
		expect(transport.remoteFingerprint).toBe('')
		expect(onError).not.toHaveBeenCalled()
	})

	it('单条 candidate OperationError 不丢弃后续可用候选或终止协商', async () => {
		const { transport, peer, onError } = setup()
		await transport.createOffer()
		for (let id = 1; id <= 3; id++) await transport.addCandidate(candidate(id))
		peer.addIceCandidate.mockRejectedValueOnce(new DOMException('不支持的 candidate', 'OperationError'))
		await expect(transport.applyAnswer(encodeWebRtcEndpoint('answer', sdp()))).resolves.toBeUndefined()
		expect(peer.addIceCandidate.mock.calls.map(([init]) => init)).toEqual([1, 2, 3].map(id => JSON.parse(candidate(id))))
		peer.channel.open()
		await expect(transport.waitOpen(100)).resolves.toBeUndefined()
		expect(onError).not.toHaveBeenCalled()
		expect(peer.close).not.toHaveBeenCalled()
	})

	it('失败候选仍释放有界队列配额，后续 trickle 可继续', async () => {
		const { transport, peer, onError } = setup()
		await transport.createOffer()
		await transport.applyAnswer(encodeWebRtcEndpoint('answer', sdp()))
		peer.addIceCandidate.mockRejectedValue(new DOMException('过期的 ICE generation', 'OperationError'))
		for (let id = 0; id <= MAX_PENDING_CANDIDATES; id++) await transport.addCandidate(candidate(id))
		expect(peer.addIceCandidate).toHaveBeenCalledTimes(MAX_PENDING_CANDIDATES + 1)
		peer.addIceCandidate.mockResolvedValue(undefined)
		await transport.addCandidate(candidate(999))
		expect(peer.addIceCandidate).toHaveBeenLastCalledWith(JSON.parse(candidate(999)))
		expect(onError).not.toHaveBeenCalled()
	})

	it('单条候选报 OperationError 时仍检查连接的真实终态', async () => {
		const { transport, peer, onError } = setup()
		await transport.createOffer()
		await transport.applyAnswer(encodeWebRtcEndpoint('answer', sdp()))
		peer.addIceCandidate.mockImplementationOnce(async () => {
			peer.iceConnectionState = 'failed'
			throw new DOMException('候选失败', 'OperationError')
		})
		await expect(transport.addCandidate(candidate(1))).rejects.toThrow('连接失败')
		expect(onError).toHaveBeenCalledOnce()
	})

	it('协商与 candidate API 失败结束连接，onError 只触发一次', async () => {
		const { transport, peer, onError } = setup()
		await transport.createOffer()
		await transport.addCandidate(candidate(1))
		peer.addIceCandidate.mockRejectedValueOnce(new Error('模拟 ICE 失败'))
		await expect(transport.applyAnswer(encodeWebRtcEndpoint('answer', sdp()))).rejects.toThrow('模拟 ICE')
		expect(onError).toHaveBeenCalledOnce()
		await expect(transport.waitOpen(100)).rejects.toThrow('模拟 ICE')
		expect(peer.close).toHaveBeenCalledOnce()
	})
})

describe('waitOpen 与生命周期', () => {
	it('已打开立即 resolve，不添加计时器', async () => {
		vi.useFakeTimers()
		const { transport, peer } = setup()
		peer.channel.open()
		await expect(transport.waitOpen(1000)).resolves.toBeUndefined()
		expect(vi.getTimerCount()).toBe(0)
	})

	it('所有等待者在打开后 resolve 并清理计时器', async () => {
		vi.useFakeTimers()
		const { transport, peer } = setup()
		const first = transport.waitOpen(100)
		const second = transport.waitOpen(200)
		expect(vi.getTimerCount()).toBe(2)
		peer.channel.open()
		await Promise.all([first, second])
		expect(vi.getTimerCount()).toBe(0)
	})

	it('超时只拒绝对应 waiter，后续仍可等到打开', async () => {
		vi.useFakeTimers()
		const { transport, peer, onError } = setup()
		const timed = expect(transport.waitOpen(10)).rejects.toThrow('超时')
		const later = transport.waitOpen(100)
		await vi.advanceTimersByTimeAsync(10)
		await timed
		expect(vi.getTimerCount()).toBe(1)
		peer.channel.open()
		await later
		expect(vi.getTimerCount()).toBe(0)
		expect(onError).not.toHaveBeenCalled()
	})

	it('幂等 close 拒绝所有 waiter、清理 timer 和监听，不触发 onError', async () => {
		vi.useFakeTimers()
		const { transport, peer, onError } = setup()
		const first = expect(transport.waitOpen(100)).rejects.toThrow('关闭')
		const second = expect(transport.waitOpen(200)).rejects.toThrow('关闭')
		peer.localCandidate(1)
		await transport.addCandidate(candidate(1))
		transport.close()
		transport.close()
		await Promise.all([first, second])
		expect(vi.getTimerCount()).toBe(0)
		expect(peer.listenerCount + peer.channel.listenerCount).toBe(0)
		expect(peer.close).toHaveBeenCalledOnce()
		expect(peer.channel.close).toHaveBeenCalledOnce()
		expect(onError).not.toHaveBeenCalled()
		await expect(transport.waitOpen(10)).rejects.toThrow('关闭')
		await expect(transport.createOffer()).rejects.toThrow('关闭')
		await expect(transport.addCandidate(candidate(2))).rejects.toThrow('关闭')
		expect(() => transport.setLocalCandidateHandler(() => {})).toThrow('关闭')
		expect(() => transport.send(new Uint8Array())).toThrow('关闭')
	})

	it.each(['connection', 'ice', 'channel'])('已失败/关闭的 %s 状态立即 reject，即使错过事件', async kind => {
		vi.useFakeTimers()
		const { transport, peer, onError } = setup()
		peer.channel.readyState = 'open'
		if (kind === 'connection') peer.connectionState = 'failed'
		else if (kind === 'ice') peer.iceConnectionState = 'failed'
		else peer.channel.readyState = 'closed'
		await expect(transport.waitOpen(100)).rejects.toThrow()
		expect(vi.getTimerCount()).toBe(0)
		expect(onError).toHaveBeenCalledOnce()
		peer.channel.emit('error')
		transport.close()
		expect(onError).toHaveBeenCalledOnce()
	})

	it('failed 事件拒绝既有 waiter，disconnected 不当作终态', async () => {
		vi.useFakeTimers()
		const { transport, peer, onError } = setup()
		const waiting = expect(transport.waitOpen(100)).rejects.toThrow('失败')
		peer.iceConnectionState = 'disconnected'
		peer.emit('iceconnectionstatechange')
		expect(onError).not.toHaveBeenCalled()
		peer.connectionState = 'failed'
		peer.emit('connectionstatechange')
		await waiting
		expect(vi.getTimerCount()).toBe(0)
		expect(onError).toHaveBeenCalledOnce()
	})
})

describe('数据收发', () => {
	it('send 同步顺序分片并有界预检，拒绝时不发送部分帧', () => {
		const { transport, peer, onError } = setup()
		expect(() => transport.send(new Uint8Array([1]))).toThrow('尚未打开')
		peer.channel.open()
		transport.send(new Uint8Array(130_000).fill(7))
		transport.send(new Uint8Array())
		expect(peer.channel.sent.map(fragment => [fragment[0], fragment.length])).toEqual([[1, 60_001], [1, 60_001], [0, 10_001], [0, 1]])
		const sentCount = peer.channel.sent.length
		peer.channel.bufferedAmount = MAX_BUFFERED_BYTES - 1
		expect(() => transport.send(new Uint8Array([1]))).toThrow('溢出')
		expect(peer.channel.sent.length).toBe(sentCount)
		peer.channel.bufferedAmount = 0
		expect(() => transport.send(new Uint8Array(MAX_BUFFERED_BYTES))).toThrow('溢出')
		expect(peer.channel.sent.length).toBe(sentCount)
		expect(onError).not.toHaveBeenCalled()
	})

	it('按协商的较小 SCTP maxMessageSize 分片并保持 MORE/END 兼容', () => {
		const { transport, peer, onError } = setup()
		peer.sctp = { maxMessageSize: 16_384 }
		peer.channel.open()
		const frame = new Uint8Array(60_000).fill(7)
		transport.send(frame)
		expect(peer.channel.sent.map(fragment => [fragment[0], fragment.length])).toEqual([
			[1, 16_384], [1, 16_384], [1, 16_384], [0, 10_852],
		])
		const receiver = new FrameReassembler()
		const frames = peer.channel.sent.map(fragment => receiver.push(fragment)).filter(value => value !== undefined)
		expect(frames).toEqual([frame])
		expect(onError).not.toHaveBeenCalled()
	})

	it.each([0, Infinity, 65_536])('SCTP 上限 %s 不突破原生 60001-byte 分片限制', maxMessageSize => {
		const { transport, peer } = setup()
		peer.sctp = { maxMessageSize }
		peer.channel.open()
		transport.send(new Uint8Array(60_001))
		expect(peer.channel.sent.map(fragment => fragment.length)).toEqual([60_001, 2])
	})

	it('较小 SCTP 分片的额外头字节也进入发送预检，拒绝时不留残片', () => {
		const { transport, peer, onError } = setup()
		peer.sctp = { maxMessageSize: 16_384 }
		peer.channel.open()
		peer.channel.bufferedAmount = MAX_BUFFERED_BYTES - 32_769
		expect(() => transport.send(new Uint8Array(32_767))).toThrow('溢出')
		expect(peer.channel.sent).toEqual([])
		expect(onError).not.toHaveBeenCalled()
	})

	it('SCTP 连一个 payload 字节都装不下时预检拒绝，不发送残片或终止连接', () => {
		const { transport, peer, onError } = setup()
		peer.sctp = { maxMessageSize: 1 }
		peer.channel.open()
		expect(() => transport.send(new Uint8Array([7]))).toThrow('消息上限过小')
		expect(peer.channel.sent).toEqual([])
		expect(onError).not.toHaveBeenCalled()
	})

	it('中途 send 异常必须关闭，避免后续逻辑帧接在残片后', () => {
		const { transport, peer, onError } = setup()
		peer.channel.open()
		peer.channel.failSendAt = 1
		expect(() => transport.send(new Uint8Array(60_001))).toThrow('模拟 SCTP')
		expect(peer.channel.sent.length).toBe(1)
		expect(onError).toHaveBeenCalledOnce()
		expect(() => transport.send(new Uint8Array([1]))).toThrow('模拟 SCTP')
	})

	it('接收 ArrayBuffer 分片并允许空逻辑帧', () => {
		const { peer, onFrame } = setup()
		for (const fragment of fragmentFrame(new Uint8Array(60_001).fill(3))) peer.channel.emit('message', { data: fragment.buffer })
		peer.channel.emit('message', { data: emptyFrame() })
		expect(onFrame.mock.calls.map(([frame]) => frame.length)).toEqual([60_001, 0])
	})

	it('慢 Blob 不会被随后的 ArrayBuffer 超越', async () => {
		const { peer, onFrame } = setup()
		let release!: (buffer: ArrayBuffer) => void
		const blob = new Blob([new Uint8Array([1, 7])])
		Object.defineProperty(blob, 'arrayBuffer', { value: () => new Promise<ArrayBuffer>(resolve => { release = resolve }) })
		peer.channel.emit('message', { data: blob })
		peer.channel.emit('message', { data: new Uint8Array([0, 8]).buffer })
		peer.channel.emit('message', { data: new Uint8Array([0, 9]).buffer })
		expect(onFrame).not.toHaveBeenCalled()
		release(new Uint8Array([1, 7]).buffer)
		await microtasks()
		expect(onFrame.mock.calls.map(([frame]) => [...frame])).toEqual([[7, 8], [9]])
	})

	it('Blob 转换期间 close，转换完成后不回调', async () => {
		const { transport, peer, onFrame, onError } = setup()
		let release!: (buffer: ArrayBuffer) => void
		const blob = new Blob([new Uint8Array([0, 7])])
		Object.defineProperty(blob, 'arrayBuffer', { value: () => new Promise<ArrayBuffer>(resolve => { release = resolve }) })
		peer.channel.emit('message', { data: blob })
		transport.close()
		release(new Uint8Array([0, 7]).buffer)
		await microtasks()
		expect(onFrame).not.toHaveBeenCalled()
		expect(onError).not.toHaveBeenCalled()
	})

	it('等待 Blob 时后续消息数量有界', () => {
		const { peer, onFrame, onError } = setup()
		const blob = new Blob([new Uint8Array([0])])
		Object.defineProperty(blob, 'arrayBuffer', { value: () => new Promise(() => {}) })
		peer.channel.emit('message', { data: blob })
		for (let i = 0; i < 1024; i++) peer.channel.emit('message', { data: emptyFrame() })
		expect(onError).toHaveBeenCalledOnce()
		expect(onFrame).not.toHaveBeenCalled()
	})

	it.each(['text', new ArrayBuffer(0), new Uint8Array([2]).buffer, new Uint8Array([1]).buffer])('非法接收数据结束连接，错误仅回调一次', data => {
		const { peer, onFrame, onError } = setup()
		peer.channel.emit('message', { data })
		peer.channel.emit('message', { data: emptyFrame() })
		expect(onFrame).not.toHaveBeenCalled()
		expect(onError).toHaveBeenCalledOnce()
		expect(peer.listenerCount + peer.channel.listenerCount).toBe(0)
	})
})

const pathStats = (localType = 'host', remoteType = 'srflx', localAddress = '192.0.2.1', remoteAddress = '198.51.100.2'): Record<string, unknown>[] => [
	{ id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' },
	{ id: 'pair', type: 'candidate-pair', state: 'succeeded', localCandidateId: 'local', remoteCandidateId: 'remote' },
	{ id: 'local', type: 'local-candidate', candidateType: localType, address: localAddress },
	{ id: 'remote', type: 'remote-candidate', candidateType: remoteType, address: remoteAddress },
]

describe('路径标识不泄露 IP 地址', () => {
	it('仅由实际 selected pair 核实 P2P IPv4/IPv6', () => {
		expect(describeWebRtcPath(pathStats())).toBe('WebRTC · P2P直连(IPv4)')
		expect(describeWebRtcPath(pathStats('prflx', 'host', '2001:db8::1', '2001:db8::2'))).toBe('WebRTC · P2P直连(IPv6)')
		expect(describeWebRtcPath(pathStats('prflx', 'host', '::ffff:192.0.2.1', '::ffff:198.51.100.2'))).toBe('WebRTC · P2P直连(IPv6)')
	})

	it('支持 candidate-pair.selected，但 nominated/succeeded 不能冒充 selected', () => {
		const reports = pathStats().slice(1)
		reports[0].selected = true
		expect(describeWebRtcPath(reports)).toBe('WebRTC · P2P直连(IPv4)')
		delete reports[0].selected
		reports[0].nominated = true
		expect(describeWebRtcPath(reports)).toBe('WebRTC · 路径待确认')
	})

	it.each([['relay', 'host'], ['host', 'relay']])('任一端 %s/%s 为 relay 时标记 TURN', (local, remote) => {
		expect(describeWebRtcPath(pathStats(local, remote))).toBe('WebRTC · TURN中继')
	})

	it('未知、mDNS、缺失字段、无效地址、混合地址族或多个 selected pair 均保守处理', () => {
		for (const reports of [[], pathStats('', 'host'), pathStats('host', 'host', 'peer.local'),
			pathStats('host', 'host', '999.1.1.1'), pathStats('host', 'host', '::::'),
			pathStats('host', 'host', '192.0.2.1', '2001:db8::2'), pathStats().slice(0, 3),
			[...pathStats(), { id: 'transport2', type: 'transport', selectedCandidatePairId: 'pair2' }],
		]) expect(describeWebRtcPath(reports)).toBe('WebRTC · 路径待确认')
	})

	it('通过 getStats 输出路径；错误或已关闭只显示待确认', async () => {
		const { transport, peer } = setup()
		peer.stats = pathStats()
		await expect(transport.describePath()).resolves.toBe('WebRTC · P2P直连(IPv4)')
		peer.getStats.mockRejectedValueOnce(new Error('stats 不可用'))
		await expect(transport.describePath()).resolves.toBe('WebRTC · 路径待确认')
		transport.close()
		await expect(transport.describePath()).resolves.toBe('WebRTC · 路径待确认')
	})
})

describe('实测指标（RTT / 接收字节）', () => {
	it('只认选中的候选对，缺字段就不猜', async () => {
		const { transport, peer } = setup()
		peer.stats = [
			{ id: 'pair', type: 'candidate-pair', state: 'succeeded', nominated: true,
				currentRoundTripTime: 0.0421, bytesReceived: 123456, bytesSent: 789 },
		]
		await expect(transport.telemetry()).resolves.toEqual({ rttMs: 42, bytesReceived: 123456, bytesSent: 789 })
	})

	it('没有选中候选时返回空对象，不拿别的 pair 凑数', async () => {
		const { transport, peer } = setup()
		peer.stats = [{ id: 'pair', type: 'candidate-pair', state: 'in-progress' }]
		await expect(transport.telemetry()).resolves.toEqual({})
	})

	it('getStats 失败或已关闭时返回空对象', async () => {
		const { transport, peer } = setup()
		peer.getStats.mockRejectedValueOnce(new Error('不可用'))
		await expect(transport.telemetry()).resolves.toEqual({})
		transport.close()
		await expect(transport.telemetry()).resolves.toEqual({})
	})
})
