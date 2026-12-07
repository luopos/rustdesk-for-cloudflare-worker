/**
 * 线上 WebRTC 信令探针。
 *
 * 目的只有一个：把「网页端为什么回退到中继」变成可观测的事实，而不是靠猜。
 * 它只做信令 + ICE，不登录、不发键鼠、不碰设备密码。
 *
 *   1. 用真实 `RTCPeerConnection` 造 offer（和网页客户端同一套 STUN、同一个
 *      dataChannel label、同一个 envelope 格式）；
 *   2. 往 `/ws/id` 发 `PunchHoleRequest{force_relay:false, webrtc_sdp_offer}`；
 *   3. 把收到的每条 `RendezvousMessage` 逐字段打出来 —— 关键是
 *      `relay_response.webrtc_sdp_answer` 到底是不是空串：
 *        空 → 被控端根本没回 answer（协议链路断在上游）
 *        非空 → answer 到了，问题在 SDP/ICE/身份校验
 *   4. 有 answer 就 `setRemoteDescription`，等 DataChannel OPEN，再看 getStats。
 *
 * 输出走 `window.__probeLog`，供外部取。
 */
import * as message from '../src/message'
import * as rendezvous from '../src/rendezvous'
import { WebSession } from '../src/webclient/session'
import { initCrypto, ed25519PublicKey } from '../src/webclient/crypto'

async function selectedPathEvidence(session: WebSession): Promise<Record<string, unknown> | undefined> {
	// Diagnostic only: do not expose addresses or private keys in the output.
	const pc = (session as unknown as { rtc?: { pc?: RTCPeerConnection } }).rtc?.pc
	if (!pc) return undefined
	const stats = await pc.getStats()
	const reports = new Map<string, RTCStats & Record<string, unknown>>()
	stats.forEach(report => reports.set(report.id, report))
	let pair: (RTCStats & Record<string, unknown>) | undefined
	reports.forEach(report => {
		if (report.type === 'transport' && typeof report.selectedCandidatePairId === 'string') pair = reports.get(report.selectedCandidatePairId)
	})
	if (!pair) reports.forEach(report => {
		if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) pair = report
	})
	if (!pair) return { selected: false }
	const p = pair
	if (typeof p.localCandidateId !== 'string' || typeof p.remoteCandidateId !== 'string') return { selected: false }
	const local = reports.get(p.localCandidateId)
	const remote = reports.get(p.remoteCandidateId)
	return {
		selected: true, localType: local?.candidateType, remoteType: remote?.candidateType,
		localProtocol: local?.protocol, remoteProtocol: remote?.protocol,
		rttMs: typeof p.currentRoundTripTime !== 'number' ? undefined : Math.round(p.currentRoundTripTime * 100000) / 100,
		bytesSent: p.bytesSent, bytesReceived: p.bytesReceived,
	}
}

interface ProbeState {
	t0?: number
	lines: string[]
	done: boolean
	result?: Record<string, unknown>
}

declare global {
	interface Window {
		__probeLog?: ProbeState
		__probeHost?: string
		__probeRun?: (id: string, key: string) => Promise<void>
	}
}

const STUN = [
	'stun:stun.cloudflare.com:3478',
	'stun:stun.l.google.com:19302',
	'stun:stun.antisip.com:3478',
	'stun:stun.nextcloud.com:443',
]

function log(line: string): void {
	const state = (window.__probeLog ??= { lines: [], done: false })
	const t = state.t0 === undefined ? 0 : Date.now() - state.t0
	state.lines.push(`+${String(t).padStart(5)}ms ${line}`)
	console.log('[probe]', line)
}

function finish(result: Record<string, unknown>): void {
	const state = (window.__probeLog ??= { lines: [], done: false })
	state.done = true
	state.result = result
	log(`RESULT ${JSON.stringify(result)}`)
	void fetch('/log', { method: 'POST', body: JSON.stringify(state) }).catch(() => {})
}

function stripCandidates(sdp: string): string {
	return sdp
		.split(/\r?\n/)
		.filter((line) => !line.startsWith('a=candidate:') && !line.startsWith('a=end-of-candidates'))
		.join('\r\n')
}

function b64(bytes: string): string {
	return btoa(bytes)
}

function envelope(type: 'offer', sdp: string): string {
	return `webrtc://${b64(JSON.stringify({ type, sdp: stripCandidates(sdp), ice_policy: 'all' }))}`
}

function describe(msg: rendezvous.RendezvousMessage): string {
	const union = msg.union
	if (!union) return 'empty'
	switch (union.oneofKind) {
		case 'punchHoleResponse': {
			const res = union.punchHoleResponse
			return `punchHoleResponse{ failure=${res.failure} other=${JSON.stringify(res.otherFailure)} answer=${res.webrtcSdpAnswer.length}B pk=${res.pk.length}B v6=${res.socketAddrV6.length}B relay=${res.relayServer}}`
		}
		case 'relayResponse': {
			const res = union.relayResponse
			return `relayResponse{ answer=${res.webrtcSdpAnswer.length}B pk=${res.union.oneofKind === 'pk' ? res.union.pk.length : 0}B v6=${res.socketAddrV6.length}B uuid=${res.uuid.length > 0} relay=${res.relayServer} version=${res.version} id=${res.union.oneofKind ?? 'none'}}`
		}
		case 'iceCandidate':
			return `iceCandidate{ session=${union.iceCandidate.sessionKey.slice(0, 12)}… cand=${union.iceCandidate.candidate.slice(0, 60)}…`
		case 'keyExchange':
			return 'keyExchange'
		default:
			return union.oneofKind ?? 'none'
	}
}

async function run(host: string, id: string, key: string): Promise<void> {
	const started = Date.now()
	window.__probeLog = { lines: [], done: false, t0: started }
	log(`target host ${host}`)
	const pc = new RTCPeerConnection({ iceServers: STUN.map((urls) => ({ urls })), iceTransportPolicy: 'all' })
	const channel = pc.createDataChannel('bootstrap', { ordered: true })
	channel.binaryType = 'arraybuffer'

	const sessionKeyOf = (sdp: string): string => {
		const match = /^a=fingerprint:(.+)$/m.exec(sdp)
		return match ? match[1].trim() : ''
	}

	const offer = await pc.createOffer()
	if (!offer.sdp) throw new Error('offer 没有 SDP')
	const sessionKey = sessionKeyOf(offer.sdp)
	log(`offer ${offer.sdp.length}B sessionKey=${sessionKey}`)
	log(`offer m-lines=${offer.sdp.split(/\r?\n/).filter((l) => l.startsWith('m=')).join(' | ')}`)
	await pc.setLocalDescription(offer)

	const ws = new WebSocket(`wss://${host}/ws/id`)
	ws.binaryType = 'arraybuffer'
	const opened = await new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => resolve(false), 12_000)
		ws.onopen = () => {
			clearTimeout(timer)
			resolve(true)
		}
		ws.onerror = () => {
			clearTimeout(timer)
			resolve(false)
		}
	})
	if (!opened) {
		finish({ ok: false, stage: 'ws-open', ms: Date.now() - started })
		return
	}
	log('ws open')

	let answerApplied = false
	let answerBytes = 0
	let pkBytes = 0
	const candidatesFromPeer: string[] = []

	let localCandidates = 0
	pc.onicecandidate = (event) => {
		if (!event.candidate) return
		localCandidates++
		if (localCandidates <= 6) log(`local candidate: ${event.candidate.candidate.slice(0, 70)}…`)
		if (ws.readyState !== WebSocket.OPEN) return
		const init = event.candidate.toJSON()
		ws.send(
			rendezvous.RendezvousMessage.toBinary(
				rendezvous.RendezvousMessage.create({
					union: {
						oneofKind: 'iceCandidate',
						iceCandidate: rendezvous.IceCandidate.create({
							id: '',
							sessionKey,
							candidate: JSON.stringify(init),
						}),
					},
				}),
			),
		)
	}

	const applyAnswer = async (endpoint: string, tags: string): Promise<boolean> => {
		if (answerApplied) return true
		try {
			if (!endpoint.startsWith('webrtc://')) {
				log(`${tags}: answer 不是 webrtc:// 前缀`)
				return false
			}
			const json = atob(endpoint.slice('webrtc://'.length))
			const parsed = JSON.parse(json) as { type?: string; sdp?: string; ice_policy?: string }
			log(`${tags}: envelope type=${parsed.type} sdp=${parsed.sdp?.length ?? 0}B ice_policy=${parsed.ice_policy}`)
			if (!parsed.sdp) return false
			await pc.setRemoteDescription({ type: 'answer', sdp: parsed.sdp })
			answerApplied = true
			for (const wire of candidatesFromPeer.splice(0)) {
				try {
					await pc.addIceCandidate(JSON.parse(wire) as RTCIceCandidateInit)
				} catch (error) {
					log(`补加候选失败 ${String(error)}`)
				}
			}
			const fp = sessionKeyOf(parsed.sdp)
			log(`answer fingerprint=${fp} (offer was ${sessionKey})`)
			return true
		} catch (error) {
			log(`${tags}: setRemoteDescription 失败 ${String(error)}`)
			return false
		}
	}

	ws.onmessage = (event) => {
		if (!(event.data instanceof ArrayBuffer)) return
		const msg = rendezvous.RendezvousMessage.fromBinary(new Uint8Array(event.data))
		log(`<- ${describe(msg)} (${event.data.byteLength}B)`)
		const union = msg.union
		if (union?.oneofKind === 'iceCandidate') {
			const wire = union.iceCandidate.candidate
			candidatesFromPeer.push(wire)
			try {
				const init = JSON.parse(wire) as RTCIceCandidateInit
				if (answerApplied) void pc.addIceCandidate(init).catch((error) => log(`addIceCandidate 失败 ${String(error)}`))
			} catch (error) {
				log(`候选 JSON 无效: ${String(error)}`)
			}
			return
		}
		if (union?.oneofKind === 'relayResponse') {
			answerBytes = union.relayResponse.webrtcSdpAnswer.length
			pkBytes = union.relayResponse.union.oneofKind === 'pk' ? union.relayResponse.union.pk.length : 0
			if (answerBytes) void applyAnswer(union.relayResponse.webrtcSdpAnswer, 'relayResponse')
		} else if (union?.oneofKind === 'punchHoleResponse') {
			answerBytes = union.punchHoleResponse.webrtcSdpAnswer.length
			pkBytes = union.punchHoleResponse.pk.length
			if (pkBytes) log(`pk base64: ${b64(String.fromCharCode(...union.punchHoleResponse.pk))}`)
			if (answerBytes) void applyAnswer(union.punchHoleResponse.webrtcSdpAnswer, 'punchHoleResponse')
		}
	}

	ws.send(
		rendezvous.RendezvousMessage.toBinary(
			rendezvous.RendezvousMessage.create({
				union: {
					oneofKind: 'punchHoleRequest',
					punchHoleRequest: rendezvous.PunchHoleRequest.create({
						id,
						licenceKey: key,
						forceRelay: false,
						connType: rendezvous.ConnType.DEFAULT_CONN,
						natType: rendezvous.NatType.UNKNOWN_NAT,
						version: '1.5.3',
						webrtcSdpOffer: envelope('offer', offer.sdp),
					}),
				},
			}),
		),
	)
	log('punchHoleRequest sent')

	// 数据通道上的第一帧必须是 `signed_id`：这是网页客户端身份握手的第一步。
	// 这里只读不发，用来确认分片格式（1 字节 more 头）和帧长度都对得上。
	let firstFrame: { kind: string; bytes: number; id: string; fp: string; kx: number } | null = null
	let frameBytes = 0
	channel.onmessage = (event: MessageEvent) => {
		const raw = new Uint8Array(event.data as ArrayBuffer)
		if (raw.length < 2) return
		const payload = raw.subarray(1)
		frameBytes += raw.length
		if (firstFrame) return
		try {
			const parsed = message.Message.fromBinary(payload)
			const union = parsed.union
			let id = ''
			let fp = ''
			let kx = -1
			if (union?.oneofKind === 'signedId') {
				const signed = union.signedId.id
				try {
					const idPk = rendezvous.IdPk.fromBinary(signed)
					id = `<not-verified:${idPk.id}>`
					fp = idPk.dtlsFingerprint
					kx = idPk.kxVersion
				} catch { id = `<raw ${signed.length}B>` }
			}
			firstFrame = { kind: union?.oneofKind ?? 'none', bytes: raw.length, id, fp, kx }
			log(`第一帧: ${JSON.stringify(firstFrame)}`)
			log(`第一帧原始 base64: ${b64(String.fromCharCode(...payload))}`)
		} catch (error) {
			log(`第一帧解析失败: ${String(error)} raw=${raw.length}B`)
		}
	}

	const channelOpen = new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => resolve(false), 20_000)
		channel.onopen = () => {
			clearTimeout(timer)
			resolve(true)
		}
		channel.onerror = () => {
			clearTimeout(timer)
			resolve(false)
		}
	})

	await new Promise((r) => setTimeout(r, 3000))
	const opened2 = await Promise.race([channelOpen, new Promise<boolean>((r) => setTimeout(() => r(false), 20_000))])
	await new Promise((r) => setTimeout(r, 1500))

	const stats = await pc.getStats().catch(() => null)
	const pairs: Record<string, unknown>[] = []
	stats?.forEach((report) => {
		if (report.type === 'candidate-pair') {
			pairs.push({
				state: report.state,
				nominated: (report as { nominated?: boolean }).nominated,
				local: (report as { localCandidateId?: string }).localCandidateId,
				remote: (report as { remoteCandidateId?: string }).remoteCandidateId,
			})
		}
	})

	finish({
		ok: opened2,
		stage: 'ice',
		ms: Date.now() - started,
		answerBytes,
		pkBytes,
		answerApplied,
		localCandidates,
		peerCandidates: candidatesFromPeer.length,
		connectionState: pc.connectionState,
		iceConnectionState: pc.iceConnectionState,
		channelState: channel.readyState,
		firstFrame,
		frameBytes,
		pairs,
	})
	ws.close()
	pc.close()
}

async function runSessionTransport(id: string, key: string): Promise<void> {
	const started = Date.now()
	window.__probeLog = { lines: [], done: false, t0: started }
	const params = new URLSearchParams(location.search)
	// `mode=login` 用一个**故意错的**密码，只为验证 DataChannel 是双向可用的：
	// 设备能收到我们的 public_key / login_request，我们也能收到它回的 hash 和
	// login_response。真密码永远不进这个页面。
	const fakePassword = params.get('mode') === 'login' ? 'probe-intentionally-wrong' : ''
	const session = new WebSession({ id, password: fakePassword, serverKey: key, origin: `https://${window.__probeHost ?? 'rust.example.com'}` }, {
		onStatus: (stage, detail) => log(`${stage}: ${detail}`),
		onPeerInfo: info => log(`peerInfo: ${info.hostname} ${info.platform} ${info.version}`),
		onVideoFrame: frame => log(`video: display=${frame.display}, encoding=${frame.union.oneofKind ?? 'none'}`),
		onCursor: () => {}, onClipboard: () => {},
		onClosed: reason => log(`closed: ${reason}`),
		onTransport: info => log(`transport: ${JSON.stringify(info)}`),
		onNotice: text => log(`notice: ${text}`),
	})
	try {
		if (params.get('mode') === 'transport') {
			await initCrypto()
			await (session as unknown as { openDirect(key: Uint8Array): Promise<void> }).openDirect(ed25519PublicKey(key))
			const evidence = await selectedPathEvidence(session)
			finish({ ok: true, mode: 'identity-only-no-login', ms: Date.now() - started, transport: session.transport, evidence })
			return
		}
		await session.connect()
		finish({ ok: true, mode: 'production-session', ms: Date.now() - started, transport: session.transport })
	} catch (error) {
		// 走 `mode=login` 时，「密码错误」正是成功证据：它说明整条 RTC 通道
		// 收发都通，只是我们故意给错了密码。
		const message = String(error)
		const rejected = /密码|password/i.test(message)
		finish({
			ok: fakePassword !== '' ? rejected : false,
			mode: fakePassword !== '' ? 'rtc-duplex-login' : 'production-session',
			ms: Date.now() - started,
			error: message,
			transport: session.transport,
		})
	} finally {
		session.close()
	}
}

window.__probeRun = (id: string, key: string) => {
	const mode = new URLSearchParams(location.search).get('mode')
	return mode === 'session' || mode === 'login' || mode === 'transport'
		? runSessionTransport(id, key)
		: run(window.__probeHost ?? location.hostname, id, key)
}
log('probe ready')
