// 验证线上 /ws/relay(无 uuid 路径) 的两端配对与双向转发
// 用法: node scripts/relay-pair.mjs <domain> <licenceKey> <targetPeerId>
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
		ws.on('close', (code, reason) => {
			closeInfo = { code, reason: reason.toString() }
		})
		ws.next = (ms = 15000) =>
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
let fails = 0
const check = (name, ok, extra = '') => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' :: ' + extra : ''}`)
	if (!ok) fails++
}

// 1) 走 hbbs 拿 uuid 与 relay 地址
const id = await open('/ws/id')
send(id, { union: { oneofKind: 'registerPeer', registerPeer: { id: probe, serial: 0 } } })
await id.next()
send(id, {
	union: {
		oneofKind: 'registerPk',
		registerPk: {
			id: probe, uuid: new TextEncoder().encode('probe-' + probe),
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
		console.log('PunchHole 失败:', JSON.stringify(m.union.punchHoleResponse))
		process.exit(1)
	}
}
if (!rr) { console.log('没拿到 relayResponse'); process.exit(1) }

console.log('relayServer =', JSON.stringify(rr.relayServer), '(应为裸域名)')
check('relayServer 是裸域名', !/:\/\//.test(rr.relayServer) && !rr.relayServer.includes('/'), rr.relayServer)
const pkLen = rr.union?.oneofKind === 'pk' ? rr.union.pk.length : 0
check('pk 字段已签名(>=65)', pkLen > 64, `${pkLen} bytes`)

// 2) 两端都连 /ws/relay（不带 uuid 路径），用消息里的 uuid 配对
const legs = [await open('/ws/relay'), await open('/ws/relay')]
console.log('两个客户端已连上 /ws/relay')

const reqRelay = () => ({
	union: {
		oneofKind: 'requestRelay',
		requestRelay: {
			id: target,
			uuid: rr.uuid,
			socketAddr: new Uint8Array(16),
			relayServer: '',
			secure: true,
			licenceKey,
			connType: 0,
			token: '',
		},
	},
})
legs[0].send(r.RendezvousMessage.toBinary(reqRelay()))
await new Promise((r2) => setTimeout(r2, 400))
legs[1].send(r.RendezvousMessage.toBinary(reqRelay()))
await new Promise((r2) => setTimeout(r2, 900))

for (const [i, l] of legs.entries()) {
	const ci = l.closeInfo()
	check(`leg${i} 未被关闭`, !ci, ci ? `code=${ci.code} reason=${ci.reason}` : '')
}

// 3) 双向转发
const p1 = new TextEncoder().encode('HOST->CTRL-12345')
legs[0].send(p1)
let got = null
try { got = await legs[1].next() } catch (e) { got = null }
check('leg0 -> leg1 转发', got && Buffer.compare(Buffer.from(got), Buffer.from(p1)) === 0,
	got ? Buffer.from(got).toString() : 'no frame')

const p2 = new TextEncoder().encode('CTRL->HOST-67890')
legs[1].send(p2)
let got2 = null
try { got2 = await legs[0].next() } catch (e) { got2 = null }
check('leg1 -> leg0 转发', got2 && Buffer.compare(Buffer.from(got2), Buffer.from(p2)) === 0,
	got2 ? Buffer.from(got2).toString() : 'no frame')

id.close()
legs.forEach((l) => l.close())
await new Promise((r2) => setTimeout(r2, 400))
console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILED`)
process.exit(fails === 0 ? 0 : 1)
