// 只连一端，验证真实被控端会不会用同一 uuid 加入并配对
// 用法: node scripts/accept-probe.mjs <domain> <licenceKey> <targetPeerId>
import { WebSocket } from 'ws'
import * as r from '../src/rendezvous.ts'

const [domain, licenceKey, target] = process.argv.slice(2)
const probe = `probe-${Math.random().toString(36).slice(2, 8)}`

function open(path) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`wss://${domain}${path}`)
		const frames = []
		const waiters = []
		let closeInfo = null
		ws.on('message', (d) => {
			const b = new Uint8Array(d)
			if (waiters.length) waiters.shift()(b)
			else frames.push(b)
		})
		ws.on('close', (code, reason) => { closeInfo = { code, reason: reason.toString() } })
		ws.next = (ms = 20000) =>
			frames.length
				? Promise.resolve(frames.shift())
				: new Promise((res, rej) => {
						waiters.push(res)
						setTimeout(() => rej(new Error('frame timeout')), ms)
					})
		ws.closeInfo = () => closeInfo
		ws.on('error', reject)
		ws.on('open', () => resolve(ws))
	})
}
const send = (ws, m) => ws.send(r.RendezvousMessage.toBinary(m))
const parse = (b) => r.RendezvousMessage.fromBinary(b)

const id = await open('/ws/id')
send(id, { union: { oneofKind: 'registerPeer', registerPeer: { id: probe, serial: 0 } } })
await id.next()
send(id, {
	union: {
		oneofKind: 'registerPk',
		registerPk: {
			id: probe, uuid: new TextEncoder().encode('p-' + probe),
			pk: new Uint8Array(32), oldId: '', noRegisterDevice: false,
		},
	},
})
await id.next()

send(id, {
	union: {
		oneofKind: 'punchHoleRequest',
		punchHoleRequest: {
			id: target, natType: 0, licenceKey, connType: 0, token: '',
			version: '1.4.9', udpPort: 0, forceRelay: true, upnpPort: 0,
			socketAddr: new Uint8Array(0), socketAddrV6: new Uint8Array(0), relayServer: '',
		},
	},
})

let rr = null
for (let i = 0; i < 6; i++) {
	const m = parse(await id.next())
	if (m.union?.oneofKind === 'relayResponse') { rr = m.union.relayResponse; break }
	if (m.union?.oneofKind === 'punchHoleResponse') {
		console.log('PunchHole 失败:', JSON.stringify(m.union.punchHoleResponse)); process.exit(1)
	}
}
if (!rr) { console.log('没拿到 relayResponse'); process.exit(1) }

console.log('relayServer =', JSON.stringify(rr.relayServer))
console.log('uuid        =', rr.uuid)

// 只连一端（扮演主控端）
const leg = await open('/ws/relay')
console.log('\n已连上 /ws/relay，发送 RequestRelay...')
send(leg, {
	union: {
		oneofKind: 'requestRelay',
		requestRelay: {
			id: target, uuid: rr.uuid, socketAddr: new Uint8Array(16),
			relayServer: '', secure: true, licenceKey, connType: 0, token: '',
		},
	},
})

// 等真实被控端加入并发来它那一侧的握手帧
const started = Date.now()
try {
	const frame = await leg.next(25000)
	const elapsed = Date.now() - started
	const ci = leg.closeInfo()
	console.log(`\n★ 第 ${elapsed}ms 收到对端帧 ${frame.length} 字节`)
	console.log('  对端已配对并主动发起握手 —— relay 链路真实可用')
	console.log('  首字节:', Array.from(frame.subarray(0, 16)).map((b) => b.toString(16).padStart(2, '0')).join(' '))
	if (ci) console.log('  (但 socket 之后被关闭:', ci.code, ci.reason, ')')
	id.close()
	leg.close()
	process.exit(0)
} catch (e) {
	const ci = leg.closeInfo()
	console.log(`\n✗ 25 秒内没收到对端帧: ${e.message}`)
	if (ci) console.log('  socket 关闭信息:', ci.code, ci.reason)
	else console.log('  socket 仍开着 —— 说明我们占住了会话，但对方没连进来')
	id.close()
	leg.close()
	process.exit(1)
}
