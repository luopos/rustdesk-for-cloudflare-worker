// 严格模拟客户端 decode_id_pk：signed = signature(64) || IdPk(message)
// 用法: node scripts/client-verify.mjs <domain> <licenceKey> <serverPublicKey>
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

const HOST_ID = 'hostCv' + Math.random().toString(36).slice(2, 6)
const CTRL_ID = 'ctrlCv' + Math.random().toString(36).slice(2, 6)
const HOST_PK = new Uint8Array(32)
for (let i = 0; i < 32; i++) HOST_PK[i] = (i * 13 + 7) & 0xff

// A 注册
const host = await open('/ws/id')
send(host, { union: { oneofKind: 'registerPeer', registerPeer: { id: HOST_ID, serial: 0 } } })
await host.next()
send(host, {
	union: {
		oneofKind: 'registerPk',
		registerPk: {
			id: HOST_ID, uuid: new TextEncoder().encode('u-' + HOST_ID),
			pk: HOST_PK, oldId: '', noRegisterDevice: false,
		},
	},
})
await host.next()

// B 注册
const ctrl = await open('/ws/id')
send(ctrl, { union: { oneofKind: 'registerPeer', registerPeer: { id: CTRL_ID, serial: 0 } } })
await ctrl.next()
send(ctrl, {
	union: {
		oneofKind: 'registerPk',
		registerPk: {
			id: CTRL_ID, uuid: new TextEncoder().encode('u-' + CTRL_ID),
			pk: new Uint8Array(32).fill(9), oldId: '', noRegisterDevice: false,
		},
	},
})
await ctrl.next()

// B 请求 relay
send(ctrl, {
	union: {
		oneofKind: 'punchHoleRequest',
		punchHoleRequest: {
			id: HOST_ID, natType: 0, licenceKey, connType: 0, token: '',
			version: '1.4.9', udpPort: 0, forceRelay: true, upnpPort: 0,
			socketAddr: new Uint8Array(0), socketAddrV6: new Uint8Array(0), relayServer: '',
		},
	},
})

const res = parse(await ctrl.next())
const rr = res.union?.oneofKind === 'relayResponse' ? res.union.relayResponse : null
if (!rr || rr.union?.oneofKind !== 'pk') {
	console.log('✗ 没有 pk 字段')
	process.exit(1)
}

const signed = rr.union.pk
console.log('收到 pk 字段长度 =', signed.length)
console.log('  (客户端要求 >= 65: 64字节签名 + IdPk 消息)')

// ---------- 严格模拟客户端 decode_id_pk ----------
if (signed.length <= 64) {
	console.log('\n✗ FAIL: 长度 <= 64，客户端会报 invalid public key')
	process.exit(1)
}

const sig = signed.subarray(0, 64)
const message = signed.subarray(64)
console.log('  签名部分 =', sig.length, 'bytes')
console.log('  消息部分 =', message.length, 'bytes')

// 客户端: sign::verify(signed, pk) → IdPk::parse_from_bytes → 检查 id
const serverPub = b64ToBytes(serverPubB64)
const verifyKey = await crypto.subtle.importKey('raw', serverPub, { name: 'Ed25519' }, false, ['verify'])
const sigOk = await crypto.subtle.verify({ name: 'Ed25519' }, verifyKey, sig, message)
console.log('\n步骤1 验签:', sigOk ? '★ PASS' : '✗ FAIL')

if (!sigOk) {
	console.log('  消息 hex =', Buffer.from(message).toString('hex').slice(0, 100))
	process.exit(1)
}

// 解析 IdPk{ id, pk } 手工确认
let idx = 0
function readVarint() {
	let result = 0, shift = 0
	while (true) {
		const b = message[idx++]
		result |= (b & 0x7f) << shift
		if ((b & 0x80) === 0) break
		shift += 7
	}
	return result
}
let gotId = '', gotPk = new Uint8Array(0)
while (idx < message.length) {
	const tag = message[idx++]
	const field = tag >> 3
	const wire = tag & 0x07
	if (wire !== 2) { console.log('意外的 wire type:', wire); break }
	const len = readVarint()
	const val = message.subarray(idx, idx + len)
	idx += len
	if (field === 1) gotId = new TextDecoder().decode(val)
	if (field === 2) gotPk = val
}
console.log('步骤2 解析 IdPk:')
console.log('  id =', JSON.stringify(gotId), gotId === HOST_ID ? '★ 匹配' : '✗ 不匹配 (期望 ' + HOST_ID + ')')
console.log('  pk 长度 =', gotPk.length, gotPk.length === 32 ? '★' : '✗')
console.log('  pk hex =', Buffer.from(gotPk).toString('hex').slice(0, 40))

const idOk = gotId === HOST_ID
const pkOk = gotPk.length === 32 && Buffer.compare(Buffer.from(gotPk), Buffer.from(HOST_PK)) === 0
console.log('步骤3 pk 内容:', pkOk ? '★ 与登记的一致' : '✗ 不一致')

const allOk = sigOk && idOk && pkOk
console.log('\n' + (allOk ? '★ 全部通过 —— 客户端应能建立安全连接' : '✗ 有失败项'))

host.close()
ctrl.close()
process.exit(allOk ? 0 : 1)
