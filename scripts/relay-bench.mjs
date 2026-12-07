/**
 * 中继链路基准：把「走 CF 中继到底有多慢」变成数字。
 *
 * 不碰真机：自己开两条 `/ws/relay`，用同一个随机 uuid 配对（DO 按 uuid
 * 分 initiator/acceptor），然后在这条自己配自己的链路上测量。走的就是
 * 浏览器中继的完整路径：
 *
 *   本机 → Cloudflare 边缘 → hbbr DO → Cloudflare 边缘 → 本机
 *
 * 三个指标：
 *   baseline   一次普通 HTTPS 往返（不碰 DO），代表纯网络
 *   oneWay     A→B / B→A 的单向延迟，载荷里带发送时间戳，不靠 ping-pong 轮询
 *   throughput 单向连续 16 KiB 帧的实测吞吐
 *
 * 用法：node scripts/relay-bench.mjs [主机] [单向样本数]
 */
import { performance } from 'node:perf_hooks'

const HOST = process.argv[2] || process.env.RD_HOST || 'rust.example.com'
const SAMPLES = Number(process.argv[3] || 150)
const SAMPLE_INTERVAL_MS = 20
const BULK_FRAMES = Number(process.argv[4] || 200)
const BULK_BYTES = 16 * 1024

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

/** RequestRelay：id=1 uuid=2 socket_addr=3 relay_server=4 secure=5 licence_key=6 */
function requestRelayFrame({ uuid, licenceKey }) {
	const body = [
		...strField(2, uuid),
		...lenField(3, new Uint8Array([1, 2, 3, 4])),
		...strField(4, HOST),
		...[(5 << 3) | 0, 1],
		...strField(6, licenceKey),
	]
	// RendezvousMessage.union.request_relay = 18；tag 146 必须 varint 成两字节
	return Uint8Array.from([...varint((18 << 3) | 2), ...varint(body.length), ...body])
}

const key = /meta name="rd-server-key" content="([^"]+)"/.exec(
	await (await fetch(`https://${HOST}/client`)).text(),
)?.[1]
if (!key) throw new Error('拿不到 hbbs 公钥')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async (predicate, timeoutMs) => {
	const started = performance.now()
	while (performance.now() - started < timeoutMs) {
		if (predicate()) return true
		await sleep(2)
	}
	return predicate()
}

function openSocket(label) {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(`wss://${HOST}/ws/relay`)
		socket.binaryType = 'arraybuffer'
		const timer = setTimeout(() => reject(new Error('relay socket open timeout')), 10_000)
		socket.onopen = () => {
			clearTimeout(timer)
			resolve(socket)
		}
		socket.onerror = () => {
			clearTimeout(timer)
			reject(new Error('relay socket error'))
		}
		socket.onclose = event => console.error(`[${label}] closed ${event.code} ${event.reason}`)
	})
}

const stamp = new Uint8Array(9)
function stamped(value) {
	stamp[0] = 0x42
	new DataView(stamp.buffer).setFloat64(1, value)
	return stamp.slice()
}

async function main() {
	// --- 纯网络基线 ---
	const baseline = []
	for (let i = 0; i < 8; i++) {
		const t0 = performance.now()
		await fetch(`https://${HOST}/healthz`, { cache: 'no-store' })
		baseline.push(performance.now() - t0)
	}

	const a = await openSocket('a')
	const b = await openSocket('b')
	const relayId = `bench-${Math.random().toString(36).slice(2, 10)}`
	const inbox = { a: [], b: [] }
	a.onmessage = event => inbox.a.push(new Uint8Array(event.data))
	b.onmessage = event => inbox.b.push(new Uint8Array(event.data))

	a.send(requestRelayFrame({ uuid: relayId, licenceKey: key }))
	b.send(requestRelayFrame({ uuid: relayId, licenceKey: key }))

	a.send(stamped(performance.now()))
	if (!await waitFor(() => inbox.b.length > 0, 6000)) {
		throw new Error('两条 socket 没配上对（中继未转发）')
	}
	inbox.b.length = 0
	await sleep(100)

	// --- 单向延迟：载荷带发送时间戳，接收端算差值 ---
	// 丢帧不中断：丢多少本身就是结论（中继卡住/丢帧正是「太慢」的体感来源）。
	const oneWay = { a2b: [], b2a: [] }
	const lost = { a2b: 0, b2a: 0 }
	for (let i = 0; i < SAMPLES; i++) {
		const before = inbox.b.length
		a.send(stamped(performance.now()))
		if (!await waitFor(() => inbox.b.length > before, 8000)) {
			lost.a2b++
			await sleep(200)
			continue
		}
		const frame = inbox.b.shift()
		oneWay.a2b.push(performance.now() - new DataView(frame.buffer, frame.byteOffset).getFloat64(1))
		await sleep(SAMPLE_INTERVAL_MS)
	}
	for (let i = 0; i < SAMPLES; i++) {
		const before = inbox.a.length
		b.send(stamped(performance.now()))
		if (!await waitFor(() => inbox.a.length > before, 8000)) {
			lost.b2a++
			await sleep(200)
			continue
		}
		const frame = inbox.a.shift()
		oneWay.b2a.push(performance.now() - new DataView(frame.buffer, frame.byteOffset).getFloat64(1))
		await sleep(SAMPLE_INTERVAL_MS)
	}

	// --- 吞吐 ---
	const frame = new Uint8Array(BULK_BYTES)
	frame[0] = 0x99
	let received = 0
	b.onmessage = () => { received++ }
	const t0 = performance.now()
	for (let i = 0; i < BULK_FRAMES; i++) {
		a.send(frame)
		if (a.bufferedAmount > 1 << 20) await waitFor(() => a.bufferedAmount < 1 << 19, 5000)
	}
	const drained = await waitFor(() => received >= BULK_FRAMES, 30_000)
	const elapsed = performance.now() - t0

	const stat = values => {
		const sorted = [...values].sort((x, y) => x - y)
		const at = p => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
		return {
			p50: +at(0.5).toFixed(1),
			p95: +at(0.95).toFixed(1),
			avg: +(sorted.reduce((sum, v) => sum + v, 0) / sorted.length).toFixed(1),
			max: +sorted.at(-1).toFixed(1),
		}
	}

	console.log(JSON.stringify({
		host: HOST,
		httpsBaselineMs: stat(baseline),
		relayOneWayMs: { a2b: stat(oneWay.a2b), b2a: stat(oneWay.b2a) },
		lost,
		throughputMbps: +((received * BULK_BYTES * 8) / (elapsed / 1000) / 1e6).toFixed(2),
		bulk: `${received}/${BULK_FRAMES}`,
		drained,
	}, null, 1))

	a.close()
	b.close()
}

await main()
