// 完整三方流程验证：确认 RelayResponse.pk 是针对目标 peer 的合法签名
// 用法: node scripts/full-handshake.mjs <domain> <licenceKey> <serverPublicKey>
import { WebSocket } from 'ws'
import * as r from '../src/rendezvous.ts'

const [domain, licenceKey, serverPubB64] = process.argv.slice(2)

const b64ToBytes = (b64) => {
	const bin = atob(b64)
	const out = new Uint8Array(bin.length)
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
	return out
}
function varint(v) {
	const out = []
	while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v >>>= 7 }
	out.push(v)
	return new Uint8Array(out)
}
function encodeIdPk(id, pk) {
	const idBytes = new TextEncoder().encode(id)
	const chunks = [new Uint8Array([0x0a]), varint(idBytes.length), idBytes]
	if (pk.length > 0) chunks.push(new Uint8Array([0x12]), varint(pk.length), pk)
	const total = chunks.reduce((s, c) => s + c.length, 0)
	const out = new Uint8Array(total)
	let o = 0
	for (const c of chunks) { out.set(c, o); o += c.length }
	return out
}

// 每个客户端一个消息队列，支持按类型等待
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
		ws.next = (ms = 20000) =>
			frames.length
				? Promise.resolve(frames.shift())
				: new Promise((res, rej) => {
						waiters.push(res)
						setTimeout(() => rej(new Error('frame timeout')), ms)
					})
		ws.on('error', reject)
		ws.on('open', () => resolve(ws))
	})
}
const send = (ws, m) => ws.send(r.RendezvousMessage.toBinary(m))
const parse = (b) => r.RendezvousMessage.fromBinary(b)

// 目标 peer(A) 用一个已知 pk
const HOST_ID = 'hostE2E' + Math.random().toString(36).slice(2, 6)
const CTRL_ID = 'ctrlE2E' + Math.random().toString(36).slice(2, 6)
const HOST_PK = new Uint8Array(32)
for (let i = 0; i < 32; i++) HOST_PK[i] = (i * 11 + 3) & 0xff

console.log('HOST_ID =', HOST_ID)
console.log('HOST_PK =', Buffer.from(HOST_PK).toString('base64'))

// --- A 注册(带 pk) ---
const host = await open('/ws/id')
send(host, { union: { oneofKind: 'registerPeer', registerPeer: { id: HOST_ID, serial: 0 } } })
const rp = parse(await host.next())
console.log('\n[A] RegisterPeer -> requestPk =', rp.union?.registerPeerResponse?.requestPk)

send(host, {
	union: {
		oneofKind: 'registerPk',
		registerPk: {
			id: HOST_ID,
			uuid: new TextEncoder().encode('uuid-' + HOST_ID),
			pk: HOST_PK,
			oldId: '',
			noRegisterDevice: false,
		},
	},
})
const rpk = parse(await host.next())
console.log('[A] RegisterPk -> result =', rpk.union?.registerPkResponse?.result, '(0=OK)')

// --- B 注册 ---
const ctrl = await open('/ws/id')
send(ctrl, { union: { oneofKind: 'registerPeer', registerPeer: { id: CTRL_ID, serial: 0 } } })
await ctrl.next()
send(ctrl, {
	union: {
		oneofKind: 'registerPk',
		registerPk: {
			id: CTRL_ID,
			uuid: new TextEncoder().encode('uuid-' + CTRL_ID),
			pk: new Uint8Array(32).fill(5),
			oldId: '',
			noRegisterDevice: false,
		},
	},
})
const rpk2 = parse(await ctrl.next())
console.log('[B] RegisterPk -> result =', rpk2.union?.registerPkResponse?.result)

// --- B 请求 relay 到 A ---
send(ctrl, {
	union: {
		oneofKind: 'punchHoleRequest',
		punchHoleRequest: {
			id: HOST_ID,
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

// A 同时会收到 requestRelay
let hostSawRequest = false
host.next(3000).then((b) => {
	const m = parse(b)
	if (m.union?.oneofKind === 'requestRelay') {
		hostSawRequest = true
		console.log('[A] 收到 RequestRelay  uuid =', m.union.requestRelay.uuid?.slice(0, 16) + '...')
	}
}).catch(() => {})

const res = parse(await ctrl.next())
const rr = res.union?.oneofKind === 'relayResponse' ? res.union.relayResponse : null
if (!rr) {
	console.log('\n[B] 未收到 relayResponse:', res.union?.oneofKind, JSON.stringify(res.union))
	process.exit(1)
}

console.log('\n[B] RelayResponse:')
console.log('    relayServer =', rr.relayServer)
console.log('    union.kind  =', rr.union?.oneofKind)
const sig = rr.union?.oneofKind === 'pk' ? rr.union.pk : new Uint8Array(0)
console.log('    pk 字段长度 =', sig.length)

if (sig.length === 0) {
	console.log('\n✗ 致命: pk 为空，客户端必然弹「非安全连接」')
	process.exit(1)
}

// --- 验签 ---
const serverPub = b64ToBytes(serverPubB64)
const verifyKey = await crypto.subtle.importKey(
	'raw', serverPub, { name: 'Ed25519' }, false, ['verify']
)
const payload = encodeIdPk(HOST_ID, HOST_PK)
const valid = await crypto.subtle.verify({ name: 'Ed25519' }, verifyKey, sig, payload)

console.log('\n验签结果:', valid ? '★ PASS —— 签名合法' : '✗ FAIL —— 签名不匹配')

if (!valid) {
	console.log('  期望签名的 payload (hex):', Buffer.from(payload).toString('hex'))
	console.log('  实际收到的签名 (hex)    :', Buffer.from(sig).toString('hex'))
	process.exit(1)
}

// 顺带确认 payload 结构
console.log('  payload 长度 =', payload.length, 'bytes')
console.log('  payload hex  =', Buffer.from(payload).toString('hex').slice(0, 80))

host.close()
ctrl.close()
process.exit(0)
