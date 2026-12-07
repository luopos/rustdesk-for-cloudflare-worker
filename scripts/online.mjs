// 查询指定 peer 是否在线上（走真实 WSS）
// 用法: node scripts/online.mjs <domain> <relayKey> <targetPeerId>
import { WebSocket } from 'ws'
import * as r from '../src/rendezvous.ts'

const [domain, key, target] = process.argv.slice(2)
const myId = 'probe-' + Math.random().toString(36).slice(2, 10)

function open(path) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`wss://${domain}${path}`)
		const frames = []
		const waiters = []
		ws.on('message', (d) => {
			const b = new Uint8Array(d)
			if (waiters.length) waiters.shift()(b)
			else frames.push(b)
		})
		ws.next = () =>
			frames.length
				? Promise.resolve(frames.shift())
				: new Promise((res, rej) => {
						waiters.push(res)
						setTimeout(() => rej(new Error('frame timeout')), 20000)
					})
		ws.on('error', reject)
		ws.on('open', () => resolve(ws))
	})
}
const send = (ws, m) => ws.send(r.RendezvousMessage.toBinary(m))
const parse = (b) => r.RendezvousMessage.fromBinary(b)

const ws = await open('/ws/id')
send(ws, {
	union: {
		oneofKind: 'registerPeer',
		registerPeer: { id: myId, serial: 0 },
	},
})
console.log('RegisterPeer:', parse(await ws.next()).union?.oneofKind)

send(ws, {
	union: {
		oneofKind: 'registerPk',
		registerPk: {
			id: myId,
			uuid: new TextEncoder().encode('probe-uuid-' + myId),
			pk: new Uint8Array(32),
			oldId: '',
			noRegisterDevice: false,
		},
	},
})
const pk = parse(await ws.next())
console.log('RegisterPk:', pk.union?.registerPkResponse?.result, '(0=OK)')

send(ws, {
	union: {
		oneofKind: 'onlineRequest',
		onlineRequest: { id: myId, peers: [target] },
	},
})
const on = parse(await ws.next())
const st = on.union?.onlineResponse?.states
const online = st && st.length > 0 && st[0] !== 0
console.log(`\n目标 peer ${target} 在线状态: ${online ? '★ 在线' : '✗ 离线'}`)
console.log(`  原始 states = ${st ? Array.from(st).join(',') : 'null'}`)

// 再要一次 relay，确认能分到中继
send(ws, {
	union: {
		oneofKind: 'punchHoleRequest',
		punchHoleRequest: {
			id: target,
			natType: 0,
			licenceKey: key,
			connType: 0,
			token: '',
			version: '1.4.9',
			udpPort: 0,
			forceRelay: true,
			upnpPort: 0,
			socketAddr: new Uint8Array(0),
			socketAddrV6: new Uint8Array(0),
			relayServer: '',
		},
	},
})
const pr = parse(await ws.next())
const rr = pr.union?.oneofKind === 'relayResponse' ? pr.union.relayResponse : null
if (rr) {
	console.log(`\n中继分配成功:`)
	console.log(`  relay = ${rr.relayServer}`)
	console.log(`  uuid  = ${rr.uuid}`)
} else {
	const f = pr.union?.punchHoleResponse
	console.log(`\n中继分配失败: ${pr.union?.oneofKind} failure=${f?.failure} refuse=${f?.refuseReason || rr?.refuseReason || ''}`)
}

ws.close()
process.exit(0)
