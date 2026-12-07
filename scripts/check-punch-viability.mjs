/**
 * 判定「这套 Cloudflare 部署还能不能做某种打洞」。
 *
 * 结论全部来自 rustdesk 1.5.3 / rustdesk-server master 的源码，不靠猜。
 * 每个结论都带 `file:line`，源码变了要回来对。
 *
 * 用法：node scripts/check-punch-viability.mjs [--verbose]
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ref = resolve(root, 'reference')
const verbose = process.argv.includes('--verbose')

/** 源码事实。每条的 `proves` 是要在文件里找到的字符串，找不到就说明源码变了。 */
const FACTS = [
	{
		id: 'relay-gate',
		title: '被控端把「用了 ws」直接等同于「必须中继」',
		file: 'rendezvous_mediator.rs',
		proves: ['let local_proxy = use_ws() || Config::is_proxy();', 'let relay = local_proxy || ph.force_relay;'],
		impact: 'use_ws() 为真时 relay=true，下面三条打洞分支全部被 !relay 掐掉。',
	},
	{
		id: 'punch-branches',
		title: '三条打洞的准入条件',
		file: 'rendezvous_mediator.rs',
		proves: [
			'let punch_udp = !relay_v4 && ph.udp_port > 0;',
			'let punch_tcp = !relay_v4 && ph.udp_port <= 0 && ph.webrtc_sdp_offer.is_empty();',
			'let punch_v6 = peer_addr_v6.port() > 0 && !relay;',
		],
		impact: 'UDP/TCP 被 relay_v4 卡（含 relay），IPv6 被 relay 卡。',
	},
	{
		id: 'udp-needs-udp-server',
		title: 'UDP 打洞要先从 hbbs 拿到自己的公网映射端口',
		file: 'client.rs',
		proves: ['msg_out.set_test_nat_request(TestNatRequest {', 'if let Some(rendezvous_message::Union::TestNatResponse(response)) = msg_in.union {'],
		impact: '客户端用同一个 UDP socket 给 hbbs 发 TestNatRequest，靠 hbbs 回包的来源地址观察自己的 NAT 映射。',
	},
	{
		id: 'udp-server-refuses-udp',
		title: '原生 hbbs 明确不支持 UDP 通道上的 punch 请求',
		file: 'rdserver_rendezvous.rs',
		proves: ['// UDP PunchHoleRequest is intentionally unsupported.'],
		impact: 'UDP 只走 TCP/WS 信令。而 TestNatResponse 必须由 UDP 回，Cloudflare Worker 没有 UDP API。',
	},
	{
		id: 'tcp-punch-closes-signal',
		title: 'TCP 打洞要关掉信令 socket，复用它绑定的本地端口',
		file: 'client.rs',
		proves: ['TCP punching closes the rendezvous socket before binding a new connection to the same'],
		impact: '这个 socket 是 wss:// 到 Cloudflare 的 TLS 连接，关掉再绑同一端口毫无意义。',
	},
	{
		id: 'ipv6-gate',
		title: 'IPv6 打洞的准入条件，以及它为什么能被 use_ws 卡住',
		file: 'rendezvous_mediator.rs',
		proves: [
			'let punch_v6 = peer_addr_v6.port() > 0 && !relay;',
			'let local_proxy = use_ws() || Config::is_proxy();',
		],
		impact: 'relay 含 use_ws()。use_ws() 只读 allow-websocket 配置，不看本次连接是否真是 ws —— 所以显式 wss:// 端点能绕开这一条。',
	},
	{
		id: 'ipv6-self-reported',
		title: 'IPv6 地址由客户端自己 mangle，不依赖服务端观察',
		file: 'common.rs',
		proves: [
			'pub async fn get_ipv6_socket() -> Option<(Arc<UdpSocket>, bytes::Bytes)> {',
			'hbb_common::AddrMangle::encode(local_addr_v6).into(),',
		],
		impact: '这是 v6 能只靠转发成立的原因：地址不是服务端看来的，是两端各自 bind 后自报的。',
	},
	{
		id: 'use-ws-is-config-only',
		title: 'use_ws() 只读配置项，与连接实际协议无关',
		file: 'hbb_config.rs',
		proves: ['pub fn use_ws() -> bool {', 'option2bool(option, &Config::get_option(option))'],
		impact: '配合 connect_tcp 尊重显式 wss:// 端点，可以让信令走 WS 而 use_ws() 为 false。',
	},
	{
		id: 'secure-tcp-skipped-under-ws',
		title: 'use_ws() 为真时跳过 KX；为假时必须真的做密钥交换',
		file: 'common.rs',
		proves: ['if use_ws() {', 'return Ok(());'],
		impact: '绕开 use_ws() 的代价：Worker 必须实现 hbbs 侧 KX（box_::seal 一个 secretbox key），否则握手卡死。',
	},
	{
		id: 'webrtc-viable-gate',
		title: '被控端答不答 WebRTC，只看 offer 和 TURN，不看 ws',
		file: 'rendezvous_mediator.rs',
		proves: [
			'let webrtc_viable = !ph.webrtc_sdp_offer.is_empty()',
			'// No enable-webrtc check here: it is LocalConfig, which the UI process writes and never',
		],
		impact: '这是唯一一条在 ws 部署上仍然通的路 —— ICE 自己开 socket，Worker 只做信令。',
	},
	{
		id: 'webrtc-default-off',
		title: '自建域名下 WebRTC 开关默认是 N',
		file: 'common.rs',
		proves: ['host == "rustdesk.com" || host.ends_with(".rustdesk.com")', 'return "N".to_owned();'],
		impact: '自建域名（非 rustdesk.com）下，LocalConfig 没写这个键时读成 N。手机必须去 UI 里手动开。',
	},
	{
		id: 'ice-servers-not-pushable',
		title: 'ice-servers 是本地 Config，服务端下发不了',
		file: 'webrtc.rs',
		proves: ['Self::parse_ice_servers(&config::Config::get_option(', 'config::keys::OPTION_ICE_SERVERS,'],
		impact: 'ConfigUpdate 只有 serial + rendezvous_servers 两个字段，没有 ICE/TURN 通道。想加 TURN 只能逐台改客户端。',
	},
]

function checkFact(fact) {
	const path = fact.file.startsWith('../')
		? resolve(root, fact.file)
		: resolve(ref, fact.file)
	if (!existsSync(path)) {
		return { ...fact, status: 'missing', detail: `源码不在：${path}` }
	}
	const text = readFileSync(path, 'utf8')
	const missing = fact.proves.filter((needle) => !text.includes(needle))
	if (missing.length > 0) {
		return {
			...fact,
			status: 'drifted',
			detail: `找不到这些片段（源码可能变了，结论要重新核）：\n    ${missing.join('\n    ')}`,
		}
	}
	return { ...fact, status: 'ok', detail: '' }
}

const results = FACTS.map(checkFact)

console.log('打洞可行性核查 —— 依据 reference/ 下的上游源码\n')

let failed = 0
let missing = 0
for (const r of results) {
	const mark = r.status === 'ok' ? '✓' : r.status === 'missing' ? '?' : '✗'
	// 缺源码不算失败：`reference/` 是 gitignore 的第三方副本，干净克隆上本来就没有。
	// 只有「源码在、但片段找不到」才是真的需要人回来看（上游改了，结论要重核）。
	if (r.status === 'drifted') failed++
	if (r.status === 'missing') missing++
	console.log(`${mark} ${r.title}`)
	if (r.status !== 'ok') {
		console.log(`  ${r.detail}`)
	}
	if (verbose || r.status === 'ok') {
		console.log(`  ${r.file}`)
		console.log(`  → ${r.impact}`)
	}
	console.log()
}

if (missing > 0) {
	console.log(`注意：${missing} 条事实因为 reference/ 里缺源码没能核对。`)
	console.log('补源码：见 DEPLOY.md「打洞可行性」一节的下载命令。\n')
}

console.log('─'.repeat(72))
console.log(`
判定（针对本部署：allow-websocket=Y，全部流量走 wss://<host>/ws/…）

  UDP 打洞     ✗ 不可行
    两道死锁：① 被控端 use_ws() → relay=true → punch_udp=false；
    ② 就算绕过①，客户端要先靠 hbbs 用 UDP 回 TestNatResponse 观察自己的
    公网端口，而 Cloudflare Worker 没有 UDP API，也拿不到真实源端口。

  TCP 打洞     ✗ 不可行
    punch_tcp 被 relay_v4 卡死（relay_v4 含 relay，而 relay 含 use_ws()）。
    而且它的原理是关掉信令 socket、复用同一本地端口向对端发起连接 ——
    这里的信令 socket 是到 Cloudflare 的 TLS 连接，复用毫无意义。

  IPv6 打洞    ⚠ 有条件可行
    punch_v6 的准入是 "!relay"，而 relay 含 use_ws()。use_ws() 只读
    allow-websocket 配置，不看本次连接实际是什么 —— 所以把
    custom-rendezvous-server 写成显式 wss://.../ws/id 时信令仍是 WS，
    但 use_ws() 为 false，relay 也就为 false。
    地址无需服务端观察：两端各自 mangle 自己绑定的公网 IPv6，Worker 只转发。
    代价：secure_tcp 不再跳过 KX，Worker 必须实现 hbbs 侧密钥交换。

  WebRTC       ✓ 可行（无需改客户端配置）
    被控端的 webrtc_viable 只看 offer 非空 + 没有 proxy，不检查 use_ws()。
    ICE 自己开 UDP socket 收集候选，Worker 只转发 SDP 和 trickle candidate。
    前置条件：控制端必须开 enable-webrtc（自建域名下默认 N）。
`)

process.exit(failed === 0 ? 0 : 1)
