// 线上端到端验证：模拟 RustDesk 客户端走真实 WSS 完成握手
// 用法: node scripts/e2e.mjs <domain> <relayKey>
import { WebSocket } from 'ws'
import * as r from '../src/rendezvous.ts'

const domain = process.argv[2]
const key = process.argv[3]

function open(path) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`wss://${domain}${path}`)
		const frames = []
		const waiters = []
		ws.on('message', (data) => {
			const buf = new Uint8Array(data)
			if (waiters.length) waiters.shift()(buf)
			else frames.push(buf)
		})
		ws.next = () =>
			frames.length
				? Promise.resolve(frames.shift())
				: new Promise((res, rej) => {
						waiters.push(res)
						setTimeout(() => rej(new Error('frame timeout')), 15000)
					})
		ws.on('error', reject)
		ws.on('open', () => resolve(ws))
	})
}

function send(ws, msg) {
	ws.send(r.RendezvousMessage.toBinary(msg))
}

function parse(buf) {
	return r.RendezvousMessage.fromBinary(buf)
}

const log = (...a) => console.log(...a)
let fails = 0
function check(name, cond, extra = '') {
	log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' :: ' + extra : ''}`)
	if (!cond) fails++
}

// ---------- 1. 注册被控端 ----------
const host = await open('/ws/id')
log('host connected')

send(host, {
	union: {
		oneofKind: 'registerPeer',
		registerPeer: { id: 'e2e-host-1', serial: 0 },
	},
})
let resp = parse(await host.next())
check(
	'RegisterPeer -> requestPk',
	resp.union?.oneofKind === 'registerPeerResponse',
	`got ${resp.union?.oneofKind} requestPk=${resp.union?.registerPeerResponse?.requestPk}`,
)

send(host, {
	union: {
		oneofKind: 'registerPk',
		registerPk: {
			id: 'e2e-host-1',
			uuid: new TextEncoder().encode('e2e-uuid-host'),
			pk: new Uint8Array(32),
			oldId: '',
			noRegisterDevice: false,
		},
	},
})
resp = parse(await host.next())
const pkOk = resp.union?.oneofKind === 'registerPkResponse'
check(
	'RegisterPk -> OK',
	pkOk && resp.union.registerPkResponse.result === 0,
	`got ${resp.union?.oneofKind} result=${resp.union?.registerPkResponse?.result} keepAlive=${resp.union?.registerPkResponse?.keepAlive}`,
)

// ---------- 2. 主控端上线并查询在线状态 ----------
const ctrl = await open('/ws/id')
log('controller connected')

send(ctrl, {
	union: {
		oneofKind: 'registerPeer',
		registerPeer: { id: 'e2e-ctrl-1', serial: 0 },
	},
})
resp = parse(await ctrl.next())
check('ctrl RegisterPeer', resp.union?.oneofKind === 'registerPeerResponse', resp.union?.oneofKind)

send(ctrl, {
	union: {
		oneofKind: 'registerPk',
		registerPk: {
			id: 'e2e-ctrl-1',
			uuid: new TextEncoder().encode('e2e-uuid-ctrl'),
			pk: new Uint8Array(32),
			oldId: '',
			noRegisterDevice: false,
		},
	},
})
resp = parse(await ctrl.next())
check('ctrl RegisterPk', resp.union?.registerPkResponse?.result === 0, `result=${resp.union?.registerPkResponse?.result}`)

send(ctrl, {
	union: {
		oneofKind: 'onlineRequest',
		onlineRequest: { id: 'e2e-ctrl-1', peers: ['e2e-host-1'] },
	},
})
resp = parse(await ctrl.next())
const states = resp.union?.oneofKind === 'onlineResponse' ? resp.union.onlineResponse.states : null
check(
	'OnlineRequest 看见 host 在线',
	states && states.length > 0 && states[0] !== 0,
	`states=${states ? Array.from(states).join(',') : 'null'}`,
)

// ---------- 3. 索取 relay（服务端应返回 relayServer 而非真实 socket_addr） ----------
send(ctrl, {
	union: {
		oneofKind: 'punchHoleRequest',
		punchHoleRequest: {
			id: 'e2e-host-1',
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
const relayResp = parse(await ctrl.next())
const rr = relayResp.union?.oneofKind === 'relayResponse' ? relayResp.union.relayResponse : null
check('PunchHoleRequest -> relayResponse', !!rr, `got ${relayResp.union?.oneofKind}`)
if (rr) {
	log(`      uuid   = ${rr.uuid}`)
	log(`      relay  = ${rr.relayServer}`)
	log(`      sockAddr= ${Array.from(rr.socketAddr || []).join(',')}`)
	check('relay 地址指回本域名', String(rr.relayServer).includes(domain), String(rr.relayServer))
	check('socketAddr 是伪造的 16 字节', (rr.socketAddr?.length || 0) === 16, `${rr.socketAddr?.length} bytes`)

	// ---------- 4. 两端连进 relay DO 并配对 ----------
	const rh = await open(`/ws/relay/${rr.uuid}`)
	const rc = await open(`/ws/relay/${rr.uuid}`)
	log('both relay sockets open')

	const hs = (uuid) => ({
		union: {
			oneofKind: 'requestRelay',
			requestRelay: {
				id: 'e2e-host-1',
				uuid,
				socketAddr: new Uint8Array(16),
				relayServer: '',
				secure: false,
				licenceKey: key,
				connType: 0,
				token: '',
			},
		},
	})
	rh.send(r.RendezvousMessage.toBinary(hs(rr.uuid)))
	await new Promise((r2) => setTimeout(r2, 600))
	rc.send(r.RendezvousMessage.toBinary(hs(rr.uuid)))
	await new Promise((r2) => setTimeout(r2, 1200))

	// ---------- 5. 双向转发验证 ----------
	const payload = new TextEncoder().encode('HELLO-FROM-CONTROLLER-42')
	rc.send(payload)
	let got = null
	try {
		got = await Promise.race([
			rh.next(),
			new Promise((_, rej) => setTimeout(() => rej(new Error('relay forward timeout')), 12000)),
		])
	} catch (e) {
		got = null
		log(`      relay read error: ${e.message}`)
	}
	check(
		'relay 双向字节转发',
		got && got.length === payload.length && Buffer.compare(Buffer.from(got), Buffer.from(payload)) === 0,
		got ? `got ${got.length} bytes: ${Buffer.from(got).toString()}` : 'no frame',
	)

	// 反向
	const back = new TextEncoder().encode('PONG-FROM-HOST-7')
	rh.send(back)
	let got2 = null
	try {
		got2 = await Promise.race([
			rc.next(),
			new Promise((_, rej) => setTimeout(() => rej(new Error('reverse timeout')), 12000)),
		])
	} catch (e) {
		got2 = null
	}
	check(
		'relay 反向转发',
		got2 && Buffer.compare(Buffer.from(got2), Buffer.from(back)) === 0,
		got2 ? Buffer.from(got2).toString() : 'no frame',
	)

	rh.close()
	rc.close()
}

host.close()
ctrl.close()
await new Promise((r2) => setTimeout(r2, 500))
log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILED`)
process.exit(fails === 0 ? 0 : 1)
