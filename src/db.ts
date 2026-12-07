/**
 * D1 访问层。只放 SQL 和行类型，不放业务判断。
 *
 * 列名是 snake_case（SQL 习惯），对外的 DTO 是 camelCase（JS 习惯），
 * 转换集中在 `toServerDto` / `toPeerDto` 两个函数里，避免到处漏。
 */

export interface UserRow {
	id: string
	/** 大小写不敏感：写入前统一小写。 */
	username: string
	display_name: string
	password_hash: string
	/** 1 = 管理员。第一个注册的账号自动成为管理员。 */
	is_admin: number
	created_at: number
}

export interface SessionRow {
	token_hash: string
	user_id: string
	created_at: number
	expires_at: number
	user_agent: string
}

/**
 * RustDesk 客户端登录过的设备。只做记录，不参与鉴权——
 * token 有效性只看 `sessions`。
 */
export interface ClientDeviceRow {
	user_id: string
	/** 客户端自己的设备 ID（`rustdesk --get-id` 那个），是设备的主键。 */
	peer_id: string
	uuid: string
	device_name: string
	os: string
	version: string
	first_login_at: number
	last_login_at: number
}

export interface ServerRow {
	id: string
	user_id: string
	name: string
	host: string
	relay_host: string
	api_host: string
	public_key: string
	note: string
	favorite: number
	created_at: number
	updated_at: number
}

export interface PeerRow {
	id: string
	user_id: string
	peer_id: string
	alias: string
	group_name: string
	tags: string
	note: string
	favorite: number
	last_seen_at: number
	created_at: number
	updated_at: number
	/**
	 * 设备密码的密文（AES-256-GCM，见 `src/credential.ts`）。
	 * 空串 = 没存过。**永远不要**把这个值放进任何 DTO 返回给前端。
	 */
	password_enc: string
}

export interface UserDto {
	id: string
	username: string
	displayName: string
	isAdmin: boolean
	createdAt: number
}

export interface ServerDto {
	id: string
	name: string
	host: string
	relayHost: string
	apiHost: string
	publicKey: string
	note: string
	favorite: boolean
	createdAt: number
	updatedAt: number
}

export interface PeerDto {
	id: string
	peerId: string
	alias: string
	groupName: string
	tags: string[]
	note: string
	favorite: boolean
	/** 存过设备密码就是 true。原文和密文都不出接口。 */
	hasPassword: boolean
	lastSeenAt: number
	createdAt: number
	updatedAt: number
}

export function toUserDto(row: UserRow): UserDto {
	return {
		id: row.id,
		username: row.username,
		displayName: row.display_name,
		isAdmin: row.is_admin !== 0,
		createdAt: row.created_at,
	}
}

export function toServerDto(row: ServerRow): ServerDto {
	return {
		id: row.id,
		name: row.name,
		host: row.host,
		relayHost: row.relay_host,
		apiHost: row.api_host,
		publicKey: row.public_key,
		note: row.note,
		favorite: row.favorite !== 0,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

export function toPeerDto(row: PeerRow): PeerDto {
	return {
		id: row.id,
		peerId: row.peer_id,
		alias: row.alias,
		groupName: row.group_name,
		tags: row.tags ? row.tags.split(',') : [],
		note: row.note,
		favorite: row.favorite !== 0,
		// 只暴露「有没有」，密文和原文都不出接口。
		// 用 typeof 兜一层：代码先上线、0005 迁移还没跑时，`SELECT *` 里没有
		// 这一列，不能因为读一个 undefined 就把整个列表打成 500。
		hasPassword: typeof row.password_enc === 'string' && row.password_enc.length > 0,
		lastSeenAt: row.last_seen_at,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

// --- users -----------------------------------------------------------------

export function findUserByUsername(db: D1Database, username: string): Promise<UserRow | null> {
	return db.prepare('SELECT * FROM users WHERE username = ?').bind(username).first<UserRow>()
}

export function findUserById(db: D1Database, id: string): Promise<UserRow | null> {
	return db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<UserRow>()
}

export function countUsers(db: D1Database): Promise<number> {
	return db.prepare('SELECT COUNT(*) AS total FROM users')
		.first<{ total: number }>()
		.then((row) => row?.total ?? 0)
}

export async function insertUser(
	db: D1Database,
	user: Pick<UserRow, 'id' | 'username' | 'display_name' | 'password_hash' | 'is_admin' | 'created_at'>,
): Promise<void> {
	await db.prepare(
		`INSERT INTO users (id, username, display_name, password_hash, is_admin, created_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	).bind(
		user.id,
		user.username,
		user.display_name,
		user.password_hash,
		user.is_admin,
		user.created_at,
	).run()
}

// --- sessions --------------------------------------------------------------

export async function insertSession(
	db: D1Database,
	session: Pick<SessionRow, 'token_hash' | 'user_id' | 'created_at' | 'expires_at' | 'user_agent'>,
): Promise<void> {
	await db.prepare(
		`INSERT INTO sessions (token_hash, user_id, created_at, expires_at, user_agent)
		 VALUES (?, ?, ?, ?, ?)`,
	).bind(
		session.token_hash,
		session.user_id,
		session.created_at,
		session.expires_at,
		session.user_agent,
	).run()
}

export async function findSessionUser(
	db: D1Database,
	tokenHash: string,
	now: number,
): Promise<UserRow | null> {
	return db.prepare(
		`SELECT users.* FROM sessions
		 JOIN users ON users.id = sessions.user_id
		 WHERE sessions.token_hash = ? AND sessions.expires_at > ?`,
	).bind(tokenHash, now).first<UserRow>()
}

export async function deleteSession(db: D1Database, tokenHash: string): Promise<void> {
	await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run()
}

export async function deleteExpiredSessions(db: D1Database, now: number): Promise<void> {
	await db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run()
}

// --- client devices --------------------------------------------------------

/**
 * 客户端每次登录/刷新都上报一次设备信息。同一台机器重复登录只更新
 * `last_login_at` 和设备名，`first_login_at` 保持第一次的值。
 */
export async function upsertClientDevice(db: D1Database, row: ClientDeviceRow): Promise<void> {
	await db.prepare(
		`INSERT INTO client_devices
		   (user_id, peer_id, uuid, device_name, os, version, first_login_at, last_login_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(user_id, peer_id) DO UPDATE SET
		   uuid = excluded.uuid,
		   device_name = excluded.device_name,
		   os = excluded.os,
		   version = excluded.version,
		   last_login_at = excluded.last_login_at`,
	).bind(
		row.user_id,
		row.peer_id,
		row.uuid,
		row.device_name,
		row.os,
		row.version,
		row.first_login_at,
		row.last_login_at,
	).run()
}

export function listClientDevices(db: D1Database, userId: string): Promise<ClientDeviceRow[]> {
	return db.prepare(
		`SELECT * FROM client_devices WHERE user_id = ?
		 ORDER BY last_login_at DESC`,
	).bind(userId).all<ClientDeviceRow>().then((result) => result.results)
}

// --- servers ---------------------------------------------------------------

export function listServers(db: D1Database, userId: string): Promise<ServerRow[]> {
	return db.prepare(
		`SELECT * FROM servers WHERE user_id = ?
		 ORDER BY favorite DESC, created_at DESC`,
	).bind(userId).all<ServerRow>().then((result) => result.results)
}

export function findServer(
	db: D1Database,
	userId: string,
	id: string,
): Promise<ServerRow | null> {
	return db.prepare('SELECT * FROM servers WHERE user_id = ? AND id = ?')
		.bind(userId, id)
		.first<ServerRow>()
}

export async function insertServer(
	db: D1Database,
	row: Omit<ServerRow, 'user_id'> & { user_id: string },
): Promise<void> {
	await db.prepare(
		`INSERT INTO servers
		 (id, user_id, name, host, relay_host, api_host, public_key, note, favorite, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).bind(
		row.id,
		row.user_id,
		row.name,
		row.host,
		row.relay_host,
		row.api_host,
		row.public_key,
		row.note,
		row.favorite,
		row.created_at,
		row.updated_at,
	).run()
}

export async function updateServer(
	db: D1Database,
	userId: string,
	id: string,
	fields: {
		name: string
		host: string
		relay_host: string
		api_host: string
		public_key: string
		note: string
		favorite: number
		updated_at: number
	},
): Promise<void> {
	await db.prepare(
		`UPDATE servers SET
		 name = ?, host = ?, relay_host = ?, api_host = ?, public_key = ?, note = ?,
		 favorite = ?, updated_at = ?
		 WHERE user_id = ? AND id = ?`,
	).bind(
		fields.name,
		fields.host,
		fields.relay_host,
		fields.api_host,
		fields.public_key,
		fields.note,
		fields.favorite,
		fields.updated_at,
		userId,
		id,
	).run()
}

export async function deleteServer(db: D1Database, userId: string, id: string): Promise<void> {
	await db.prepare('DELETE FROM servers WHERE user_id = ? AND id = ?').bind(userId, id).run()
}

// --- peers (address book) --------------------------------------------------

export function listPeers(db: D1Database, userId: string): Promise<PeerRow[]> {
	return db.prepare(
		`SELECT * FROM peers WHERE user_id = ?
		 ORDER BY favorite DESC, COALESCE(NULLIF(alias, ''), peer_id) COLLATE NOCASE ASC`,
	).bind(userId).all<PeerRow>().then((result) => result.results)
}

export function findPeer(db: D1Database, userId: string, id: string): Promise<PeerRow | null> {
	return db.prepare('SELECT * FROM peers WHERE user_id = ? AND id = ?')
		.bind(userId, id)
		.first<PeerRow>()
}

export function findPeerByPeerId(
	db: D1Database,
	userId: string,
	peerId: string,
): Promise<PeerRow | null> {
	return db.prepare('SELECT * FROM peers WHERE user_id = ? AND peer_id = ?')
		.bind(userId, peerId)
		.first<PeerRow>()
}

/**
 * 新增地址簿条目。
 *
 * **不写 `password_enc`**：新建的设备一定没有密码，让列默认值 `''` 生效即可。
 * 密码只由 `setPeerCredential` 写入，这样「谁能改密码」只有一个入口，
 * 也顺手让这段 INSERT 不依赖 0005 迁移是否已经应用。
 */
export async function insertPeer(
	db: D1Database,
	row: PeerRow,
): Promise<void> {
	await db.prepare(
		`INSERT INTO peers
		 (id, user_id, peer_id, alias, group_name, tags, note, favorite, last_seen_at, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).bind(
		row.id,
		row.user_id,
		row.peer_id,
		row.alias,
		row.group_name,
		row.tags,
		row.note,
		row.favorite,
		row.last_seen_at,
		row.created_at,
		row.updated_at,
	).run()
}

/**
 * 改地址簿条目的元数据。
 *
 * **故意不碰 `password_enc`**：编辑别名/分组/标签不该把已存设备密码清掉。
 * 密码只有 `setPeerCredential` / `clearPeerCredential` 两个入口能改。
 */
export async function updatePeer(
	db: D1Database,
	userId: string,
	id: string,
	fields: {
		alias: string
		group_name: string
		tags: string
		note: string
		favorite: number
		updated_at: number
	},
): Promise<void> {
	await db.prepare(
		`UPDATE peers SET alias = ?, group_name = ?, tags = ?, note = ?, favorite = ?, updated_at = ?
		 WHERE user_id = ? AND id = ?`,
	).bind(
		fields.alias,
		fields.group_name,
		fields.tags,
		fields.note,
		fields.favorite,
		fields.updated_at,
		userId,
		id,
	).run()
}

export async function deletePeer(db: D1Database, userId: string, id: string): Promise<void> {
	await db.prepare('DELETE FROM peers WHERE user_id = ? AND id = ?').bind(userId, id).run()
}

/**
 * 写入设备密码密文。
 *
 * `peerId` 这里是 peers 表的**行主键 id**，不是设备号 `peer_id`——
 * 密文的 AAD 绑的就是行主键，写错了整条密文就废了。
 */
export async function setPeerCredential(
	db: D1Database,
	userId: string,
	peerId: string,
	sealed: string,
): Promise<void> {
	await db.prepare(
		`UPDATE peers SET password_enc = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
	).bind(sealed, Date.now(), peerId, userId).run()
}

/** 清掉设备密码：写空串而不是 NULL，`hasPassword` 的判定只有一种形态。 */
export async function clearPeerCredential(
	db: D1Database,
	userId: string,
	peerId: string,
): Promise<void> {
	await db.prepare(
		`UPDATE peers SET password_enc = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
	).bind('', Date.now(), peerId, userId).run()
}

/**
 * Record "seen online" for the user's address-book peers.
 *
 * Guarded by `last_seen_at < since`, so a console that is left open polling the
 * peer list does not write the same row on every refresh.
 */
export async function touchPeersSeen(
	db: D1Database,
	userId: string,
	peerIds: readonly string[],
	now: number,
	since: number,
): Promise<void> {
	if (peerIds.length === 0) {
		return
	}
	const placeholders = peerIds.map(() => '?').join(', ')
	await db.prepare(
		`UPDATE peers SET last_seen_at = ?
		 WHERE user_id = ? AND last_seen_at < ? AND peer_id IN (${placeholders})`,
	).bind(now, userId, since, ...peerIds).run()
}

// --- settings（后台开关） ----------------------------------------------------

export const SETTING_ALLOW_REGISTRATION = 'allow_registration'

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
	const row = await db.prepare('SELECT value FROM settings WHERE key = ?')
		.bind(key)
		.first<{ value: string }>()
	return row?.value ?? null
}

export async function setSetting(
	db: D1Database,
	key: string,
	value: string,
	now: number,
): Promise<void> {
	await db.prepare(
		`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
	).bind(key, value, now).run()
}

/**
 * 注册开关。默认允许——settings 表还没写过的新库不该把第一个管理员挡在门外。
 * 注意：关掉注册后如果没人记得管理员密码，就只能直接改 D1（DEPLOY.md 里有 SQL）。
 */
export async function isRegistrationAllowed(db: D1Database): Promise<boolean> {
	const value = await getSetting(db, SETTING_ALLOW_REGISTRATION)
	return value === null ? true : value === 'Y'
}

/**
 * 第一个注册的账号成为管理员。
 *
 * 用一条 UPDATE 的 `NOT EXISTS` 子句判定，而不是先 COUNT 再写：
 * 两个人同时注册时只有先提交的那条能命中，不会出现双管理员。
 *
 * 返回是否真的把这个人提成了管理员 —— 调用方据此决定要不要顺手关掉注册
 * （首个管理员建好之后，公开注册默认就该关）。
 */
export async function promoteFirstAdmin(db: D1Database, userId: string): Promise<boolean> {
	const result = await db.prepare(
		`UPDATE users SET is_admin = 1
		 WHERE id = ? AND NOT EXISTS (SELECT 1 FROM users WHERE is_admin = 1)`,
	).bind(userId).run()
	return (result.meta?.changes ?? 0) > 0
}
