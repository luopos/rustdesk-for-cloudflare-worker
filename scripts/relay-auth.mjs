// 完整验证 relay 鉴权：走真实流程拿到 uuid，再用客户端公钥握手
// 用法: node scripts/relay-auth.mjs <domain> <licenceKey> <targetPeerId>
import { WebSocket } from 'ws'
import * as r from '../src/rendezvous.ts'

const [domain, licenceKey, target] = process.argv.slice(2)
const probe = `probe-${Math.random().toString(36).slice(2, 8)}`

function open(path) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`wss://${domain}${path}`)
		const frames = []
		const waiters = []
		let closed = null
		ws.on('message', (d) => {
			const b = new Uint8Array(d)
			if (waiters.length) waiters.shift()(b)
			else frames.push(b)
		})
		ws.on('close', (code, reason) => {
			closed = { code, reason: reason.toString() }
		})
		ws.next = (ms = 20000) =>
			frames.length
				? Promise.resolve(frames.shift())
				: new Promise((res, rej) => {
						waiters.push(res)
						setTimeout(() => rej(new Error('frame timeout')), ms)
					})
		ws.closedInfo = () => closed
		ws.on('error', reject)
		ws.on('open', () => resolve(ws))
	})
}
const send = (ws, m) => ws.send(r.RendezvousMessage.toBinary(m))
const parse = (b) => r.RendezvousMessage.fromBinary(b)

// --- 1. 注册探针 ---
const id = await open('/ws/id')
send(id, { union: { oneofKind: 'registerPeer', registerPeer: { id: probe, serial: 0 } } })
await id.next()
send(id, {
	union: {
		oneofKind: 'registerPk',
		registerPk: {
			id: probe,
			uuid: new TextEncoder().encode('probe-' + probe),
			pk: new Uint8Array(32),
			oldId: '',
			noRegisterDevice: false,
		},
	},
})
const pk = parse(await id.next())
console.log('探针注册:', pk.union?.registerPkResponse?.result, '(0=OK)')

// --- 2. 请求给目标 peer 分配 relay ---
send(id, {
	union: {
		oneofKind: 'punchHoleRequest',
		punchHoleRequest: {
			id: target,
			natType: 0,
			licenceKey,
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
const pr = parse(await id.next())
const rr = pr.union?.oneofKind === 'relayResponse' ? pr.union.relayResponse : null
if (!rr) {
	console.log('relay 分配失败:', pr.union?.oneofKind, JSON.stringify(pr.union?.punchHoleResponse || {}))
	process.exit(1)
}
console.log('relay 分配成功')
console.log('  relayServer =', rr.relayServer)

// --- 3. 连进 relay，用公钥做 licenceKey 握手 ---
const uuid = rr.uuid
const relay = await open(`/ws/relay/${uuid}`)
console.log('relay socket 已连接')

send(relay, {
	union: {
		oneofKind: 'requestRelay',
		requestRelay: {
			id: target,
			uuid,
			socketAddr: new Uint8Array(16),
			relayServer: '',
			secure: false,
			licenceKey, // ← 客户端真实配置的 key(公钥)
			connType: 0,
			token: '',
		},
	},
})

await new Promise((r2) => setTimeout(r2, 2500))
const ci = relay.closedInfo()
if (!ci) {
	console.log('\n★ relay 鉴权通过 —— socket 保持打开')
	console.log('  (说明 license mismatch 已修复)')
	relay.close()
	id.close()
	process.exit(0)
}
console.log(`\n✗ relay 被关闭: code=${ci.code} reason="${ci.reason}"`)
console.log(ci.code === 4001 ? '  → 鉴权失败，licence_key 仍不匹配' : '  → 其它错误')
process.exit(1)
