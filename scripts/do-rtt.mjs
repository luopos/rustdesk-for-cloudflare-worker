/**
 * 量一下「边缘 → Durable Object → 边缘」这一段有多远。
 *
 * 发一个必然失败的 PunchHoleRequest（不存在的 id），hbbs 会立刻回
 * PunchHoleResponse{failure}。中间只经过 hbbs DO，不含设备。
 *
 * 同一个 socket 上重复多次，取分布。
 */
const HOST = process.argv[2] || process.env.RD_HOST || 'rust.example.com'
const ROUNDS = 12

const varint = value => {
	const out = []
	while (value > 0x7f) {
		out.push((value & 0x7f) | 0x80)
		value >>>= 7
	}
	out.push(value)
	return out
}
const lenField = (field, bytes) => [(field << 3) | 2, ...varint(bytes.length), ...bytes]
const strField = (field, text) => lenField(field, [...new TextEncoder().encode(text)])

// RendezvousMessage.union.punch_hole_request = 8
// PunchHoleRequest: id=1, licence_key=2
const punch = (id, key) => {
	const body = [...strField(1, id), ...strField(2, key)]
	return Uint8Array.from([...varint((8 << 3) | 2), ...varint(body.length), ...body])
}

const key = /meta name="rd-server-key" content="([^"]+)"/.exec(
	await (await fetch(`https://${HOST}/client`)).text(),
)?.[1]
if (!key) throw new Error('拿不到 hbbs 公钥')

const socket = new WebSocket(`wss://${HOST}/ws/id`)
socket.binaryType = 'arraybuffer'
await new Promise((resolve, reject) => {
	socket.onopen = resolve
	socket.onerror = () => reject(new Error('ws open failed'))
})

let pending = null
socket.onmessage = event => {
	if (pending) {
		const done = pending
		pending = null
		done(performance.now())
	}
}

const samples = []
for (let i = 0; i < ROUNDS; i++) {
	const received = new Promise(resolve => { pending = resolve })
	const t0 = performance.now()
	// 不存在的 id：hbbs 直接回失败，不经设备。
	socket.send(punch(`9${String(i).padStart(8, '0')}`, key))
	const t1 = await Promise.race([received, new Promise(r => setTimeout(() => r(null), 5000))])
	samples.push(t1 === null ? null : t1 - t0)
}

const good = samples.filter(value => value !== null).sort((a, b) => a - b)
const at = p => good[Math.min(good.length - 1, Math.floor(good.length * p))]
console.log(JSON.stringify({
	host: HOST,
	rounds: ROUNDS,
	timeouts: samples.filter(value => value === null).length,
	hbbsDoRttMs: {
		min: good[0]?.toFixed(1),
		p50: at(0.5)?.toFixed(1),
		p95: at(0.95)?.toFixed(1),
		max: good.at(-1)?.toFixed(1),
	},
	all: samples.map(value => (value === null ? 'timeout' : value.toFixed(0))),
}, null, 1))
socket.close()
