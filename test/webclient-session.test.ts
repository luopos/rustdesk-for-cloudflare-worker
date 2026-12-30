import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as message from '../src/message'
import * as rendezvous from '../src/rendezvous'
import { WebSession, type ConnectOptions, type SessionEvents } from '../src/webclient/session'

const cryptoMock = vi.hoisted(() => {
	const serverKey = new Uint8Array(32).fill(0x11)
	const peerSignKey = new Uint8Array(32).fill(0x22)
	const peerBoxKey = new Uint8Array(32).fill(0x33)
	const keyExchange = {
		ourPk: new Uint8Array(32).fill(0x44),
		sealedKey: new Uint8Array(48).fill(0x55),
		key: new Uint8Array(32).fill(0x66),
	}
	class FrameCipher {
		static instances: FrameCipher[] = []
		private sendSeq = 0
		private receiveSeq = 0
		readonly seal = vi.fn((plain: Uint8Array) => Uint8Array.from([0xfa, ++this.sendSeq, ...plain]))
		readonly open = vi.fn((sealed: Uint8Array) => {
			if (sealed[0] !== 0xfa || sealed[1] !== (++this.receiveSeq & 0xff)) throw new Error('模拟密文或收包序号错误')
			return sealed.slice(2)
		})
		constructor(readonly key: Uint8Array) { FrameCipher.instances.push(this) }
	}
	return {
		serverKey, peerSignKey, peerBoxKey, keyExchange, FrameCipher,
		initCrypto: vi.fn(async () => {}),
		ed25519PublicKey: vi.fn((_key: string) => serverKey),
		randomBytes: vi.fn((length: number) => new Uint8Array(length).fill(7)),
		createSymmetricKeyMsg: vi.fn((_peerKey: Uint8Array) => keyExchange),
		verifySigned: vi.fn((signed: Uint8Array, signer: Uint8Array) => {
			if (signed[0] !== 0x53 || signed[1] !== signer[0]) throw new Error('模拟签名校验失败')
			return signed.slice(2)
		}),
	}
})

// 路径必须解析到 session.ts 的 ./crypto；不加载真实 sodium 或其异步 worker。
vi.mock('../src/webclient/crypto', () => cryptoMock)

const rtcMock = vi.hoisted(() => {
	type FrameHandler = (frame: Uint8Array) => void
	type ErrorHandler = (error: Error) => void
	const state = {
		offer: { endpoint: 'webrtc://deterministic-offer', sessionKey: 'sha-256 LOCAL-SESSION-KEY' },
		remoteFingerprint: 'sha-256 REMOTE-SIGNED-FINGERPRINT',
		path: 'WebRTC · P2P直连(IPv6)',
		telemetry: undefined as { rttMs?: number; bytesReceived?: number } | undefined,
		pendingOpen: false,
		candidateError: null as Error | null,
		onOpen: (_rtc: WebRtcTransport) => {},
		onSend: (_rtc: WebRtcTransport, _frame: Uint8Array) => {},
		makeOffer: async () => state.offer,
	}
	class WebRtcTransport {
		static instances: WebRtcTransport[] = []
		remoteFingerprint = ''
		closed = false
		readonly sent: Uint8Array[] = []
		private localCandidateHandler?: (candidate: string) => void
		private settleOpen?: (error?: Error) => void
		readonly createOffer = vi.fn(() => state.makeOffer())
		readonly applyAnswer = vi.fn(async (_answer: string) => { this.remoteFingerprint = state.remoteFingerprint })
		readonly addCandidate = vi.fn(async (_candidate: string) => {
			if (state.candidateError) throw state.candidateError
		})
		readonly setLocalCandidateHandler = vi.fn((handler: (candidate: string) => void) => { this.localCandidateHandler = handler })
		readonly waitOpen = vi.fn((timeoutMs: number) => new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => this.settleOpen?.(new Error('模拟 DataChannel 打开超时')), timeoutMs)
			this.settleOpen = error => {
				clearTimeout(timer)
				this.settleOpen = undefined
				if (error) reject(error)
				else { state.onOpen(this); resolve() }
			}
			if (!state.pendingOpen) this.open()
		}))
		readonly describePath = vi.fn(async () => state.path)
		readonly telemetry = vi.fn(async () => state.telemetry ?? {})
		readonly send = vi.fn((frame: Uint8Array) => {
			if (this.closed) throw new Error('模拟 WebRTC 已关闭')
			this.sent.push(frame.slice())
			state.onSend(this, frame)
		})
		readonly close = vi.fn(() => {
			if (this.closed) return
			this.closed = true
			this.settleOpen?.(new Error('模拟 WebRTC 已关闭'))
		})
		constructor(private readonly onFrame: FrameHandler, private readonly onError: ErrorHandler) {
			WebRtcTransport.instances.push(this)
		}
		open(): void { this.settleOpen?.() }
		receive(frame: Uint8Array): void { if (!this.closed) this.onFrame(frame) }
		fail(error: Error): void { this.onError(error); this.close() }
		localCandidate(candidate: string): void { this.localCandidateHandler?.(candidate) }
	}
	return {
		state, WebRtcTransport,
		verifyDtlsFingerprint: vi.fn((signed: string, actual: string) => {
			if (!signed || signed !== actual) throw new Error('模拟 DTLS 指纹不匹配')
		}),
	}
})

vi.mock('../src/webclient/webrtc', () => ({
	PATH_UNKNOWN: 'WebRTC · 路径待确认',
	WebRtcTransport: rtcMock.WebRtcTransport,
	// 跟真实实现同语义：全局没有构造函数就返回 undefined。
	resolvePeerConnection: () => (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection,
	verifyDtlsFingerprint: rtcMock.verifyDtlsFingerprint,
}))

const options: ConnectOptions = {
	id: '123456789', password: 'Correct-Horse9', serverKey: 'deterministic-server-public-key',
	origin: 'https://session.test',
}
const challenge = message.Hash.create({ salt: 'salt-abc', challenge: 'challenge-xyz' })
const expectedProof = Uint8Array.from(
	'cbc96ba4f6245fdb5621770b1cd8d9a6493c4fea7ad692b02c5254cbbb00f455'.match(/../g)!,
	byte => Number.parseInt(byte, 16),
)
const localCandidate = JSON.stringify({ candidate: 'candidate:local', sdpMid: '0', sdpMLineIndex: 0 })
const remoteCandidate = JSON.stringify({ candidate: 'candidate:remote', sdpMid: '0', sdpMLineIndex: 0 })
const answer = 'webrtc://deterministic-answer'
const peerInfo = message.PeerInfo.create({
	username: '测试设备', platform: 'Windows', currentDisplay: 1,
	displays: [message.DisplayInfo.create({ width: 1280, height: 720 }), message.DisplayInfo.create({ width: 1920, height: 1080 })],
})
const signed = (payload: Uint8Array, signer: Uint8Array) => Uint8Array.from([0x53, signer[0], ...payload])
const signedPeerKey = () => signed(rendezvous.IdPk.toBinary(rendezvous.IdPk.create({
	id: options.id, pk: cryptoMock.peerSignKey,
})), cryptoMock.serverKey)
const identity = (fingerprint = rtcMock.state.remoteFingerprint) => message.Message.toBinary(message.Message.create({
	union: { oneofKind: 'signedId', signedId: message.SignedId.create({
		id: signed(rendezvous.IdPk.toBinary(rendezvous.IdPk.create({
			id: options.id, pk: cryptoMock.peerBoxKey, dtlsFingerprint: fingerprint,
		})), cryptoMock.peerSignKey),
	}) },
}))
const encodeMessage = (payload: message.Message) => message.Message.toBinary(payload)
const encrypted = (plain: Uint8Array, sequence: number) => {
	const sealed = new Uint8Array(plain.byteLength + 2)
	sealed.set([0xfa, sequence])
	sealed.set(plain, 2)
	return sealed
}
const microtasks = async () => { for (let index = 0; index < 20; index++) await Promise.resolve() }
function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>(done => { resolve = done })
	return { promise, resolve }
}

const network = {
	autoOpen: true,
	onSend: (_socket: MockWebSocket, _bytes: Uint8Array) => {},
}
class MockWebSocket {
	static readonly OPEN = 1
	static instances: MockWebSocket[] = []
	readyState = 0
	bufferedAmount = 0
	binaryType = 'blob'
	onopen: (() => void) | null = null
	onerror: (() => void) | null = null
	onclose: (() => void) | null = null
	onmessage: ((event: { data: ArrayBuffer }) => void) | null = null
	readonly sent: Uint8Array[] = []
	readonly send = vi.fn((data: Uint8Array | ArrayBuffer) => {
		if (this.readyState !== MockWebSocket.OPEN) throw new Error('模拟 WebSocket 未打开')
		const bytes = new Uint8Array(data).slice()
		this.sent.push(bytes)
		network.onSend(this, bytes)
	})
	readonly close = vi.fn(() => {
		if (this.readyState === 3) return
		this.readyState = 3
		this.onclose?.()
	})
	constructor(readonly url: string) {
		MockWebSocket.instances.push(this)
		if (network.autoOpen) queueMicrotask(() => this.open())
	}
	open(): void {
		if (this.readyState !== 0) return
		this.readyState = MockWebSocket.OPEN
		this.onopen?.()
	}
	receive(bytes: Uint8Array): void {
		if (this.readyState === MockWebSocket.OPEN) this.onmessage?.({ data: new Uint8Array(bytes).buffer as ArrayBuffer })
	}
	packet(packet: rendezvous.RendezvousMessage): void { this.receive(rendezvous.RendezvousMessage.toBinary(packet)) }
}

type DirectReply = 'answer' | 'missing-answer' | 'silent' | 'candidate-error' | 'ice-error'
interface ServerOptions {
	direct?: DirectReply
	answerKind?: 'punchHoleResponse' | 'relayResponse'
	answerDelayMs?: number
	loginError?: string
	holdLogin?: boolean
	barePeerInfo?: boolean
	/** 覆盖登录结果里的 PeerInfo；不传则沿用固定 fixture。 */
	peer?: message.PeerInfo
	directFingerprint?: string
}
function installServer(config: ServerOptions = {}) {
	const requests: { socket: MockWebSocket; request: rendezvous.PunchHoleRequest }[] = []
	const relayPairings: rendezvous.RequestRelay[] = []
	const clientMessages: { channel: 'rtc' | 'relay'; payload: message.Message; raw: Uint8Array }[] = []
	const pendingLogin: (() => void)[] = []
	const relaySequences = new Map<MockWebSocket, number>()
	const loginPeer = config.peer ?? peerInfo
	const loginResult = () => message.Message.create({ union: config.loginError ? {
		oneofKind: 'loginResponse', loginResponse: message.LoginResponse.create({
			union: { oneofKind: 'error', error: config.loginError },
		}),
	} : config.barePeerInfo ? { oneofKind: 'peerInfo', peerInfo: loginPeer } : {
		oneofKind: 'loginResponse', loginResponse: message.LoginResponse.create({ union: { oneofKind: 'peerInfo', peerInfo: loginPeer } }),
	} })
	function respondToClient(channel: 'rtc' | 'relay', raw: Uint8Array, receive: (plain: Uint8Array) => void) {
		const plain = channel === 'relay' && raw[0] === 0xfa ? raw.slice(2) : raw
		const payload = message.Message.fromBinary(plain)
		clientMessages.push({ channel, payload, raw: raw.slice() })
		if (payload.union.oneofKind === 'publicKey') {
			// public_key 发送返回后才安装 FrameCipher，模拟下一次网络收包。
			queueMicrotask(() => receive(encodeMessage(message.Message.create({ union: { oneofKind: 'hash', hash: challenge } }))))
		} else if (payload.union.oneofKind === 'loginRequest') {
			const respond = () => receive(encodeMessage(loginResult()))
			if (config.holdLogin) pendingLogin.push(respond)
			else queueMicrotask(respond)
		}
	}
	rtcMock.state.onOpen = rtc => rtc.receive(identity(config.directFingerprint))
	rtcMock.state.onSend = (rtc, raw) => respondToClient('rtc', raw, plain => rtc.receive(plain))
	network.onSend = (socket, raw) => {
		if (socket.url.endsWith('/ws/id')) {
			const packet = rendezvous.RendezvousMessage.fromBinary(raw)
			if (packet.union.oneofKind !== 'punchHoleRequest') return
			const request = packet.union.punchHoleRequest
			requests.push({ socket, request })
			if (request.forceRelay) {
				socket.packet(rendezvous.RendezvousMessage.create({ union: { oneofKind: 'relayResponse', relayResponse: rendezvous.RelayResponse.create({
					uuid: 'fresh-relay-uuid', relayServer: 'relay.session.test', socketAddr: new Uint8Array([1, 2, 3, 4]),
					union: { oneofKind: 'pk', pk: signedPeerKey() },
				}) } }))
				return
			}
			const rtc = rtcMock.WebRtcTransport.instances[0]
			if (config.direct === 'silent') return
			if (config.direct === 'ice-error') { rtc.fail(new Error('模拟 ICE 连接失败')); return }
			if (config.direct === 'candidate-error') {
				socket.packet(rendezvous.RendezvousMessage.create({ union: { oneofKind: 'iceCandidate', iceCandidate: rendezvous.IceCandidate.create({
					id: options.id, sessionKey: rtcMock.state.offer.sessionKey, candidate: remoteCandidate,
				}) } }))
				return
			}
			const webrtcSdpAnswer = config.direct === 'missing-answer' ? '' : answer
			const respond = () => socket.packet(rendezvous.RendezvousMessage.create({ union: config.answerKind === 'relayResponse' ? {
				oneofKind: 'relayResponse', relayResponse: rendezvous.RelayResponse.create({
					webrtcSdpAnswer, union: { oneofKind: 'pk', pk: signedPeerKey() },
				}),
			} : {
				oneofKind: 'punchHoleResponse', punchHoleResponse: rendezvous.PunchHoleResponse.create({ webrtcSdpAnswer, pk: signedPeerKey() }),
			} }))
			if (config.answerDelayMs) setTimeout(respond, config.answerDelayMs)
			else respond()
		} else if (!relaySequences.has(socket)) {
			const packet = rendezvous.RendezvousMessage.fromBinary(raw)
			if (packet.union.oneofKind !== 'requestRelay') throw new Error('模拟中继首包必须配对')
			relayPairings.push(packet.union.requestRelay)
			relaySequences.set(socket, 0)
			socket.receive(identity())
		} else {
			respondToClient('relay', raw, plain => {
				const sequence = relaySequences.get(socket)! + 1
				relaySequences.set(socket, sequence)
				socket.receive(encrypted(plain, sequence))
			})
		}
	}
	return { requests, relayPairings, clientMessages, pendingLogin }
}

const sessions: WebSession[] = []
function setup(overrides: Partial<ConnectOptions> = {}) {
	const events = {
		onStatus: vi.fn<SessionEvents['onStatus']>(), onPeerInfo: vi.fn<SessionEvents['onPeerInfo']>(),
		onVideoFrame: vi.fn<SessionEvents['onVideoFrame']>(), onCursor: vi.fn<SessionEvents['onCursor']>(),
		onClipboard: vi.fn<SessionEvents['onClipboard']>(), onClosed: vi.fn<SessionEvents['onClosed']>(),
		onTransport: vi.fn<NonNullable<SessionEvents['onTransport']>>(),
		onNotice: vi.fn<NonNullable<SessionEvents['onNotice']>>(),
	}
	const session = new WebSession({ ...options, ...overrides }, events)
	sessions.push(session)
	return { session, events }
}
function expectLogin(server: ReturnType<typeof installServer>, channel: 'rtc' | 'relay') {
	const logins = server.clientMessages.filter(entry => entry.payload.union.oneofKind === 'loginRequest')
	expect(logins).toHaveLength(1)
	expect(logins[0].channel).toBe(channel)
	const union = logins[0].payload.union
	if (union.oneofKind !== 'loginRequest') throw new Error('缺少登录请求')
	expect(union.loginRequest).toMatchObject({ username: options.id, password: expectedProof, myId: '777777', version: '1.5.3' })
	expect(cryptoMock.ed25519PublicKey).toHaveBeenCalledWith(options.serverKey)
	return union.loginRequest
}
function expectPublicKey(server: ReturnType<typeof installServer>, channel: 'rtc' | 'relay') {
	const exchanges = server.clientMessages.filter(entry => entry.payload.union.oneofKind === 'publicKey')
	expect(exchanges).toHaveLength(1)
	expect(exchanges[0].channel).toBe(channel)
	expect(exchanges[0].raw).toEqual(encodeMessage(exchanges[0].payload))
	expect(exchanges[0].payload.union).toEqual({ oneofKind: 'publicKey', publicKey: message.PublicKey.create({
		asymmetricValue: cryptoMock.keyExchange.ourPk, symmetricValue: cryptoMock.keyExchange.sealedKey, kxVersion: 0,
	}) })
	expect(cryptoMock.createSymmetricKeyMsg).toHaveBeenCalledWith(cryptoMock.peerBoxKey)
	expect(cryptoMock.verifySigned).toHaveBeenCalledWith(signedPeerKey(), cryptoMock.serverKey)
	expect(cryptoMock.verifySigned).toHaveBeenCalledWith(expect.any(Uint8Array), cryptoMock.peerSignKey)
}

beforeEach(() => {
	vi.clearAllMocks()
	cryptoMock.FrameCipher.instances = []
	cryptoMock.initCrypto.mockImplementation(async () => {})
	rtcMock.WebRtcTransport.instances = []
	rtcMock.state.path = 'WebRTC · P2P直连(IPv6)'
	rtcMock.state.telemetry = undefined
	rtcMock.state.pendingOpen = false
	rtcMock.state.candidateError = null
	rtcMock.state.makeOffer = async () => rtcMock.state.offer
	rtcMock.state.onOpen = () => {}
	rtcMock.state.onSend = () => {}
	MockWebSocket.instances = []
	network.autoOpen = true
	network.onSend = () => {}
	vi.stubGlobal('WebSocket', MockWebSocket)
	vi.stubGlobal('RTCPeerConnection', class {})
})
afterEach(async () => {
	for (const session of sessions.splice(0)) session.close()
	for (const socket of MockWebSocket.instances) socket.close()
	await microtasks()
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

describe('WebSession 的 WebRTC 会话集成', () => {
	it.each([
		['punchHoleResponse', 'WebRTC · P2P直连(IPv6)'],
		['relayResponse', 'WebRTC · TURN中继'],
	] as const)('处理 %s，认证后报告实际 %s 而不是按信令类型猜测', async (answerKind, path) => {
		rtcMock.state.path = path
		const server = installServer({ answerKind })
		const { session, events } = setup()
		await session.connect()
		const rtc = rtcMock.WebRtcTransport.instances[0]
		expect(server.requests).toHaveLength(1)
		expect(server.requests[0].request).toMatchObject({
			id: options.id, licenceKey: options.serverKey, forceRelay: false, webrtcSdpOffer: rtcMock.state.offer.endpoint,
		})
		expect(rtc.applyAnswer).toHaveBeenCalledExactlyOnceWith(answer)
		expect(rtc.waitOpen).toHaveBeenCalledWith(expect.any(Number))
		expect(rtcMock.verifyDtlsFingerprint).toHaveBeenCalledExactlyOnceWith(rtcMock.state.remoteFingerprint, rtc.remoteFingerprint)
		expectPublicKey(server, 'rtc')
		// 直连带宽够，起步就是均衡档，不压帧率。
		expect(expectLogin(server, 'rtc').option).toMatchObject({
			imageQuality: message.ImageQuality.Balanced, customFps: 0,
		})
		expect(events.onNotice).not.toHaveBeenCalled()
		expect(cryptoMock.FrameCipher.instances).toHaveLength(0)
		expect(events.onPeerInfo).toHaveBeenCalledExactlyOnceWith(peerInfo)
		expect(events.onStatus).toHaveBeenCalledWith('connected', '已连接')
		expect(session.remoteSize).toEqual({ width: 1920, height: 1080 })
		expect(session.transport).toEqual({ path })
		expect(events.onTransport).toHaveBeenCalledWith({ path })
		expect(server.relayPairings).toHaveLength(0)
		expect(MockWebSocket.instances.map(socket => socket.url)).toEqual(['wss://session.test/ws/id'])

		session.mouse(0, 12, 34)
		expect(message.Message.fromBinary(rtc.sent.at(-1)!).union.oneofKind).toBe('mouseEvent')
		rtc.receive(encodeMessage(message.Message.create({ union: { oneofKind: 'clipboard', clipboard: message.Clipboard.create({
			content: new TextEncoder().encode('来自 DTLS 通道'), compress: false,
		}) } })))
		await microtasks()
		expect(events.onClipboard).toHaveBeenCalledWith('来自 DTLS 通道')
		expect(events.onClosed).not.toHaveBeenCalled()
	})

	it('SDP answer 延迟 12 秒仍在 25 秒总预算内完成直连并上报各协商阶段', async () => {
		vi.useFakeTimers()
		const server = installServer({ answerDelayMs: 12_000 })
		const { session, events } = setup()
		const connecting = session.connect()
		await microtasks()
		expect(server.requests).toHaveLength(1)
		expect(events.onStatus).toHaveBeenLastCalledWith('direct', 'WebRTC：等待SDP应答（失败自动中继）')
		await vi.advanceTimersByTimeAsync(11_999)
		expect(server.requests.map(({ request }) => request.forceRelay)).toEqual([false])
		expect(rtcMock.WebRtcTransport.instances[0].applyAnswer).not.toHaveBeenCalled()
		expect(events.onTransport).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(1)
		await connecting
		expect(server.requests.map(({ request }) => request.forceRelay)).toEqual([false])
		expect(rtcMock.WebRtcTransport.instances[0].waitOpen).toHaveBeenCalledExactlyOnceWith(13_000)
		expect(events.onStatus.mock.calls.filter(([status]) => status === 'direct').map(([, detail]) => detail)).toEqual([
			'WebRTC：创建offer（失败自动中继）',
			'WebRTC：连接信令（失败自动中继）',
			'WebRTC：等待SDP应答（失败自动中继）',
			'WebRTC：应用SDP（失败自动中继）',
			'WebRTC：等待ICE数据通道（失败自动中继）',
			'WebRTC：验证身份（失败自动中继）',
		])
		expectPublicKey(server, 'rtc')
		expectLogin(server, 'rtc')
		expect(session.transport).toEqual({ path: rtcMock.state.path })
		expect(server.relayPairings).toHaveLength(0)
	})

	it('SDP offer 保留原始会话 key，本地 ICE 带 key，远端只接收同一会话的 ICE', async () => {
		rtcMock.state.pendingOpen = true
		const server = installServer()
		const { session } = setup()
		const connecting = session.connect()
		await vi.waitFor(() => expect(rtcMock.WebRtcTransport.instances[0]?.waitOpen).toHaveBeenCalled())
		const rtc = rtcMock.WebRtcTransport.instances[0]
		const socket = server.requests[0].socket
		rtc.localCandidate(localCandidate)
		const outbound = socket.sent.map(frame => rendezvous.RendezvousMessage.fromBinary(frame))
		expect(outbound[1].union).toEqual({ oneofKind: 'iceCandidate', iceCandidate: rendezvous.IceCandidate.create({
			id: options.id, sessionKey: rtcMock.state.offer.sessionKey, candidate: localCandidate,
		}) })
		for (const sessionKey of ['另一条会话的 key', '', rtcMock.state.offer.sessionKey]) {
			socket.packet(rendezvous.RendezvousMessage.create({ union: { oneofKind: 'iceCandidate', iceCandidate: rendezvous.IceCandidate.create({
				id: options.id, sessionKey, candidate: remoteCandidate,
			}) } }))
		}
		await microtasks()
		expect(rtc.addCandidate).toHaveBeenCalledExactlyOnceWith(remoteCandidate)
		rtc.open()
		await connecting
		expectLogin(server, 'rtc')
	})

	it('只收到 SDP answer 尚未建立 DataChannel 时不报告 transport 或认证成功', async () => {
		rtcMock.state.pendingOpen = true
		installServer()
		const { session, events } = setup()
		const connecting = session.connect()
		await vi.waitFor(() => expect(rtcMock.WebRtcTransport.instances[0]?.waitOpen).toHaveBeenCalled())
		expect(events.onTransport).not.toHaveBeenCalled()
		expect(events.onPeerInfo).not.toHaveBeenCalled()
		expect(events.onStatus).not.toHaveBeenCalledWith('connected', expect.anything())
		rtcMock.WebRtcTransport.instances[0].open()
		await connecting
		expect(events.onTransport).toHaveBeenCalledWith({ path: rtcMock.state.path })
	})

	it('定时刷新一时拿不到选中候选时，不把已确认的直连改回「路径待确认」', async () => {
		vi.useFakeTimers()
		installServer()
		const { session } = setup()
		await session.connect()
		expect(session.transport.path).toBe('WebRTC · P2P直连(IPv6)')
		rtcMock.state.path = 'WebRTC · 路径待确认'
		await vi.advanceTimersByTimeAsync(5000)
		expect(session.transport.path).toBe('WebRTC · P2P直连(IPv6)')
		// 真的换了路径（比如落到 TURN）还是要如实更新。
		rtcMock.state.path = 'WebRTC · TURN中继'
		await vi.advanceTimersByTimeAsync(5000)
		expect(session.transport.path).toBe('WebRTC · TURN中继')
		session.close()
	})

	it('吞吐以累计字节的采样差显示真实 Mbps，首次采样不伪造速率', async () => {
		vi.useFakeTimers()
		rtcMock.state.telemetry = { rttMs: 42, bytesReceived: 1_000_000 }
		installServer()
		const { session, events } = setup()
		await session.connect()
		await microtasks()
		expect(session.transport.detail).toBe('42ms')
		// 5 秒增加 625000 字节 = 5000000 bits / 5s = 1 Mbps，不是 1000 Mbps。
		rtcMock.state.telemetry = { rttMs: 40, bytesReceived: 1_625_000 }
		await vi.advanceTimersByTimeAsync(5000)
		expect(session.transport.detail).toBe('40ms · 1.0Mbps')
		expect(events.onTransport).toHaveBeenLastCalledWith({ path: rtcMock.state.path, detail: '40ms · 1.0Mbps' })
		rtcMock.state.telemetry = { bytesReceived: 2_875_000 }
		await vi.advanceTimersByTimeAsync(5000)
		expect(session.transport.detail).toBe('2.0Mbps')
		rtcMock.state.telemetry = { bytesReceived: 100 }
		await vi.advanceTimersByTimeAsync(5000)
		expect(session.transport.detail).toBe('0.0Mbps')
		session.close()
		expect(vi.getTimerCount()).toBe(0)
	})

	it('直接 PeerInfo 也完成认证，后续定时 transport 更新在 close 后停止', async () => {
		vi.useFakeTimers()
		installServer({ barePeerInfo: true })
		const { session, events } = setup()
		await session.connect()
		expect(events.onPeerInfo).toHaveBeenCalledExactlyOnceWith(peerInfo)
		rtcMock.state.path = 'WebRTC · TURN中继'
		await vi.advanceTimersByTimeAsync(5000)
		expect(session.transport).toEqual({ path: 'WebRTC · TURN中继' })
		session.close()
		const reports = events.onTransport.mock.calls.length
		await vi.advanceTimersByTimeAsync(30_000)
		expect(events.onTransport).toHaveBeenCalledTimes(reports)
		expect(vi.getTimerCount()).toBe(0)
	})
})

describe('WebSession 自动回退仍执行原认证和 FrameCipher', () => {
	it.each([
		['不支持 RTC', undefined, '未提供 WebRTC 接口', undefined],
		['没有 answer', 'missing-answer', '未提供 WebRTC 应答', '等待SDP应答'],
		['ICE candidate 被拒绝', 'candidate-error', '模拟 ICE candidate 无效', '等待SDP应答'],
		['ICE 连接失败', 'ice-error', '模拟 ICE 连接失败', '等待SDP应答'],
		['等待 answer 超时', 'silent', '超时', '等待SDP应答'],
		// 总协商 deadline 会先 close RTC，waitOpen 可因此报告关闭而非自身超时。
		['等待 DataChannel 超时', 'answer', /超时|关闭/, '等待ICE数据通道'],
	] as const)('%s 时重新申请强制 WS relay，保留挑战响应与有序加解密', async (label, direct, reason, stage) => {
		vi.useFakeTimers()
		if (direct === undefined) vi.stubGlobal('RTCPeerConnection', undefined)
		if (direct === 'candidate-error') rtcMock.state.candidateError = new Error('模拟 ICE candidate 无效')
		if (label === '等待 DataChannel 超时') rtcMock.state.pendingOpen = true
		const server = installServer({ direct })
		const { session, events } = setup()
		const connecting = session.connect()
		if (direct === 'silent' || rtcMock.state.pendingOpen) {
			await microtasks()
			expect(server.requests).toHaveLength(1)
			if (rtcMock.state.pendingOpen) expect(rtcMock.WebRtcTransport.instances[0]?.waitOpen).toHaveBeenCalled()
			expect(events.onTransport).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(24_999)
			expect(server.requests.map(({ request }) => request.forceRelay)).toEqual([false])
			expect(events.onTransport).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(1)
		}
		await connecting
		expect(server.requests.map(({ request }) => request.forceRelay)).toEqual(direct === undefined ? [true] : [false, true])
		const retry = server.requests.at(-1)!
		expect(retry.request).toMatchObject({ id: options.id, licenceKey: options.serverKey, forceRelay: true, webrtcSdpOffer: '' })
		if (direct !== undefined) {
			expect(retry.socket).not.toBe(server.requests[0].socket)
			expect(server.requests[0].socket.readyState).toBe(3)
			expect(rtcMock.WebRtcTransport.instances[0].close).toHaveBeenCalled()
			expect(rtcMock.WebRtcTransport.instances[0].sent).toHaveLength(0)
		} else expect(rtcMock.WebRtcTransport.instances).toHaveLength(0)
		expect(server.relayPairings).toEqual([rendezvous.RequestRelay.create({
			id: options.id, uuid: 'fresh-relay-uuid', relayServer: 'relay.session.test', socketAddr: new Uint8Array([1, 2, 3, 4]),
			licenceKey: options.serverKey, secure: true,
		})])
		expectPublicKey(server, 'relay')
		// 中继带宽窄，起步必须是轻量档，否则一上来就卡成幻灯片。
		expect(expectLogin(server, 'relay').option).toMatchObject({
			imageQuality: message.ImageQuality.Low, customFps: 15,
		})
		expect(events.onNotice).toHaveBeenCalledWith(expect.stringContaining('已按低画质 / 15 FPS 起步'))
		expect(rtcMock.verifyDtlsFingerprint).not.toHaveBeenCalled()
		expect(cryptoMock.FrameCipher.instances).toHaveLength(1)
		const cipher = cryptoMock.FrameCipher.instances[0]
		expect(cipher.key).toEqual(cryptoMock.keyExchange.key)
		expect(cipher.seal).toHaveBeenCalledTimes(1)
		expect(cipher.open).toHaveBeenCalledTimes(2)
		expect(events.onPeerInfo).toHaveBeenCalledExactlyOnceWith(peerInfo)
		expect(events.onStatus).toHaveBeenCalledWith('connected', '已连接')
		expect(session.transport.path).toBe('WebSocket · CF中继')
		const reasonPattern = typeof reason === 'string' ? new RegExp(reason) : reason
		expect(session.transport.fallbackReason).toMatch(reasonPattern)
		if (stage) expect(session.transport.fallbackReason).toMatch(new RegExp(`^WebRTC \\[${stage}\\]：`))
		if (direct === 'silent') {
			expect(session.transport.fallbackReason).toContain('WebRTC 直连协商超时（等待SDP应答，')
		}
		expect(events.onTransport).toHaveBeenCalledWith({ path: 'WebSocket · CF中继', fallbackReason: expect.stringMatching(reasonPattern) })

		const relay = MockWebSocket.instances.find(socket => socket.url.endsWith('/ws/relay'))!
		expect(relay.sent[2][0]).toBe(0xfa)
		expect(relay.sent[2][1]).toBe(1)
		session.mouse(0, 20, 40)
		expect(cipher.seal).toHaveBeenCalledTimes(2)
		expect(relay.sent.at(-1)?.slice(0, 2)).toEqual(new Uint8Array([0xfa, 2]))
		relay.receive(encrypted(encodeMessage(message.Message.create({ union: { oneofKind: 'clipboard', clipboard: message.Clipboard.create({
			content: new TextEncoder().encode('中继认证后的数据'),
		}) } })), 3))
		await microtasks()
		expect(cipher.open).toHaveBeenCalledTimes(3)
		expect(cryptoMock.FrameCipher.instances).toHaveLength(1)
		expect(events.onClipboard).toHaveBeenCalledWith('中继认证后的数据')
		expect(events.onClosed).not.toHaveBeenCalled()
	})

	it('签名身份里的 DTLS 指纹不匹配时不向 RTC 发送 publicKey 或密码', async () => {
		const server = installServer({ directFingerprint: 'sha-256 OTHER-FINGERPRINT' })
		const { session } = setup()
		await session.connect()
		expect(rtcMock.verifyDtlsFingerprint).toHaveBeenCalledWith('sha-256 OTHER-FINGERPRINT', rtcMock.state.remoteFingerprint)
		expect(rtcMock.WebRtcTransport.instances[0].sent).toHaveLength(0)
		expect(server.requests.map(({ request }) => request.forceRelay)).toEqual([false, true])
		expectPublicKey(server, 'relay')
		expectLogin(server, 'relay')
		expect(session.transport.fallbackReason).toContain('WebRTC [验证身份]：模拟 DTLS 指纹不匹配')
	})
})

describe('WebSession 有界接收与发送积压', () => {
	// 仅检查队列引用释放/计数；其余断言都经真实 session 回调与 mock 网络驱动。
	function inspectQueue(session: WebSession, name: 'relayQueue' | 'signalQueue' = 'relayQueue') {
		const queue = (session as unknown as Record<typeof name, {
			frames: Uint8Array[]; queuedBytes: number; waiters: unknown[]
			failed: boolean; failure: Error | null
		}>)[name]
		if (!queue) throw new Error('测试缺少接收队列')
		return queue
	}
	function clipboard(text: string) {
		return encodeMessage(message.Message.create({ union: { oneofKind: 'clipboard', clipboard: message.Clipboard.create({
			content: new TextEncoder().encode(text),
		}) } }))
	}

	it('低于容量的密文突发严格 FIFO，消费后字节计数归零并可重复使用容量', async () => {
		installServer()
		const { session, events } = setup({ preferDirect: false })
		await session.connect()
		const relay = MockWebSocket.instances.find(socket => socket.url.endsWith('/ws/relay'))!
		const cipher = cryptoMock.FrameCipher.instances[0]
		const queue = inspectQueue(session)
		const expected: string[] = []
		let sequence = 3
		for (let batch = 0; batch < 2; batch++) {
			for (let index = 0; index < 64; index++) {
				const text = `批次 ${batch} 帧 ${index}`
				expected.push(text)
				relay.receive(encrypted(clipboard(text), sequence++))
			}
			expect(queue.frames.length).toBeGreaterThan(0)
			expect(queue.queuedBytes).toBeGreaterThan(0)
			for (let index = 0; index < 8; index++) await microtasks()
			expect(events.onClipboard.mock.calls.map(([text]) => text)).toEqual(expected)
			expect(queue.frames).toHaveLength(0)
			expect(queue.queuedBytes).toBe(0)
		}
		expect(cipher.open).toHaveBeenCalledTimes(130)
		expect(queue.failed).toBe(false)
		expect(events.onClosed).not.toHaveBeenCalled()
	})

	it.each(['rtc', 'relay'] as const)('%s 超过 256 帧排队即关闭，清引用，失败后不能再入队或解密', async channel => {
		vi.useFakeTimers()
		installServer()
		const { session, events } = setup({ preferDirect: channel === 'rtc' })
		await session.connect()
		const queue = inspectQueue(session)
		const relay = MockWebSocket.instances.find(socket => socket.url.endsWith('/ws/relay'))
		const rtc = rtcMock.WebRtcTransport.instances[0]
		const lateMessage = relay?.onmessage
		const frame = clipboard('容量突发')
		// 一个 waiter 立即取得首帧，其余 256 帧允许排队，下一帧必须终止而不是覆盖旧密文。
		for (let index = 0; index < 258; index++) {
			if (channel === 'rtc') rtc.receive(frame)
			else relay!.receive(encrypted(frame, index + 3))
		}
		expect(queue.failed).toBe(true)
		expect(queue.failure?.message).toContain('接收队列积压超过限制')
		expect(queue.frames).toHaveLength(0)
		expect(queue.queuedBytes).toBe(0)
		expect(queue.waiters).toHaveLength(0)
		if (channel === 'rtc') expect(rtc.closed).toBe(true)
		else {
			expect(relay!.readyState).toBe(3)
			expect(relay!.onmessage).toBeNull()
			const opens = cryptoMock.FrameCipher.instances[0].open.mock.calls.length
			lateMessage?.({ data: encrypted(frame, 261).buffer as ArrayBuffer })
			expect(cryptoMock.FrameCipher.instances[0].open).toHaveBeenCalledTimes(opens)
		}
		await microtasks()
		expect(events.onClosed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('接收队列积压超过限制'))
		expect(events.onClipboard).not.toHaveBeenCalled()
		expect(MockWebSocket.instances.every(socket => socket.readyState === 3)).toBe(true)
		expect(vi.getTimerCount()).toBe(0)
	})

	it('单个 12MiB 大帧不会误拒绝，总字节超过 32MiB 则立即关闭而非继续累积', async () => {
		vi.useFakeTimers()
		installServer()
		const { session, events } = setup({ preferDirect: false })
		await session.connect()
		const queue = inspectQueue(session)
		const relay = MockWebSocket.instances.find(socket => socket.url.endsWith('/ws/relay'))!
		const lateMessage = relay.onmessage!
		// 首帧占住 waiter，随后三个 12MiB 帧在消费者恢复前形成字节积压。
		relay.receive(encrypted(clipboard('首帧'), 3))
		const large = new Uint8Array(12 * 1024 * 1024)
		relay.receive(encrypted(large, 4))
		expect(queue.failed).toBe(false)
		expect(queue.queuedBytes).toBe(large.byteLength)
		relay.receive(encrypted(large, 5))
		expect(queue.queuedBytes).toBe(large.byteLength * 2)
		relay.receive(encrypted(large, 6))
		expect(relay.readyState).toBe(3)
		expect(queue.frames).toHaveLength(0)
		expect(queue.queuedBytes).toBe(0)
		lateMessage({ data: encrypted(clipboard('迟到帧'), 7).buffer as ArrayBuffer })
		expect(cryptoMock.FrameCipher.instances[0].open).toHaveBeenCalledTimes(6)
		await microtasks()
		expect(events.onClosed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('接收队列积压超过限制'))
		expect(events.onClipboard).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
	})

	it('单帧超过 32MiB 即使有 waiter 也失败，并拒绝挂起的读取', async () => {
		vi.useFakeTimers()
		installServer()
		const { session, events } = setup()
		await session.connect()
		const rtc = rtcMock.WebRtcTransport.instances[0]
		const queue = inspectQueue(session)
		expect(queue.waiters).toHaveLength(1)
		rtc.receive(new Uint8Array(32 * 1024 * 1024 + 1))
		expect(rtc.closed).toBe(true)
		expect(queue.frames).toHaveLength(0)
		expect(queue.waiters).toHaveLength(0)
		await microtasks()
		expect(events.onClosed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('接收队列积压超过限制'))
		expect(vi.getTimerCount()).toBe(0)
	})

	it.each(['decrypt', 'close'] as const)('%s 失败会清除已排队帧，迟到消息不再推进 secretbox 序号', async failure => {
		vi.useFakeTimers()
		installServer()
		const { session, events } = setup({ preferDirect: false })
		await session.connect()
		const queue = inspectQueue(session)
		const relay = MockWebSocket.instances.find(socket => socket.url.endsWith('/ws/relay'))!
		const lateMessage = relay.onmessage!
		const cipher = cryptoMock.FrameCipher.instances[0]
		const frame = clipboard('失败前的数据')
		relay.receive(encrypted(frame, 3))
		relay.receive(encrypted(frame, 4))
		expect(queue.frames).toHaveLength(1)
		if (failure === 'decrypt') relay.receive(encrypted(frame, 99))
		else relay.close()
		expect(queue.failed).toBe(true)
		expect(queue.frames).toHaveLength(0)
		expect(queue.queuedBytes).toBe(0)
		expect(relay.readyState).toBe(3)
		expect(relay.onmessage).toBeNull()
		const opens = cipher.open.mock.calls.length
		lateMessage({ data: encrypted(frame, 5).buffer as ArrayBuffer })
		expect(cipher.open).toHaveBeenCalledTimes(opens)
		expect(queue.frames).toHaveLength(0)
		await microtasks()
		expect(events.onClosed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(failure === 'decrypt' ? '收包序号错误' : '中继连接被对端关闭'))
		expect(events.onClipboard).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
	})

	it('ID 信令队列超限直接关闭并拒绝连接，未建立加密会话', async () => {
		vi.useFakeTimers()
		network.onSend = socket => {
			for (let index = 0; index < 257; index++) socket.receive(new Uint8Array([0x08, 0x00]))
		}
		const { session } = setup({ preferDirect: false })
		await expect(session.connect()).rejects.toThrow('接收队列积压超过限制')
		expect(MockWebSocket.instances).toHaveLength(1)
		expect(MockWebSocket.instances[0].readyState).toBe(3)
		expect(MockWebSocket.instances[0].onmessage).toBeNull()
		expect(cryptoMock.FrameCipher.instances).toHaveLength(0)
		expect(vi.getTimerCount()).toBe(0)
	})

	it('关闭等待中的信令队列会清除定时器，迟到帧无法重新入队', async () => {
		vi.useFakeTimers()
		network.onSend = () => {}
		const { session } = setup({ preferDirect: false })
		const connecting = expect(session.connect()).rejects.toThrow('连接通道已关闭')
		await microtasks()
		const queue = inspectQueue(session, 'signalQueue')
		const socket = MockWebSocket.instances[0]
		const lateMessage = socket.onmessage!
		expect(queue.waiters).toHaveLength(1)
		session.close()
		lateMessage({ data: new Uint8Array([0x08, 0x00]).buffer as ArrayBuffer })
		await connecting
		expect(queue.frames).toHaveLength(0)
		expect(queue.queuedBytes).toBe(0)
		expect(queue.waiters).toHaveLength(0)
		expect(vi.getTimerCount()).toBe(0)
	})

	it('WebSocket 发送缓冲临界值仍发送有序密文，超过 4MiB 则报错关闭且不再发送', async () => {
		vi.useFakeTimers()
		const server = installServer()
		const { session, events } = setup({ preferDirect: false })
		await session.connect()
		const relay = MockWebSocket.instances.find(socket => socket.url.endsWith('/ws/relay'))!
		const cipher = cryptoMock.FrameCipher.instances[0]
		const bytes = encodeMessage(message.Message.create({ union: { oneofKind: 'mouseEvent', mouseEvent: message.MouseEvent.create({ x: 20, y: 40 }) } }))
		// mock secretbox 的开销为 2 字节，允许正好达到总上限，不做保守误杀。
		relay.bufferedAmount = 4 * 1024 * 1024 - bytes.byteLength - 2
		session.mouse(0, 20, 40)
		expect(relay.sent.at(-1)?.slice(0, 2)).toEqual(new Uint8Array([0xfa, 2]))
		expect(events.onClosed).not.toHaveBeenCalled()
		const sent = relay.sent.length
		relay.bufferedAmount++
		expect(() => session.mouse(0, 20, 40)).toThrow('WebSocket 发送积压超过限制')
		expect(relay.sent).toHaveLength(sent)
		expect(cipher.seal).toHaveBeenCalledTimes(3)
		expect(relay.readyState).toBe(3)
		expect(relay.onmessage).toBeNull()
		expect(events.onClosed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('WebSocket 发送积压超过限制'))
		relay.bufferedAmount = 0
		session.mouse(0, 20, 40)
		expect(cipher.seal).toHaveBeenCalledTimes(3)
		expect(server.clientMessages.at(-1)?.raw.slice(0, 2)).toEqual(new Uint8Array([0xfa, 2]))
		await microtasks()
		expect(events.onClosed).toHaveBeenCalledTimes(1)
		expect(vi.getTimerCount()).toBe(0)
	})

	it('WebSocket send 抛错也会终止会话，不能跳过已 seal 的帧继续发送', async () => {
		installServer()
		const { session, events } = setup({ preferDirect: false })
		await session.connect()
		const relay = MockWebSocket.instances.find(socket => socket.url.endsWith('/ws/relay'))!
		const cipher = cryptoMock.FrameCipher.instances[0]
		relay.send.mockImplementationOnce(() => { throw new Error('模拟 socket 发送失败') })
		expect(() => session.mouse(0, 20, 40)).toThrow('模拟 socket 发送失败')
		expect(relay.readyState).toBe(3)
		session.mouse(0, 20, 40)
		expect(cipher.seal).toHaveBeenCalledTimes(2)
		await microtasks()
		expect(events.onClosed).toHaveBeenCalledExactlyOnceWith('模拟 socket 发送失败')
	})

	it('本地 ICE 发送积压失败通过原 fallback 路径关闭信令和 RTC，不保留失败队列', async () => {
		const server = installServer({ direct: 'silent' })
		const { session } = setup()
		const connecting = session.connect()
		await vi.waitFor(() => expect(server.requests).toHaveLength(1))
		const rtc = rtcMock.WebRtcTransport.instances[0]
		const signal = server.requests[0].socket
		const queue = inspectQueue(session, 'signalQueue')
		signal.bufferedAmount = 4 * 1024 * 1024
		rtc.localCandidate(localCandidate)
		await connecting
		expect(queue.failed).toBe(true)
		expect(queue.frames).toHaveLength(0)
		expect(queue.waiters).toHaveLength(0)
		expect(signal.readyState).toBe(3)
		expect(signal.onmessage).toBeNull()
		expect(rtc.closed).toBe(true)
		expect(server.requests.map(({ request }) => request.forceRelay)).toEqual([false, true])
		expect(session.transport.fallbackReason).toContain('WebSocket 发送积压超过限制')
		expectLogin(server, 'relay')
	})
})

describe('WebSession 快捷键与显示控制', () => {
	it('未认证时不能发送控制指令', () => {
		const { session } = setup()
		expect(() => session.shortcut('ctrl-c')).toThrow('请先连接')
		expect(() => session.changeResolution(1280, 720)).toThrow('请先连接')
		expect(() => session.switchDisplay(0)).toThrow('请先连接')
	})

	it('真实数据通道发送快捷键、画质和刷新请求；SAS 按能力拒绝', async () => {
		const server = installServer()
		const { session } = setup()
		await session.connect()
		session.shortcut('ctrl-c')
		expect(server.clientMessages.at(-2)?.payload.union).toMatchObject({ oneofKind: 'keyEvent', keyEvent: {
			mode: message.KeyboardMode.Legacy, press: true, union: { oneofKind: 'chr', chr: 99 }, modifiers: [message.ControlKey.Control],
		} })
		expect(server.clientMessages.at(-1)?.payload.union).toMatchObject({ oneofKind: 'keyEvent', keyEvent: { down: false, press: false } })
		expect(() => session.shortcut('ctrl-alt-del')).toThrow('安全注意')
		session.setQuality('low', 15)
		expect(server.clientMessages.at(-1)?.payload.union).toMatchObject({ oneofKind: 'misc', misc: {
			union: { oneofKind: 'option', option: { imageQuality: message.ImageQuality.Low, customFps: 15 } },
		} })
		session.refreshVideo()
		expect(server.clientMessages.at(-1)?.payload.union).toMatchObject({ oneofKind: 'misc', misc: { union: { oneofKind: 'refreshVideo', refreshVideo: true } } })
	})

	it('Linux 对端 Ctrl+Alt+Del 发送 Legacy 的 Alt+Ctrl+Delete 并释放修饰键', async () => {
		const linuxPeer = message.PeerInfo.create({
			username: 'test-user', hostname: 'linux-test', platform: 'Linux', sasEnabled: false, currentDisplay: 0,
			displays: [message.DisplayInfo.create({ width: 1080, height: 1920 })],
		})
		const server = installServer({ peer: linuxPeer })
		const { session, events } = setup()
		await session.connect()
		expect(events.onPeerInfo).toHaveBeenLastCalledWith(linuxPeer)
		session.shortcut('ctrl-alt-del')
		const keyMessages = server.clientMessages
			.filter(entry => entry.payload.union.oneofKind === 'keyEvent')
			.map(entry => entry.payload.union.oneofKind === 'keyEvent' ? entry.payload.union.keyEvent : null)
		expect(keyMessages).toHaveLength(3)
		expect(keyMessages[0]).toMatchObject({
			mode: message.KeyboardMode.Legacy, down: true, press: true,
			union: { oneofKind: 'controlKey', controlKey: message.ControlKey.Delete },
			modifiers: [message.ControlKey.Alt, message.ControlKey.Control],
		})
		expect(keyMessages[1]).toMatchObject({
			mode: message.KeyboardMode.Legacy, down: false, press: false,
			union: { oneofKind: 'controlKey', controlKey: message.ControlKey.Control },
			modifiers: [message.ControlKey.Alt],
		})
		expect(keyMessages[2]).toMatchObject({
			mode: message.KeyboardMode.Legacy, down: false, press: false,
			union: { oneofKind: 'controlKey', controlKey: message.ControlKey.Alt },
			modifiers: [],
		})
	})

	it('显示服务推来的精简 PeerInfo 不覆盖登录时的平台、主机名和 SAS 能力', async () => {
		const windowsPeer = message.PeerInfo.create({
			username: 'alice', hostname: 'WIN-PC', platform: 'Windows', sasEnabled: true, version: '1.5.5',
			currentDisplay: 0,
			displays: [message.DisplayInfo.create({ width: 1920, height: 1080 })],
		})
		installServer({ peer: windowsPeer })
		const { session, events } = setup()
		await session.connect()
		const rtc = rtcMock.WebRtcTransport.instances[0]
		// display_service::displays_to_msg：只有 displays，platform/hostname/sas_enabled 都是默认值。
		rtc.receive(encodeMessage(message.Message.create({ union: { oneofKind: 'peerInfo', peerInfo: message.PeerInfo.create({
			currentDisplay: 0,
			displays: [message.DisplayInfo.create({ width: 1280, height: 720 })],
		}) } })))
		await microtasks()
		const merged = events.onPeerInfo.mock.calls.at(-1)?.[0]
		expect(merged).toMatchObject({
			platform: 'Windows', hostname: 'WIN-PC', username: 'alice', sasEnabled: true, version: '1.5.5',
		})
		expect(merged?.displays[0]).toMatchObject({ width: 1280, height: 720 })
		expect(session.remoteSize).toEqual({ width: 1280, height: 720 })
		// 平台仍在，Windows 的 SAS 门控照常生效。
		expect(() => session.shortcut('ctrl-alt-del')).not.toThrow()
	})

	it('显示设置等待远端回报后才更新；分辨率不伪造成功，多屏坐标包含原点', async () => {
		vi.useFakeTimers()
		const server = installServer()
		const { session, events } = setup()
		await session.connect()
		const rtc = rtcMock.WebRtcTransport.instances[0]
		const info = message.PeerInfo.clone(peerInfo)
		info.displays.forEach(display => { display.online = true })
		info.resolutions = message.SupportedResolutions.create({ resolutions: [{ width: 1280, height: 720 }] })
		rtc.receive(encodeMessage(message.Message.create({ union: { oneofKind: 'peerInfo', peerInfo: info } })))
		await microtasks()
		session.changeResolution(1280, 720)
		expect(server.clientMessages.at(-1)?.payload.union).toMatchObject({ oneofKind: 'misc', misc: { union: {
			oneofKind: 'changeDisplayResolution', changeDisplayResolution: { display: 1, resolution: { width: 1280, height: 720 } },
		} } })
		expect(session.remoteSize).toEqual({ width: 1920, height: 1080 })
		expect(() => session.changeResolution(1234, 567)).toThrow('没有上报')
		rtc.receive(encodeMessage(message.Message.create({ union: { oneofKind: 'misc', misc: message.Misc.create({ union: {
			oneofKind: 'switchDisplay', switchDisplay: { display: 1, x: -1280, y: 0, width: 1280, height: 720, cursorEmbedded: false },
		} }) } })))
		await microtasks()
		expect(session.remoteSize).toEqual({ width: 1280, height: 720 })
		expect(events.onNotice).toHaveBeenCalledWith('远端分辨率已确认：1280×720')
		session.mouse(0, 12, 34)
		expect(server.clientMessages.at(-1)?.payload.union).toMatchObject({ oneofKind: 'mouseEvent', mouseEvent: { x: -1268, y: 34 } })
		session.switchDisplay(0)
		expect(server.clientMessages.at(-2)?.payload.union).toMatchObject({ oneofKind: 'misc', misc: { union: { oneofKind: 'switchDisplay', switchDisplay: { display: 0 } } } })
		expect(server.clientMessages.at(-1)?.payload.union).toMatchObject({ oneofKind: 'misc', misc: { union: { oneofKind: 'captureDisplays', captureDisplays: { set: [0] } } } })
		expect(() => session.changeResolution(1280, 720)).toThrow('等待显示器')
		await vi.advanceTimersByTimeAsync(8001)
		expect(events.onNotice).toHaveBeenCalledWith('显示器切换未获确认，请重新选择')
		session.close()
		expect(vi.getTimerCount()).toBe(0)
	})

	it('分辨率确认超时和键盘权限拒绝均如实提示', async () => {
		vi.useFakeTimers()
		installServer()
		const { session, events } = setup()
		await session.connect()
		session.changeResolution(1920, 1080)
		await vi.advanceTimersByTimeAsync(8001)
		expect(events.onNotice).toHaveBeenCalledWith(expect.stringContaining('未获确认'))
		rtcMock.WebRtcTransport.instances[0].receive(encodeMessage(message.Message.create({ union: { oneofKind: 'misc', misc: message.Misc.create({ union: {
			oneofKind: 'permissionInfo', permissionInfo: { permission: message.PermissionInfo_Permission.Keyboard, enabled: false },
		} }) } })))
		await microtasks()
		expect(() => session.shortcut('alt-tab')).toThrow('未允许键盘')
	})
})

describe('WebSession 认证拒绝与主动取消', () => {
	it.each(['rtc', 'relay'] as const)('%s 上密码拒绝只失败一次，不通过 relay retry 重试密码', async channel => {
		vi.useFakeTimers()
		if (channel === 'relay') vi.stubGlobal('RTCPeerConnection', undefined)
		const server = installServer({ loginError: 'Wrong Password' })
		const { session, events } = setup()
		await expect(session.connect()).rejects.toThrow('密码错误')
		expectLogin(server, channel)
		await vi.advanceTimersByTimeAsync(60_000)
		expect(server.requests.map(({ request }) => request.forceRelay)).toEqual([channel === 'relay'])
		expect(MockWebSocket.instances).toHaveLength(channel === 'rtc' ? 1 : 2)
		expect(MockWebSocket.instances.every(socket => socket.readyState === 3)).toBe(true)
		expect(events.onPeerInfo).not.toHaveBeenCalled()
		expect(events.onStatus).not.toHaveBeenCalledWith('connected', expect.anything())
		expect(vi.getTimerCount()).toBe(0)
	})

	it('密码尚待 PeerInfo 确认时 connect 不提前完成', async () => {
		const server = installServer({ holdLogin: true })
		const { session, events } = setup()
		let connected = false
		const connecting = session.connect().then(() => { connected = true })
		await vi.waitFor(() => expect(server.pendingLogin).toHaveLength(1))
		expect(connected).toBe(false)
		expect(events.onPeerInfo).not.toHaveBeenCalled()
		server.pendingLogin[0]()
		await connecting
		expect(connected).toBe(true)
		expect(events.onPeerInfo).toHaveBeenCalledExactlyOnceWith(peerInfo)
		expect(session.transport).toEqual({ path: rtcMock.state.path })
	})

	it('crypto 初始化期间 close，初始化完成也不打开任何 socket', async () => {
		const gate = deferred<void>()
		cryptoMock.initCrypto.mockImplementationOnce(() => gate.promise)
		const { session } = setup()
		const connecting = expect(session.connect()).rejects.toThrow('会话已关闭')
		session.close()
		gate.resolve()
		await connecting
		expect(MockWebSocket.instances).toHaveLength(0)
		expect(rtcMock.WebRtcTransport.instances).toHaveLength(0)
	})

	it('offer 生成期间 close，迟到的 offer 不打开信令或 relay', async () => {
		const gate = deferred<typeof rtcMock.state.offer>()
		rtcMock.state.makeOffer = () => gate.promise
		const server = installServer()
		const { session } = setup()
		const connecting = expect(session.connect()).rejects.toThrow('会话已关闭')
		await vi.waitFor(() => expect(rtcMock.WebRtcTransport.instances[0]?.createOffer).toHaveBeenCalled())
		session.close()
		gate.resolve(rtcMock.state.offer)
		await connecting
		expect(server.requests).toHaveLength(0)
		expect(MockWebSocket.instances).toHaveLength(0)
	})

	it('信令 socket 尚在打开时 close，迟到 onopen 会关闭该 socket 而非新开 relay', async () => {
		network.autoOpen = false
		const server = installServer()
		const { session } = setup()
		const connecting = expect(session.connect()).rejects.toThrow('会话已关闭')
		await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1))
		session.close()
		MockWebSocket.instances[0].open()
		await connecting
		expect(MockWebSocket.instances).toHaveLength(1)
		expect(MockWebSocket.instances[0].readyState).toBe(3)
		expect(server.requests).toHaveLength(0)
	})

	it.each(['answer', 'DataChannel', 'handshake'] as const)('等待 %s 时 close，错误或超时不得随后打开 relay', async phase => {
		vi.useFakeTimers()
		if (phase === 'DataChannel') rtcMock.state.pendingOpen = true
		const server = installServer({ direct: phase === 'answer' ? 'silent' : 'answer' })
		if (phase === 'handshake') rtcMock.state.onOpen = () => {}
		const { session, events } = setup()
		const connecting = expect(session.connect()).rejects.toThrow('会话已关闭')
		await vi.waitFor(() => expect(server.requests).toHaveLength(1))
		if (phase !== 'answer') await vi.waitFor(() => expect(rtcMock.WebRtcTransport.instances[0]?.waitOpen).toHaveBeenCalled())
		if (phase === 'handshake') await vi.waitFor(() => expect(events.onStatus).toHaveBeenCalledWith('handshake', expect.anything()))
		const stage = { answer: '等待SDP应答', DataChannel: '等待ICE数据通道', handshake: '验证身份' }[phase]
		expect(events.onStatus).toHaveBeenCalledWith('direct', `WebRTC：${stage}（失败自动中继）`)
		session.close()
		await connecting
		await vi.advanceTimersByTimeAsync(25_001)
		expect(server.requests.map(({ request }) => request.forceRelay)).toEqual([false])
		expect(MockWebSocket.instances).toHaveLength(1)
		expect(MockWebSocket.instances[0].readyState).toBe(3)
		expect(server.relayPairings).toHaveLength(0)
		expect(events.onTransport).not.toHaveBeenCalled()
		expect(events.onClosed).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
	})
})
