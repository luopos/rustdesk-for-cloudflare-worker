/**
 * RustDesk **客户端**（不是网页控制台）的账号接口。
 *
 * 客户端设置里填了 `api-server` 之后，主界面会出现「登录」入口。这条链路
 * 走的是 RustDesk **Pro** 的账号协议，1.5.3 用到的端点很少：
 *
 * | 方法 | 路径 | 用途 |
 * |---|---|---|
 * | POST | `/api/login` | `{username,password,id,uuid,autoLogin,type,deviceInfo}` → `{type:"access_token",access_token,user}` |
 * | GET  | `/api/login-options` | 第三方登录选项，返回 `[]` 即可 |
 * | POST | `/api/currentUser` | 带 Bearer 校验 token，返回**扁平的** user 对象 |
 * | POST | `/api/logout` | 删掉当前 token |
 * | GET  | `/api/ab` | 全量地址簿（legacy 模式）；空地址簿回**字面量** `null` |
 * | POST | `/api/ab` | 客户端推上来的全量地址簿，整体替换 |
 * | GET  | `/api/peers` | 「可访问的设备」分页（只有带 `pageSize`/`accessible` 的请求才归这里） |
 * | GET  | `/api/device-group/accessible` | 设备组名分页 |
 * | GET  | `/api/users` | 用户列表（本部署只有自己一个账号） |
 *
 * 登录成功后客户端还会去拉地址簿和设备组。`/api/ab/personal` 故意回 404 ——
 * 客户端把 404 当作「老服务器」，自动退回 legacy 地址簿模式，之后只用
 * `GET/POST /api/ab`。这条降级路径是客户端自己写好的，不会弹错误提示，
 * 而且比 Pro 那套 `/api/ab/personal` + 增量同步简单得多。
 *
 * 地址簿和网页控制台共用同一张 `peers` 表：客户端推上来的数据落在控制台
 * 也能看到，控制台改的别名/分组/备注下次客户端拉取时也会带回去。
 *
 * 账号密码和网页控制台是同一张 `users` 表：注册过的账号两边都能登。
 */
import { Hono, type Context } from 'hono'
import type { WorkerEnv } from './env'
import * as store from './db'
import {
	hashSessionToken,
	newSessionToken,
	normalizeUsername,
	readSessionToken,
	verifyPassword,
} from './auth'
import { clientIp, consumeAttempt } from './rate-limit'
import { AccountDeviceConflictError, AccountDeviceValidationError, bindAccountDevice } from './account-key'

type ClientEnv = { Bindings: WorkerEnv }

/**
 * 客户端 token 有效期。客户端把 token 明文存在本地配置里，每次启动靠
 * `/api/currentUser` 续命；90 天足够长到不用天天重登，又不至于永久有效。
 */
export const CLIENT_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000

/**
 * 用户不存在时也跑一次 PBKDF2，避免用响应时间枚举用户名。
 * 和 `api.ts` 里那个是同一个值（格式合法的假 hash，永远算不匹配）。
 */
const DUMMY_PASSWORD_HASH =
	'pbkdf2-sha256$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='

const MAX_PEER_ID_LENGTH = 64
const MAX_UUID_LENGTH = 128
const PEER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

function logEvent(message: string, fields: Record<string, string | number | boolean> = {}): void {
	console.log(JSON.stringify({ message, ...fields }))
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? value as Record<string, unknown>
		: null
}

async function readJsonObject(c: Context<ClientEnv>): Promise<Record<string, unknown> | null> {
	try {
		return asRecord(await c.req.json())
	} catch {
		return null
	}
}

function text(value: unknown, maxLength: number): string {
	return typeof value === 'string' ? value.trim().slice(0, maxLength) : ''
}

/**
 * 客户端上报的 `deviceInfo` 字段名在不同版本里不完全一致，所以按候选键
 * 依次取第一个非空字符串。取不到就留空，反正它只用于展示。
 */
function readDeviceInfo(value: unknown): { deviceName: string; os: string; version: string } {
	const info = asRecord(value) ?? {}
	const pick = (...keys: string[]): string => {
		for (const key of keys) {
			const candidate = info[key]
			if (typeof candidate === 'string' && candidate.trim().length > 0) {
				return candidate.trim().slice(0, 120)
			}
		}
		return ''
	}
	return {
		deviceName: pick('device_name', 'deviceName', 'hostname', 'name'),
		os: pick('os', 'platform', 'type'),
		version: pick('version', 'appVersion', 'app_version'),
	}
}

/**
 * 客户端 `UserPayload.fromJson` 读的就是这几个字段，且要求是**扁平**对象
 * （`/api/currentUser` 直接丢给它，没有外层包装）。
 */
function userPayload(row: store.UserRow) {
	return {
		name: row.username,
		display_name: row.display_name,
		avatar: '',
		email: '',
		note: '',
		status: 1,
		is_admin: row.is_admin !== 0,
	}
}

/** `null` 表示没带 token 或已失效，客户端收到 401 会清本地登录态。 */
async function authenticate(c: Context<ClientEnv>): Promise<store.UserRow | null> {
	const token = readSessionToken(c.req.raw)
	if (!token) {
		return null
	}
	return store.findSessionUser(c.env.DB, await hashSessionToken(token), Date.now())
}

async function recordDevice(
	c: Context<ClientEnv>,
	userId: string,
	body: Record<string, unknown> | null,
	now: number,
): Promise<void> {
	const isolation = c.env.ACCOUNT_ISOLATION === '1'
	const rawPeerId = typeof body?.id === 'string' ? body.id.trim() : ''
	const rawUuid = typeof body?.uuid === 'string' ? body.uuid.trim() : ''
	const peerId = isolation ? rawPeerId : text(body?.id, MAX_PEER_ID_LENGTH)
	const uuid = isolation ? rawUuid : text(body?.uuid, MAX_UUID_LENGTH)
	// 没有设备 ID 就没法记录；缺 UUID 可正常登录为 controller，绝不创建空 UUID 归属。
	if (isolation) {
		if (!peerId || !uuid) return
		// 只在密码/token 校验成功后声明归属；严格校验不截断标识，不从展示记录推断。
		// 冲突/校验错误会在创建登录会话之前返回403/400。兼容模式完全不执行绑定。
		await bindAccountDevice(c.env, userId, peerId, uuid)
	} else if (!peerId || !PEER_ID_PATTERN.test(peerId)) {
		return
	}
	const info = readDeviceInfo(body?.deviceInfo)
	await store.upsertClientDevice(c.env.DB, {
		user_id: userId,
		peer_id: peerId,
		uuid,
		device_name: info.deviceName,
		os: info.os,
		version: info.version,
		first_login_at: now,
		last_login_at: now,
	})
}

export const clientApi = new Hono<ClientEnv>()

// 第三方登录选项：本部署没有 OIDC，返回空数组客户端就只显示账号密码表单。
clientApi.get('/login-options', (c) => c.json([]))

clientApi.post('/login', async (c) => {
	const body = await readJsonObject(c)
	if (!body) {
		return c.json({ error: '请求体不是合法 JSON' }, 400)
	}

	// 客户端会带 `type: "account"`。短信/邮箱验证码/TFA 本部署都没做，
	// 与其静默失败，不如把原因说清楚。
	const authType = text(body.type, 32)
	if (authType.length > 0 && authType !== 'account') {
		return c.json({ error: `本部署只支持账号密码登录（收到 type=${authType}）` }, 400)
	}

	const username = normalizeUsername(text(body.username, 200))
	const password = typeof body.password === 'string' ? body.password : ''
	if (!username || !password) {
		return c.json({ error: '用户名和密码都要填' }, 400)
	}

	const now = Date.now()
	if (!consumeAttempt(`login:${clientIp(c)}:${username}`, now)) {
		return c.json({ error: '尝试太频繁，请 10 分钟后再试' }, 429)
	}

	const user = await store.findUserByUsername(c.env.DB, username)
	const ok = user
		? await verifyPassword(password, user.password_hash)
		: await verifyPassword(password, DUMMY_PASSWORD_HASH)
	if (!user || !ok) {
		logEvent('client login rejected', { username })
		return c.json({ error: '用户名或密码不对' }, 401)
	}

	try {
		await recordDevice(c, user.id, body, now)
	} catch (error) {
		if (error instanceof AccountDeviceConflictError) {
			return c.json({ error: error.message }, 403)
		}
		if (error instanceof AccountDeviceValidationError) {
			return c.json({ error: error.message }, 400)
		}
		throw error
	}
	await store.deleteExpiredSessions(c.env.DB, now)

	const token = newSessionToken()
	await store.insertSession(c.env.DB, {
		token_hash: await hashSessionToken(token),
		user_id: user.id,
		created_at: now,
		expires_at: now + CLIENT_TOKEN_TTL_MS,
		user_agent: `rustdesk-client/${text(body.id, MAX_PEER_ID_LENGTH) || '-'}`.slice(0, 200),
	})
	logEvent('client login ok', { username, peerId: text(body.id, MAX_PEER_ID_LENGTH) })

	return c.json({
		type: 'access_token',
		access_token: token,
		user: userPayload(user),
	})
})

/**
 * 客户端启动时如果本地有 token 就调这个续命。401 会让它清掉本地登录态，
 * 所以 token 失效只在这里返回 401，别的地方不要乱用这个状态码。
 */
clientApi.post('/currentUser', async (c) => {
	const user = await authenticate(c)
	if (!user) {
		return c.json({ error: '登录已失效，请重新登录' }, 401)
	}
	const body = await readJsonObject(c)
	try {
		await recordDevice(c, user.id, body, Date.now())
	} catch (error) {
		if (error instanceof AccountDeviceConflictError) {
			return c.json({ error: error.message }, 403)
		}
		if (error instanceof AccountDeviceValidationError) {
			return c.json({ error: error.message }, 400)
		}
		throw error
	}
	return c.json(userPayload(user))
})

clientApi.post('/logout', async (c) => {
	const token = readSessionToken(c.req.raw)
	if (token) {
		await store.deleteSession(c.env.DB, await hashSessionToken(token))
	}
	return c.json({ msg: 'success' })
})

// --- 地址簿 / 设备组 / 用户列表 ----------------------------------------------
//
// `/api/ab/personal` 回 404 是**故意的**：客户端把它当「老服务器」，退回
// legacy 地址簿模式，之后只请求 `GET/POST /api/ab`。这条路径没有「按条增删」
// 的语义 —— 客户端每次推的都是**全量**地址簿，所以 POST 就是一次整体替换。
//
// 收藏（`favourite`）在客户端协议里只是 tags 里的一个普通标签，本部署的表里
// 是独立的 `favorite` 列。两边映射只在这一层做，别的地方不要重复实现：
//   GET：favorite=1 → tags 里补一个 `favourite`
//   POST：tags 里有 `favourite` → favorite=1，并从落库的 tags 里摘掉
// 这样控制台的标签列表里不会多出一个魔法值，来回推送也不会漂移。

/** 和 `api.ts` 的 `MAX_PEERS_PER_USER` 对齐：两边写的是同一张表。 */
const MAX_AB_PEERS = 500
const MAX_ALIAS_LENGTH = 60
const MAX_GROUP_LENGTH = 40
const MAX_NOTE_LENGTH = 500
const MAX_TAGS = 8
const MAX_TAG_LENGTH = 24
/** RustDesk 的收藏约定：地址簿里带这个标签就是收藏。 */
const FAVOURITE_TAG = 'favourite'
/** D1 单条语句的绑定参数上限是 100，upsert 用 batch 分批发。 */
const AB_UPSERT_BATCH = 50

/**
 * 客户端只认这四个平台名（它拿去做图标映射），别的值会显示成默认图标。
 * 原始字符串来自 `client_devices.os`，是客户端自己报的，格式很随意
 * （`Windows 10`、`Mac OS X`、`Linux`…），所以按子串归类。
 */
const PLATFORM_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/windows/i, 'Windows'],
	[/android/i, 'Android'],
	[/mac|darwin|os ?x/i, 'MacOS'],
	[/linux/i, 'Linux'],
]

function rustdeskPlatform(os: string): string {
	for (const [pattern, name] of PLATFORM_PATTERNS) {
		if (pattern.test(os)) {
			return name
		}
	}
	return ''
}

/**
 * 客户端传上来的单个地址簿条目。`groupName` / `note` 为 `null` 表示
 * **这个字段没出现在推送里**——那就不该覆盖库里的值（控制台写的备注和分组
 * 不能被一次客户端推送清空），和「显式传空串」区分开。
 */
interface AbPeerInput {
	peerId: string
	alias: string
	tags: string[]
	favorite: boolean
	groupName: string | null
	note: string | null
}

/**
 * 标签归一化：trim、小写、去重、丢掉 `favourite`（它走 favorite 列）。
 * 超长或超量的标签直接丢，不为了客户端推的一个脏标签把整次同步打成 400。
 */
function normalizeAbTags(value: unknown): { tags: string[]; favorite: boolean } {
	const tags: string[] = []
	const seen = new Set<string>()
	let favorite = false
	for (const entry of Array.isArray(value) ? value : []) {
		if (typeof entry !== 'string') {
			continue
		}
		const tag = entry.trim().toLowerCase()
		if (tag.length === 0) {
			continue
		}
		if (tag === FAVOURITE_TAG) {
			favorite = true
			continue
		}
		if (tag.length > MAX_TAG_LENGTH || seen.has(tag) || tags.length >= MAX_TAGS) {
			continue
		}
		seen.add(tag)
		tags.push(tag)
	}
	return { tags, favorite }
}

/** 取第一个存在且是字符串的键；一个都没有就返回 `null`（= 保留原值）。 */
function optionalField(
	record: Record<string, unknown>,
	keys: readonly string[],
	maxLength: number,
): string | null {
	for (const key of keys) {
		const value = record[key]
		if (typeof value === 'string') {
			return value.trim().slice(0, maxLength)
		}
	}
	return null
}

/**
 * 解析 `{data: "<JSON 字符串>"}` 里的地址簿。
 *
 * 返回字符串就是错误文案（→ 400）。单个 peer 不合法只跳过那一条，
 * 但「peers 非空却一条都没解析出来」当输入错误处理——否则一次脏推送
 * 会把整个地址簿清空。
 */
function parseAddressBookPayload(raw: unknown): AbPeerInput[] | string {
	let parsed: unknown
	if (typeof raw === 'string') {
		try {
			parsed = JSON.parse(raw)
		} catch {
			return 'data 不是合法 JSON'
		}
	} else if (asRecord(raw)) {
		// 个别版本直接把对象塞进来，不包字符串，一起认。
		parsed = raw
	} else {
		return '请求体缺少 data（地址簿 JSON 字符串）'
	}

	const record = asRecord(parsed)
	if (!record) {
		return '地址簿不是 JSON 对象'
	}
	if (!Array.isArray(record.peers)) {
		return '地址簿缺少 peers 数组'
	}

	// 同一个 peer_id 出现多次时后一条覆盖前一条，落库只会有一行。
	const peers = new Map<string, AbPeerInput>()
	for (const entry of record.peers) {
		const peer = asRecord(entry)
		if (!peer) {
			continue
		}
		const rawId = typeof peer.id === 'number' ? String(peer.id) : peer.id
		const peerId = text(rawId, MAX_PEER_ID_LENGTH)
		if (!peerId || !PEER_ID_PATTERN.test(peerId)) {
			continue
		}
		const { tags, favorite } = normalizeAbTags(peer.tags)
		peers.set(peerId, {
			peerId,
			alias: text(peer.alias, MAX_ALIAS_LENGTH),
			tags,
			favorite,
			groupName: optionalField(peer, ['group_name', 'groupName'], MAX_GROUP_LENGTH),
			note: optionalField(peer, ['note'], MAX_NOTE_LENGTH),
		})
	}

	if (record.peers.length > 0 && peers.size === 0) {
		return '地址簿里的设备 ID 都不合法'
	}
	if (peers.size > MAX_AB_PEERS) {
		return `地址簿最多 ${MAX_AB_PEERS} 条`
	}
	return [...peers.values()]
}

/**
 * 地址簿行（带设备 OS，用于给客户端算平台图标）。
 *
 * **故意不选 `password_enc`**：密文永远不出接口，这里的查询结果会直接
 * 映射成响应，漏一列就等于漏一次密码。
 */
const PEER_ROWS_SQL = `
	SELECT p.peer_id, p.alias, p.group_name, p.tags, p.note, p.favorite,
	       COALESCE(d.os, '') AS device_os
	  FROM peers p
	  LEFT JOIN client_devices d ON d.user_id = p.user_id AND d.peer_id = p.peer_id
	 WHERE p.user_id = ?
	 ORDER BY p.favorite DESC,
	          COALESCE(NULLIF(p.alias, ''), p.peer_id) COLLATE NOCASE ASC,
	          p.peer_id ASC`

const PEER_PAGE_SQL = `${PEER_ROWS_SQL} LIMIT ? OFFSET ?`

interface AbPeerRow {
	peer_id: string
	alias: string
	group_name: string
	tags: string
	note: string
	favorite: number
	device_os: string
}

/**
 * 推送上来的条目写库。`COALESCE(?, peers.note)` 就是「没传就保留原值」：
 * 参数是 `null` 时取旧行，是字符串（含空串）时用新值。
 *
 * 不写 `password_enc` / `last_seen_at` / `created_at`：
 * - `password_enc` 不在列清单里，新行吃 DEFAULT ''，旧行保持不动；
 * - `last_seen_at` 用字面量 0，只在新建时生效；
 * - `created_at` 只在 VALUES 里出现，冲突分支不会更新它。
 */
const AB_UPSERT_SQL = `
	INSERT INTO peers
	  (id, user_id, peer_id, alias, group_name, tags, note, favorite, last_seen_at, created_at, updated_at)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
	ON CONFLICT(user_id, peer_id) DO UPDATE SET
	  alias = excluded.alias,
	  tags = excluded.tags,
	  favorite = excluded.favorite,
	  note = COALESCE(?, peers.note),
	  group_name = COALESCE(?, peers.group_name),
	  updated_at = excluded.updated_at`

/**
 * 「删掉这次推送里没出现的设备」。
 *
 * 用一条语句完成，不在 JS 里先查再逐条删：并发推两次时，先查后删会把
 * 另一次刚写进去的行误删。`json_each(?)` 把 id 列表当**一个**参数传进去，
 * 绕开 D1「单语句最多 100 个绑定参数」的限制（地址簿上限 500 条，
 * 拼 500 个占位符会被拒）。空数组时 `NOT IN (空集)` 恒真 → 清空整本，
 * 正好是「推送空地址簿」的语义。
 */
const AB_PRUNE_SQL = `
	DELETE FROM peers
	 WHERE user_id = ?
	   AND peer_id NOT IN (SELECT value FROM json_each(?))`

/** `current`/`pageSize` 解析。`pageSize` 上限 100，和客户端自己的请求一致。 */
function readPage(c: Context<ClientEnv>): { current: number; limit: number; offset: number } {
	const current = Math.max(1, Math.floor(Number(c.req.query('current'))) || 1)
	const requested = Math.floor(Number(c.req.query('pageSize'))) || 100
	const limit = Math.min(Math.max(requested, 1), 100)
	return { current, limit, offset: (current - 1) * limit }
}

function splitIntoBatches<T>(items: readonly T[], size: number): T[][] {
	const batches: T[][] = []
	for (let index = 0; index < items.length; index += size) {
		batches.push(items.slice(index, index + size))
	}
	return batches
}

clientApi.post('/ab/personal', (c) => c.json({ error: '本部署的地址簿在网页控制台' }, 404))

/**
 * 拉全量地址簿。
 *
 * 空地址簿必须回**字面量** `null`：客户端 `resp.body.toLowerCase() == "null"`
 * 就拿它当「服务端说没有地址簿」并清空本地。用 `c.body('null', ...)` 而不是
 * `c.json(null)`，就是为了让这个字面量在代码里一眼可见。
 */
clientApi.get('/ab', async (c) => {
	const user = await authenticate(c)
	if (!user) {
		return c.json({ error: '登录已失效，请重新登录' }, 401)
	}

	const rows = await c.env.DB.prepare(PEER_ROWS_SQL)
		.bind(user.id)
		.all<AbPeerRow>()
		.then((result) => result.results)

	if (rows.length === 0) {
		return c.body('null', 200, {
			'Content-Type': 'application/json',
			'Cache-Control': 'no-store',
		})
	}

	// 全局标签集合：peers[].tags 只能是它的子集，客户端靠它渲染筛选器。
	const tags: string[] = []
	const known = new Set<string>()
	const addTag = (tag: string): void => {
		if (!known.has(tag)) {
			known.add(tag)
			tags.push(tag)
		}
	}

	const peers = rows.map((row) => {
		const peerTags = row.tags
			.split(',')
			.map((tag) => tag.trim())
			.filter((tag) => tag.length > 0 && tag !== FAVOURITE_TAG)
		if (row.favorite !== 0) {
			peerTags.push(FAVOURITE_TAG)
		}
		for (const tag of peerTags) {
			addTag(tag)
		}
		return {
			id: row.peer_id,
			// 这几个字段本部署没有数据源（客户端拿来展示/校验），给空串最安全。
			username: '',
			hostname: '',
			platform: rustdeskPlatform(row.device_os),
			alias: row.alias,
			tags: peerTags,
			hash: '',
		}
	})

	const data = JSON.stringify({ tags, peers, tag_colors: '{}' })
	return c.json({ data, licensed_devices: 0 }, 200, { 'Cache-Control': 'no-store' })
})

/**
 * 客户端推上来的全量地址簿 → 整体替换。
 *
 * 顺序是「先 upsert 出现的，再删没出现的」：中途失败最多多留几行，
 * 不会出现「删完了还没写进去」的空窗。成功回 200 + 字面量 `null`。
 */
clientApi.post('/ab', async (c) => {
	const user = await authenticate(c)
	if (!user) {
		return c.json({ error: '登录已失效，请重新登录' }, 401)
	}
	const body = await readJsonObject(c)
	if (!body) {
		return c.json({ error: '请求体不是合法 JSON' }, 400)
	}

	const parsed = parseAddressBookPayload(body.data)
	if (typeof parsed === 'string') {
		return c.json({ error: parsed }, 400)
	}

	const now = Date.now()
	const statements = parsed.map((peer) => c.env.DB.prepare(AB_UPSERT_SQL).bind(
		crypto.randomUUID(),
		user.id,
		peer.peerId,
		peer.alias,
		// 新建行用推送里的值（没传就是空串）；已存在的行走 COALESCE 保留原值。
		peer.groupName ?? '',
		peer.tags.join(','),
		peer.note ?? '',
		peer.favorite ? 1 : 0,
		now,
		now,
		peer.note,
		peer.groupName,
	))
	for (const batch of splitIntoBatches(statements, AB_UPSERT_BATCH)) {
		await c.env.DB.batch(batch)
	}

	await c.env.DB.prepare(AB_PRUNE_SQL)
		.bind(user.id, JSON.stringify(parsed.map((peer) => peer.peerId)))
		.run()

	logEvent('client address book replaced', { userId: user.id, peers: parsed.length })
	return c.body('null', 200, { 'Content-Type': 'application/json' })
})

/**
 * 「可访问的设备」分页。
 *
 * 和网页控制台的地址簿**撞了同一个路径**：控制台/网页客户端请求 `/api/peers`
 * 时不带 `pageSize`/`accessible`，这里直接 `next()` 让给 `src/api.ts` 的
 * 处理函数（`clientApi` 在 `index.ts` 里挂在 `api` 之前，路由先命中这里）。
 * 分流条件和 `api.ts` 里那个 `pageSize !== undefined || accessible !== undefined`
 * 严格互补，两边不会同时认领同一个请求。
 */
clientApi.get('/peers', async (c, next) => {
	if (c.req.query('pageSize') === undefined && c.req.query('accessible') === undefined) {
		return next()
	}
	const user = await authenticate(c)
	if (!user) {
		return c.json({ error: '登录已失效，请重新登录' }, 401)
	}

	const { limit, offset } = readPage(c)
	const [total, rows] = await Promise.all([
		c.env.DB.prepare('SELECT COUNT(*) AS total FROM peers WHERE user_id = ?')
			.bind(user.id)
			.first<{ total: number }>()
			.then((row) => row?.total ?? 0),
		c.env.DB.prepare(PEER_PAGE_SQL)
			.bind(user.id, limit, offset)
			.all<AbPeerRow>()
			.then((result) => result.results),
	])

	return c.json({
		total,
		data: rows.map((row) => ({
			id: row.peer_id,
			info: {
				username: '',
				// 没有单独的设备名列，别名就是用户在两端看到的那个名字。
				device_name: row.alias,
				os: rustdeskPlatform(row.device_os),
			},
			// 本部署不跟踪「设备在线」以外的状态，能列出来就是正常。
			status: 1,
			user: '',
			user_name: '',
			device_group_name: row.group_name,
			note: row.note,
		})),
	})
})

/** 「设备组」页签：从地址簿的 group_name 去重生成，空分组不算一组。 */
clientApi.get('/device-group/accessible', async (c) => {
	const user = await authenticate(c)
	if (!user) {
		return c.json({ error: '登录已失效，请重新登录' }, 401)
	}

	const { limit, offset } = readPage(c)
	const [total, rows] = await Promise.all([
		c.env.DB.prepare(
			`SELECT COUNT(DISTINCT group_name) AS total FROM peers
			  WHERE user_id = ? AND group_name <> ''`,
		).bind(user.id).first<{ total: number }>().then((row) => row?.total ?? 0),
		c.env.DB.prepare(
			`SELECT DISTINCT group_name AS name FROM peers
			  WHERE user_id = ? AND group_name <> ''
			  ORDER BY group_name COLLATE NOCASE ASC
			  LIMIT ? OFFSET ?`,
		).bind(user.id, limit, offset).all<{ name: string }>().then((result) => result.results),
	])

	return c.json({ total, data: rows })
})

/** 用户列表。本部署只有一个账号，客户端拿它填「共享给谁」的下拉框。 */
clientApi.get('/users', async (c) => {
	const user = await authenticate(c)
	if (!user) {
		return c.json({ error: '登录已失效，请重新登录' }, 401)
	}

	const { current, limit } = readPage(c)
	const entry = {
		name: user.username,
		display_name: user.display_name,
		email: '',
		note: '',
		status: 1,
		is_admin: user.is_admin !== 0,
	}
	// 只有一页数据，翻到第二页就是空列表——但 total 仍然是真实的 1。
	return c.json({ total: 1, data: (current - 1) * limit === 0 ? [entry] : [] })
})
