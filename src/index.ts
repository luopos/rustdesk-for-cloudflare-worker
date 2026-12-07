import { Hono, type Context } from 'hono'
import { Hbbs as Hbbs_, Hbbr as Hbbr_ } from './hbbs'
import type { WorkerEnv } from './env'
import { readLocationHint, RELAY_DO_NAME, RENDEZVOUS_DO_NAME } from './protocol-utils'
import { getServerSigner } from './signing'
import { ensureAccountKey } from './account-key'
import { readSessionToken, hashSessionToken } from './auth'
import { findSessionUser } from './db'
import { isWebSocketUpgrade, upgradeRequiredResponse } from './websocket'
import { api } from './api'
import { clientApi } from './client-api'
import { renderWebClient, renderWebClientSelftest } from './webclient-page'
import {
	WEBCLIENT_BUNDLE_GZIP,
	WEBCLIENT_BUNDLE_VERSION,
	WEBCLIENT_SELFTEST_GZIP,
	WEBCLIENT_SELFTEST_VERSION,
} from './webclient-bundle'
import { inflateBundle } from './webclient-asset'
import { renderConsole } from './ui'

export class Hbbs extends Hbbs_ { }
export class Hbbr extends Hbbr_ { }

const app = new Hono<{ Bindings: WorkerEnv }>()

/**
 * 本部署自己的服务器公钥。
 *
 * 以前这个值由用户在「服务器」页签手填、存进 D1 再带给网页客户端。现在页签
 * 没了，公钥直接从 hbbs 的签名私钥派生——同一个部署只有一个正确答案，
 * 让用户抄一遍纯属多余，抄错还会导致 KX 验签失败。
 */
async function serverPublicKey(env: WorkerEnv, request: Request): Promise<string> {
	if (env.ACCOUNT_ISOLATION === '1') {
		const token = readSessionToken(request)
		const user = token ? await findSessionUser(env.DB, await hashSessionToken(token), Date.now()) : null
		return user ? ensureAccountKey(env, user.id) : ''
	}
	const signer = await getServerSigner(env, env.HBBS_SIGN_SK)
	return signer?.publicKeyBase64 ?? ''
}

app.get('/', async (c) => {
	c.header('Cache-Control', 'private, no-store')
	const url = new URL(c.req.url)
	return c.html(renderConsole({
		host: url.host,
		origin: url.origin,
		serverKey: await serverPublicKey(c.env, c.req.raw),
	}))
})

app.get('/healthz', (c) => c.json({ ok: true, service: 'rustdesk-relay' }))

/**
 * 网络诊断：返回请求落到哪个 Cloudflare 边缘节点，以及建议的 DO 区域。
 *
 * 延迟排查全靠这个。RustDesk 的 rendezvous/relay 连接会分别落到**离各自客户端
 * 最近**的边缘节点，但 Durable Object 是单点（`DO_LOCATION_HINT`），所以
 * 「我连的是哪个 colo」和「DO 钉在哪个区域」是两件不同的事。手机端报延迟高时，
 * 先让它打开这个地址看 `colo`，再看 `doLocationHint` —— 两者跨大洲就是绕路了。
 *
 * 不含任何用户数据，纯网络元信息，所以不需要登录。
 */
app.get('/api/net/info', (c) => {
	const cf = (c.req.raw as Request & { cf?: IncomingRequestCfProperties }).cf
	return c.json({
		colo: cf?.colo ?? '',
		country: cf?.country ?? '',
		city: cf?.city ?? '',
		region: cf?.region ?? '',
		asn: cf?.asn ?? 0,
		asOrganization: cf?.asOrganization ?? '',
		// DO 位置是部署级配置，不是请求级事实。这里回显只是为了
		// 让人一眼看出「边缘节点在 HKG、DO 在 apac」这种是否匹配。
		doLocationHint: readLocationHint(c.env.DO_LOCATION_HINT),
	})
})

/**
 * 网页客户端：浏览器里直接连设备、看画面、发键鼠。
 *
 * 走的是中继路径（浏览器没有 UDP，打不了洞），逻辑在 `src/webclient/`。
 * 页面和 bundle 都在 Worker 里，不需要静态资源绑定。
 */
app.get('/client', async (c) => {
	c.header('Cache-Control', 'private, no-store')
	const url = new URL(c.req.url)
	return c.html(renderWebClient({
		host: url.host,
		origin: url.origin,
		version: WEBCLIENT_BUNDLE_VERSION,
		serverKey: await serverPublicKey(c.env, c.req.raw),
		accountIsolation: c.env.ACCOUNT_ISOLATION === '1',
	}))
})

app.get('/client/app.js', async (c) => {
	return c.body(await inflateBundle(WEBCLIENT_BUNDLE_GZIP), 200, {
		'Content-Type': 'text/javascript; charset=utf-8',
		// URL 里带了内容指纹（`?v=<hash>`），换 bundle 就是换 URL，
		// 所以可以放心长缓存。
		'Cache-Control': 'public, max-age=31536000, immutable',
	})
})

/**
 * 解码自检页。没有真实设备密码时，用它确认 WebCodecs 和 `VideoRenderer`
 * 这条链是通的 —— 浏览器里自己编一段 VP8 再解回来。
 */
app.get('/client/selftest', (c) => {
	const url = new URL(c.req.url)
	return c.html(renderWebClientSelftest({
		host: url.host,
		origin: url.origin,
		version: WEBCLIENT_SELFTEST_VERSION,
	}))
})

app.get('/client/selftest.js', async (c) => {
	return c.body(await inflateBundle(WEBCLIENT_SELFTEST_GZIP), 200, {
		'Content-Type': 'text/javascript; charset=utf-8',
		'Cache-Control': 'public, max-age=31536000, immutable',
	})
})

/**
 * 打一条连接来源日志。
 *
 * 只靠客户端自己的日志分不清「延迟高」是网络差还是绕路：手机的 WebSocket
 * 落到哪个边缘节点、DO 又被钉在哪个大区，只有服务端两边都看得见才能对上。
 * 一条 `colo=HKG do=apac` 就够判断了。
 */
function logUpgrade(label: string, c: Context<{ Bindings: WorkerEnv }>): void {
	const cf = (c.req.raw as Request & { cf?: IncomingRequestCfProperties }).cf
	console.log(JSON.stringify({
		message: label,
		colo: cf?.colo ?? '',
		country: cf?.country ?? '',
		asOrganization: cf?.asOrganization ?? '',
		doLocationHint: readLocationHint(c.env.DO_LOCATION_HINT),
	}))
}

app.get('/ws/id', async (c) => {
	if (!isWebSocketUpgrade(c.req.raw)) {
		return upgradeRequiredResponse()
	}

	logUpgrade('rendezvous dial', c)
	const hbbsId = c.env.HBBS.idFromName(RENDEZVOUS_DO_NAME)
	const hbbsObj = c.env.HBBS.get(hbbsId, {
		locationHint: readLocationHint(c.env.DO_LOCATION_HINT),
	})
	// 不改 Request 也不加 header：WebSocket upgrade 请求的 headers 是不可写的
	// （`set()` 直接抛），而 `new Request(...)` 会丢掉构造器复制不了的
	// `webSocket` 属性。DO 侧的 `req.cf` 仍然保留原始请求的信息，够用了。
	return hbbsObj.fetch(c.req.raw)
})

// RustDesk clients with `allow-websocket=Y` dial `wss://host/ws/relay` and put
// the relay uuid in the `RequestRelay` message body, exactly like the native
// TCP relay. Both routes therefore land on the *same* relay Durable Object;
// the relay pairs connections by `RequestRelay.uuid` internally.
//
// `/ws/relay/:session` is kept only so links minted by earlier builds (which
// embedded a per-session DO id in the path) keep working. The path parameter is
// deliberately ignored — it must never be used as a DO id again, or every
// legacy link would recreate the one-session-per-DO model.
async function relayUpgrade(c: Context<{ Bindings: WorkerEnv }>): Promise<Response> {
	if (!isWebSocketUpgrade(c.req.raw)) {
		return upgradeRequiredResponse()
	}

	logUpgrade('relay dial', c)
	const hbbrId = c.env.HBBR.idFromName(RELAY_DO_NAME)
	// 必须显式给 locationHint，且和 hbbs 侧 `warmup()` 用的完全一致。
	// 首次 `get()` 不带 hint 时位置由 Cloudflare 自行决定，一旦钉歪，
	// 后面再改 hint 也搬不动（对象位置在创建时就固定了）。
	const hbbrObj = c.env.HBBR.get(hbbrId, {
		locationHint: readLocationHint(c.env.DO_LOCATION_HINT),
	})
	return hbbrObj.fetch(c.req.raw)
}

app.get('/ws/relay', relayUpgrade)
app.get('/ws/relay/:session', relayUpgrade)

/**
 * RustDesk **客户端**的账号接口（Pro 协议的一个子集）。
 *
 * 客户端设置里填了 `api-server` 之后主界面会出现「登录」入口，走的就是
 * `/api/login` + `/api/currentUser`。和网页控制台共用同一张 `users` 表，
 * 但 token 是独立的（存 `sessions`，只存 SHA-256）。
 *
 * **必须挂在控制台之前**：控制台的 `api.use('*', guardMutation)` 会注册成
 * `/api/*` 的中间件，挂在后面就会连客户端请求一起要求
 * `Content-Type: application/json`。客户端本来就带这个头，但少一层无谓的
 * 依赖更稳。两边路径不重叠，`/api/peers` 那个例外由控制台的处理函数
 * 按 query 分流。
 */
app.route('/api', clientApi)

app.route('/api', api)

app.all('/api/*', (c) => {
	// 其余 RustDesk Pro API（`/api/sysinfo`、`/api/heartbeat`、`/api/devices/*`、
	// `/api/audit/*` …）本部署没有实现，保持 JSON 404，别让客户端拿到 HTML。
	return c.json({ error: 'API endpoint not implemented' }, 404)
})

// Any other unmatched path lands on the console.
app.notFound((c) => c.redirect('/', 302))

export default app
