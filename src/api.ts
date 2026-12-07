/**
 * 账号系统 HTTP API，挂在 `/api` 下。
 *
 * 约定：
 * - 所有响应都是 JSON；错误统一 `{ error: string }` + 合适的状态码。
 * - 会话走 HttpOnly Cookie（浏览器）或 `Authorization: Bearer`（脚本）。
 * - 所有写操作强制 `Content-Type: application/json` 且校验 Origin，
 *   配合 `SameSite=Lax` 挡 CSRF。
 * - PATCH 是「整体替换可变字段」，不是局部合并——前端每次都会带全量，
 *   这样语义只有一种，不会出现「没传的字段到底清空还是保留」的歧义。
 */
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import type { WorkerEnv } from './env'
import * as store from './db'
import {
	clearSessionCookie,
	hashPassword,
	hashSessionToken,
	isValidUsername,
	MAX_DISPLAY_NAME_LENGTH,
	MAX_USERNAME_LENGTH,
	MIN_USERNAME_LENGTH,
	newSessionToken,
	normalizeUsername,
	passwordProblem,
	readPbkdf2Iterations,
	readSessionToken,
	sessionCookie,
	SESSION_TTL_MS,
	verifyPassword,
} from './auth'
import { isValidPeerId, resolveRelayHost } from './protocol-utils'
import { ensureAccountKey } from './account-key'
import { getServerSigner } from './signing'
import { fetchOnlinePeers } from './online'
import { clientIp, consumeAttempt } from './rate-limit'
import { credentialSecret, openPassword, peerCredentialAad, sealPassword } from './credential'

type ApiEnv = { Bindings: WorkerEnv; Variables: { user: store.UserRow } }

const MAX_SERVERS_PER_USER = 50
const MAX_PEERS_PER_USER = 500
const MAX_NAME_LENGTH = 60
const MAX_HOST_LENGTH = 253
const MAX_PUBLIC_KEY_LENGTH = 200
const MAX_NOTE_LENGTH = 500
const MAX_GROUP_LENGTH = 40
const MAX_TAGS = 8
const MAX_TAG_LENGTH = 24
/** 在线状态刷新落库的最小间隔，避免控制台开着不动时反复写同一行。 */
const SEEN_REFRESH_MS = 5 * 60 * 1000

const DUMMY_PASSWORD_HASH =
	'pbkdf2-sha256$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='

// --- 小工具 ----------------------------------------------------------------

function jsonError(c: Context<ApiEnv>, status: 400 | 401 | 403 | 404 | 409 | 415 | 429 | 500, message: string) {
	return c.json({ error: message }, status)
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? value as Record<string, unknown>
		: null
}

async function readJsonObject(c: Context<ApiEnv>): Promise<Record<string, unknown> | null> {
	try {
		return asRecord(await c.req.json())
	} catch {
		return null
	}
}

/** Trimmed string, or null when the field is missing / not a string / too long. */
function optionalString(value: unknown, maxLength: number): string | null {
	if (value === undefined || value === null) {
		return ''
	}
	if (typeof value !== 'string') {
		return null
	}
	const trimmed = value.trim()
	return trimmed.length <= maxLength ? trimmed : null
}

function requiredString(value: unknown, maxLength: number): string | null {
	const parsed = optionalString(value, maxLength)
	return parsed && parsed.length > 0 ? parsed : null
}

/**
 * Bare `host` or `host:port`. RustDesk 的 `check_relay_request()` 会拿这个值
 * 跟客户端本地配置做 `check_port` 比对，带 scheme 或路径永远不匹配，
 * 所以这里直接把不合法的输入挡在入库前。
 */
const HOST_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:\d{1,5})?$/

function normalizeHost(value: unknown, { allowEmpty }: { allowEmpty: boolean }): string | null {
	const raw = optionalString(value, MAX_HOST_LENGTH + 8)
	if (raw === null) {
		return null
	}
	if (raw.length === 0) {
		return allowEmpty ? '' : null
	}
	// 容忍用户粘贴 https://host/ 这种，自动剥掉协议和路径。
	let candidate = raw
	const schemeIndex = candidate.indexOf('://')
	if (schemeIndex >= 0) {
		candidate = candidate.slice(schemeIndex + 3)
	}
	const slashIndex = candidate.indexOf('/')
	if (slashIndex >= 0) {
		candidate = candidate.slice(0, slashIndex)
	}
	if (candidate.length === 0 || candidate.length > MAX_HOST_LENGTH) {
		return null
	}
	if (!HOST_PATTERN.test(candidate)) {
		return null
	}
	const portIndex = candidate.lastIndexOf(':')
	if (portIndex >= 0) {
		const port = Number(candidate.slice(portIndex + 1))
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			return null
		}
	}
	return candidate
}

function normalizeApiHost(value: unknown): string | null {
	const raw = optionalString(value, MAX_HOST_LENGTH + 16)
	if (raw === null) {
		return null
	}
	if (raw.length === 0) {
		return ''
	}
	try {
		const url = new URL(raw.includes('://') ? raw : `https://${raw}`)
		if (url.protocol !== 'https:' && url.protocol !== 'http:') {
			return null
		}
		if (url.pathname !== '/' || url.search || url.hash) {
			return null
		}
		return url.origin
	} catch {
		return null
	}
}

function normalizePublicKey(value: unknown): string | null {
	const raw = optionalString(value, MAX_PUBLIC_KEY_LENGTH)
	if (raw === null) {
		return null
	}
	if (raw.length === 0) {
		return ''
	}
	return /^[A-Za-z0-9+/=_-]+$/.test(raw) ? raw : null
}

function normalizeTags(value: unknown): string | null {
	const raw = optionalString(value, 400)
	if (raw === null) {
		return null
	}
	const seen = new Set<string>()
	for (const piece of raw.split(',')) {
		const tag = piece.trim().toLowerCase()
		if (tag.length === 0) {
			continue
		}
		if (tag.length > MAX_TAG_LENGTH) {
			return null
		}
		seen.add(tag)
		if (seen.size > MAX_TAGS) {
			return null
		}
	}
	return [...seen].join(',')
}

function parseBooleanFlag(value: unknown, fallback: boolean): boolean | null {
	if (value === undefined || value === null) {
		return fallback
	}
	if (typeof value === 'boolean') {
		return value
	}
	return null
}

// --- 中间件 ----------------------------------------------------------------

const guardMutation: MiddlewareHandler<ApiEnv> = async (c, next) => {
	if (c.req.method === 'GET' || c.req.method === 'HEAD') {
		return next()
	}
	const contentType = (c.req.header('Content-Type') ?? '').toLowerCase()
	if (!contentType.includes('application/json')) {
		return jsonError(c, 415, 'Content-Type 必须是 application/json')
	}
	const origin = c.req.header('Origin')
	if (origin && origin !== new URL(c.req.url).origin) {
		return jsonError(c, 403, '跨站请求被拒绝')
	}
	return next()
}

const requireUser: MiddlewareHandler<ApiEnv> = async (c, next) => {
	const token = readSessionToken(c.req.raw)
	if (!token) {
		return jsonError(c, 401, '未登录')
	}
	const user = await store.findSessionUser(c.env.DB, await hashSessionToken(token), Date.now())
	if (!user) {
		return jsonError(c, 401, '登录已失效，请重新登录')
	}
	c.set('user', user)
	return next()
}

const requireAdmin: MiddlewareHandler<ApiEnv> = async (c, next) => {
	const user = c.get('user')
	if (!user) {
		return jsonError(c, 401, '未登录')
	}
	if (user.is_admin === 0) {
		return jsonError(c, 403, '只有管理员能改这个')
	}
	return next()
}

// --- 路由 ------------------------------------------------------------------

export const api = new Hono<ApiEnv>()

api.use('*', guardMutation)

// 认证 ----------------------------------------------------------------------

api.post('/auth/register', async (c) => {
	const body = await readJsonObject(c)
	if (!body) {
		return jsonError(c, 400, '请求体不是合法 JSON')
	}

	const username = normalizeUsername(typeof body.username === 'string' ? body.username : '')
	if (!isValidUsername(username)) {
		return jsonError(
			c,
			400,
			`用户名 ${MIN_USERNAME_LENGTH}–${MAX_USERNAME_LENGTH} 位，只能用字母、数字、下划线、点、短横线`,
		)
	}
	const password = typeof body.password === 'string' ? body.password : ''
	const problem = passwordProblem(password)
	if (problem) {
		return jsonError(c, 400, problem)
	}
	const displayName = optionalString(body.displayName, MAX_DISPLAY_NAME_LENGTH)
	if (displayName === null) {
		return jsonError(c, 400, `昵称最多 ${MAX_DISPLAY_NAME_LENGTH} 字`)
	}

	const now = Date.now()
	if (!consumeAttempt(`register:${clientIp(c)}`, now)) {
		return jsonError(c, 429, '注册太频繁，请稍后再试')
	}

	// 管理员可以在「设置」里关掉注册。先判开关再查重，避免关掉之后
	// 还能通过 409/201 的差异探测哪些用户名存在。
	if (!(await store.isRegistrationAllowed(c.env.DB))) {
		return jsonError(c, 403, '管理员已关闭注册')
	}

	const existing = await store.findUserByUsername(c.env.DB, username)
	if (existing) {
		return jsonError(c, 409, '这个用户名已经被占了')
	}

	const user: store.UserRow = {
		id: crypto.randomUUID(),
		username,
		display_name: displayName,
		password_hash: await hashPassword(password, readPbkdf2Iterations(c.env.PBKDF2_ITERATIONS)),
		is_admin: 0,
		created_at: now,
	}
	try {
		await store.insertUser(c.env.DB, user)
	} catch (error) {
		// 并发注册撞 UNIQUE 索引。
		if (String(error).toLowerCase().includes('unique')) {
			return jsonError(c, 409, '这个用户名已经被占了')
		}
		throw error
	}

	// 第一个账号自动成为管理员，之后才能进「设置」关注册。
	// 首个管理员建好的同时就把公开注册关掉：默认只开一次口子，避免部署完
	// 忘了关、被陌生人抢注。管理员之后可以在「设置」里重新打开。
	const promoted = await store.promoteFirstAdmin(c.env.DB, user.id)
	if (promoted) {
		await store.setSetting(c.env.DB, store.SETTING_ALLOW_REGISTRATION, 'N', now)
	}
	const stored = await store.findUserById(c.env.DB, user.id) ?? user

	const token = await startSession(c, stored, now)
	return c.json({ user: store.toUserDto(stored) }, 201, {
		'Set-Cookie': sessionCookie(token, Math.floor(SESSION_TTL_MS / 1000)),
	})
})

api.post('/auth/login', async (c) => {
	const body = await readJsonObject(c)
	if (!body) {
		return jsonError(c, 400, '请求体不是合法 JSON')
	}

	const username = normalizeUsername(typeof body.username === 'string' ? body.username : '')
	const password = typeof body.password === 'string' ? body.password : ''
	if (!username || !password) {
		return jsonError(c, 400, '用户名和密码都要填')
	}

	const now = Date.now()
	if (!consumeAttempt(`login:${clientIp(c)}:${username}`, now)) {
		return jsonError(c, 429, '尝试太频繁，请 10 分钟后再试')
	}

	const user = await store.findUserByUsername(c.env.DB, username)
	// 用户不存在时也跑一次校验，避免通过响应时间枚举用户名。
	const ok = user
		? await verifyPassword(password, user.password_hash)
		: await verifyPassword(password, DUMMY_PASSWORD_HASH)
	if (!user || !ok) {
		return jsonError(c, 401, '用户名或密码不对')
	}

	await store.deleteExpiredSessions(c.env.DB, now)
	const token = await startSession(c, user, now)
	return c.json({ user: store.toUserDto(user) }, 200, {
		'Set-Cookie': sessionCookie(token, Math.floor(SESSION_TTL_MS / 1000)),
	})
})

api.post('/auth/logout', async (c) => {
	const token = readSessionToken(c.req.raw)
	if (token) {
		await store.deleteSession(c.env.DB, await hashSessionToken(token))
	}
	return c.json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie() })
})

api.get('/auth/me', requireUser, (c) => {
	return c.json({ user: store.toUserDto(c.get('user')) })
})

// 仅本人可读的连接参数。不要返回 CRED_KEY、RELAY_KEY 原文或签名私钥。
api.get('/account/connection', requireUser, async (c) => {
	c.header('Cache-Control', 'no-store')
	const url = new URL(c.req.url)
	const isolated = c.env.ACCOUNT_ISOLATION === '1'
	const publicKey = isolated
		? await ensureAccountKey(c.env, c.get('user').id)
		// 兼容模式只能给验签公钥；拿不到就留空，绝不把 RELAY_KEY 原文当 Key 下发。
		: (await getServerSigner(c.env, c.env.HBBS_SIGN_SK))?.publicKeyBase64 ?? ''
	return c.json({
		idServer: url.host,
		relayServer: resolveRelayHost(c.env.RELAY_SERVER_HOST, c.env.HBBS_RELAY_URL, url.origin),
		apiServer: url.origin,
		publicKey,
		websocket: true,
		accountIsolation: isolated,
		bindingRequired: isolated,
		clientOptions: { 'allow-websocket': 'Y', 'enable-webrtc': 'Y' },
	})
})

// 设置 ----------------------------------------------------------------------

/**
 * 公开接口：登录页要先知道还能不能注册，才能决定是否显示「注册」页签。
 * 只暴露这一个开关，不泄露账号数量之类的信息。
 */
api.get('/settings', async (c) => {
	return c.json({ allowRegistration: await store.isRegistrationAllowed(c.env.DB) })
})

api.get('/admin/settings', requireUser, requireAdmin, async (c) => {
	const [allowRegistration, userCount] = await Promise.all([
		store.isRegistrationAllowed(c.env.DB),
		store.countUsers(c.env.DB),
	])
	return c.json({ allowRegistration, userCount })
})

api.patch('/admin/settings', requireUser, requireAdmin, async (c) => {
	const body = await readJsonObject(c)
	if (!body) {
		return jsonError(c, 400, '请求体不是合法 JSON')
	}
	if (typeof body.allowRegistration !== 'boolean') {
		return jsonError(c, 400, 'allowRegistration 必须是布尔值')
	}
	await store.setSetting(
		c.env.DB,
		store.SETTING_ALLOW_REGISTRATION,
		body.allowRegistration ? 'Y' : 'N',
		Date.now(),
	)
	return c.json({ allowRegistration: body.allowRegistration })
})

async function startSession(c: Context<ApiEnv>, user: store.UserRow, now: number): Promise<string> {
	const token = newSessionToken()
	await store.insertSession(c.env.DB, {
		token_hash: await hashSessionToken(token),
		user_id: user.id,
		created_at: now,
		expires_at: now + SESSION_TTL_MS,
		user_agent: (c.req.header('User-Agent') ?? '').slice(0, 200),
	})
	return token
}

// 服务器配置 ----------------------------------------------------------------

interface ServerInput {
	name: string
	host: string
	relayHost: string
	apiHost: string
	publicKey: string
	note: string
	favorite: boolean
}

function parseServerInput(
	body: Record<string, unknown>,
	fallback: { favorite: boolean },
): ServerInput | string {
	const name = requiredString(body.name, MAX_NAME_LENGTH)
	if (!name) {
		return `服务器名称必填，最多 ${MAX_NAME_LENGTH} 字`
	}
	const host = normalizeHost(body.host, { allowEmpty: false })
	if (!host) {
		return 'ID 服务器地址不合法，只要主机名（可带端口），不要带 https:// 或路径'
	}
	const relayHost = normalizeHost(body.relayHost, { allowEmpty: true })
	if (relayHost === null) {
		return '中继服务器地址不合法'
	}
	const apiHost = normalizeApiHost(body.apiHost)
	if (apiHost === null) {
		return 'API 服务器必须是 http(s) 源地址，不能带路径'
	}
	const publicKey = normalizePublicKey(body.publicKey)
	if (publicKey === null) {
		return 'Key 只能包含 base64 字符'
	}
	const note = optionalString(body.note, MAX_NOTE_LENGTH)
	if (note === null) {
		return `备注最多 ${MAX_NOTE_LENGTH} 字`
	}
	const favorite = parseBooleanFlag(body.favorite, fallback.favorite)
	if (favorite === null) {
		return 'favorite 必须是布尔值'
	}
	return { name, host, relayHost, apiHost, publicKey, note, favorite }
}

api.get('/servers', requireUser, async (c) => {
	const rows = await store.listServers(c.env.DB, c.get('user').id)
	return c.json({ servers: rows.map(store.toServerDto) })
})

api.post('/servers', requireUser, async (c) => {
	const body = await readJsonObject(c)
	if (!body) {
		return jsonError(c, 400, '请求体不是合法 JSON')
	}
	const parsed = parseServerInput(body, { favorite: false })
	if (typeof parsed === 'string') {
		return jsonError(c, 400, parsed)
	}

	const userId = c.get('user').id
	const existing = await store.listServers(c.env.DB, userId)
	if (existing.length >= MAX_SERVERS_PER_USER) {
		return jsonError(c, 400, `最多保存 ${MAX_SERVERS_PER_USER} 个服务器`)
	}

	const now = Date.now()
	const row: store.ServerRow = {
		id: crypto.randomUUID(),
		user_id: userId,
		name: parsed.name,
		host: parsed.host,
		relay_host: parsed.relayHost,
		api_host: parsed.apiHost,
		public_key: parsed.publicKey,
		note: parsed.note,
		favorite: parsed.favorite ? 1 : 0,
		created_at: now,
		updated_at: now,
	}
	await store.insertServer(c.env.DB, row)
	return c.json({ server: store.toServerDto(row) }, 201)
})

api.patch('/servers/:id', requireUser, async (c) => {
	const userId = c.get('user').id
	const id = c.req.param('id')
	const current = await store.findServer(c.env.DB, userId, id)
	if (!current) {
		return jsonError(c, 404, '服务器不存在')
	}
	const body = await readJsonObject(c)
	if (!body) {
		return jsonError(c, 400, '请求体不是合法 JSON')
	}
	const parsed = parseServerInput(body, { favorite: current.favorite !== 0 })
	if (typeof parsed === 'string') {
		return jsonError(c, 400, parsed)
	}

	const updatedAt = Date.now()
	await store.updateServer(c.env.DB, userId, id, {
		name: parsed.name,
		host: parsed.host,
		relay_host: parsed.relayHost,
		api_host: parsed.apiHost,
		public_key: parsed.publicKey,
		note: parsed.note,
		favorite: parsed.favorite ? 1 : 0,
		updated_at: updatedAt,
	})
	const row = await store.findServer(c.env.DB, userId, id)
	return c.json({ server: row ? store.toServerDto(row) : null })
})

api.delete('/servers/:id', requireUser, async (c) => {
	const userId = c.get('user').id
	const id = c.req.param('id')
	const current = await store.findServer(c.env.DB, userId, id)
	if (!current) {
		return jsonError(c, 404, '服务器不存在')
	}
	await store.deleteServer(c.env.DB, userId, id)
	return c.json({ ok: true })
})

// 地址簿 --------------------------------------------------------------------

api.get('/peers', requireUser, async (c) => {
	// RustDesk 客户端的「设备组」页签会用 `GET /api/peers?current=1&pageSize=100&status=1`
	// 分页拉全站设备——和控制台的地址簿撞了同一个路径。靠 query 区分：
	// 带分页参数的是客户端，回空页；否则按控制台格式回地址簿。
	if (c.req.query('pageSize') !== undefined || c.req.query('accessible') !== undefined) {
		return c.json({ total: 0, data: [] })
	}

	const userId = c.get('user').id
	const rows = await store.listPeers(c.env.DB, userId)
	const online = await fetchOnlinePeers(c.env, c.get('user').id)
	const now = Date.now()

	const stale = rows
		.filter((row) => online.has(row.peer_id) && now - row.last_seen_at > SEEN_REFRESH_MS)
		.map((row) => row.peer_id)
	if (stale.length > 0) {
		await store.touchPeersSeen(c.env.DB, userId, stale, now, now - SEEN_REFRESH_MS)
	}

	return c.json({
		now,
		peers: rows.map((row) => {
			const isOnline = online.has(row.peer_id)
			return {
				...store.toPeerDto(row),
				online: isOnline,
				lastSeenAt: isOnline ? now : row.last_seen_at,
			}
		}),
	})
})

api.post('/peers', requireUser, async (c) => {
	const body = await readJsonObject(c)
	if (!body) {
		return jsonError(c, 400, '请求体不是合法 JSON')
	}

	const peerId = requiredString(body.peerId, 64)
	if (!peerId || !isValidPeerId(peerId)) {
		return jsonError(c, 400, '设备 ID 不合法（2–64 位字母、数字、下划线或短横线）')
	}
	const alias = optionalString(body.alias, MAX_NAME_LENGTH)
	if (alias === null) {
		return jsonError(c, 400, `别名最多 ${MAX_NAME_LENGTH} 字`)
	}
	const groupName = optionalString(body.groupName, MAX_GROUP_LENGTH)
	if (groupName === null) {
		return jsonError(c, 400, `分组最多 ${MAX_GROUP_LENGTH} 字`)
	}
	const tags = normalizeTags(body.tags)
	if (tags === null) {
		return jsonError(c, 400, `标签最多 ${MAX_TAGS} 个，每个 ${MAX_TAG_LENGTH} 字以内，逗号分隔`)
	}
	const note = optionalString(body.note, MAX_NOTE_LENGTH)
	if (note === null) {
		return jsonError(c, 400, `备注最多 ${MAX_NOTE_LENGTH} 字`)
	}
	const favorite = parseBooleanFlag(body.favorite, false)
	if (favorite === null) {
		return jsonError(c, 400, 'favorite 必须是布尔值')
	}

	const userId = c.get('user').id
	if (await store.findPeerByPeerId(c.env.DB, userId, peerId)) {
		return jsonError(c, 409, '这个设备已经在地址簿里了')
	}
	const all = await store.listPeers(c.env.DB, userId)
	if (all.length >= MAX_PEERS_PER_USER) {
		return jsonError(c, 400, `地址簿最多 ${MAX_PEERS_PER_USER} 条`)
	}

	const now = Date.now()
	const row: store.PeerRow = {
		id: crypto.randomUUID(),
		user_id: userId,
		peer_id: peerId,
		alias,
		group_name: groupName,
		tags,
		note,
		favorite: favorite ? 1 : 0,
		last_seen_at: 0,
		// 密码走单独的 PUT /peers/:id/credential，新建时一定是空的。
		password_enc: '',
		created_at: now,
		updated_at: now,
	}
	await store.insertPeer(c.env.DB, row)
	return c.json({ peer: store.toPeerDto(row) }, 201)
})

api.patch('/peers/:id', requireUser, async (c) => {
	const userId = c.get('user').id
	const id = c.req.param('id')
	const current = await store.findPeer(c.env.DB, userId, id)
	if (!current) {
		return jsonError(c, 404, '设备不存在')
	}
	const body = await readJsonObject(c)
	if (!body) {
		return jsonError(c, 400, '请求体不是合法 JSON')
	}

	const alias = optionalString(body.alias, MAX_NAME_LENGTH)
	if (alias === null) {
		return jsonError(c, 400, `别名最多 ${MAX_NAME_LENGTH} 字`)
	}
	const groupName = optionalString(body.groupName, MAX_GROUP_LENGTH)
	if (groupName === null) {
		return jsonError(c, 400, `分组最多 ${MAX_GROUP_LENGTH} 字`)
	}
	const tags = normalizeTags(body.tags)
	if (tags === null) {
		return jsonError(c, 400, `标签最多 ${MAX_TAGS} 个，每个 ${MAX_TAG_LENGTH} 字以内，逗号分隔`)
	}
	const note = optionalString(body.note, MAX_NOTE_LENGTH)
	if (note === null) {
		return jsonError(c, 400, `备注最多 ${MAX_NOTE_LENGTH} 字`)
	}
	const favorite = parseBooleanFlag(body.favorite, current.favorite !== 0)
	if (favorite === null) {
		return jsonError(c, 400, 'favorite 必须是布尔值')
	}

	await store.updatePeer(c.env.DB, userId, id, {
		alias,
		group_name: groupName,
		tags,
		note,
		favorite: favorite ? 1 : 0,
		updated_at: Date.now(),
	})
	const row = await store.findPeer(c.env.DB, userId, id)
	return c.json({ peer: row ? store.toPeerDto(row) : null })
})

api.delete('/peers/:id', requireUser, async (c) => {
	const userId = c.get('user').id
	const id = c.req.param('id')
	const current = await store.findPeer(c.env.DB, userId, id)
	if (!current) {
		return jsonError(c, 404, '设备不存在')
	}
	await store.deletePeer(c.env.DB, userId, id)
	return c.json({ ok: true })
})

// 设备密码（网页客户端「一键连」） --------------------------------------------
//
// 密码必须能还原成原文才能去跟设备握手，所以是可逆加密存的（见
// `src/credential.ts`）。三个端点都只操作自己的行：`:id` 是 peers 表的
// **行主键**，先 `findPeer(db, userId, id)` 查一遍，别人的行一律 404，
// 连「存在与否」都不泄露。
//
// 注意 `guardMutation`：PUT/DELETE 都是写操作，必须带
// `Content-Type: application/json`，DELETE 没有 body 也一样——这是调用方
// （控制台 / 网页客户端）的责任，缺头会直接吃 415。

const MAX_CREDENTIAL_LENGTH = 200

/** 校验并返回要存的原文；不合法返回错误文案。**不 trim**，首尾空格是密码的一部分。 */
function parseCredentialPassword(value: unknown): { password: string } | string {
	if (typeof value !== 'string') {
		return '设备密码长度要在 1–200 之间'
	}
	// 只用 trim 判空，存的是原始值。
	const trimmed = value.trim()
	if (trimmed.length === 0 || trimmed.length > MAX_CREDENTIAL_LENGTH) {
		return '设备密码长度要在 1–200 之间'
	}
	return { password: value }
}

api.put('/peers/:id/credential', requireUser, async (c) => {
	const userId = c.get('user').id
	const id = c.req.param('id')
	const current = await store.findPeer(c.env.DB, userId, id)
	if (!current) {
		return jsonError(c, 404, '设备不存在')
	}
	const body = await readJsonObject(c)
	if (!body) {
		return jsonError(c, 400, '请求体不是合法 JSON')
	}
	const parsed = parseCredentialPassword(body.password)
	if (typeof parsed === 'string') {
		return jsonError(c, 400, parsed)
	}

	// AAD 绑用户 + 行主键：换用户或换设备都解不开。
	const sealed = await sealPassword(
		credentialSecret(c.env),
		peerCredentialAad(userId, current.id),
		parsed.password,
	)
	await store.setPeerCredential(c.env.DB, userId, current.id, sealed)
	return c.json({ hasPassword: true }, 200)
})

api.delete('/peers/:id/credential', requireUser, async (c) => {
	const userId = c.get('user').id
	const id = c.req.param('id')
	const current = await store.findPeer(c.env.DB, userId, id)
	if (!current) {
		return jsonError(c, 404, '设备不存在')
	}
	await store.clearPeerCredential(c.env.DB, userId, current.id)
	return c.json({ hasPassword: false }, 200)
})

api.get('/peers/:id/credential', requireUser, async (c) => {
	const userId = c.get('user').id
	const id = c.req.param('id')
	const current = await store.findPeer(c.env.DB, userId, id)
	if (!current) {
		return jsonError(c, 404, '设备不存在')
	}
	// 空串 = 没存过。typeof 兜一层：0005 迁移没跑时这列不存在。
	const sealed = typeof current.password_enc === 'string' ? current.password_enc : ''
	if (sealed.length === 0) {
		return jsonError(c, 404, '这台设备还没存密码')
	}

	const password = await openPassword(
		credentialSecret(c.env),
		peerCredentialAad(userId, current.id),
		sealed,
	)
	if (password === null) {
		// 密文被搬过、secret 换过、或者行被改坏了。别回 404 让调用方以为
		// 「没存过」，明确说解不开，让用户重存一次。
		return jsonError(c, 500, '已保存的密码解不开了，请重新保存一次')
	}
	return c.json({ password }, 200, { 'Cache-Control': 'no-store' })
})

// 在线设备 ------------------------------------------------------------------

/**
 * 「已发现」和「可访问的设备」都从这一份数据派生：
 * 在线列表减去地址簿里的 peerId 就是「已发现」，交集就是「可访问」。
 * 一次请求拿全，省一次往返。
 */
api.get('/online', requireUser, async (c) => {
	const userId = c.get('user').id
	const [online, rows] = await Promise.all([
		fetchOnlinePeers(c.env, c.get('user').id),
		store.listPeers(c.env.DB, userId),
	])
	const known = new Set(rows.map((row) => row.peer_id))
	return c.json({
		now: Date.now(),
		known: [...known],
		peers: [...online.values()].sort((left, right) => left.id.localeCompare(right.id)),
	})
})
