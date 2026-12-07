-- 每个账号独立的 Ed25519 身份根。public_key 可以发给客户端；私钥只能加密落库。
-- 不导入旧的全局 key，也不从旧 client_devices 推断所有权：旧记录可以跨账号重名。
CREATE TABLE IF NOT EXISTS account_keys (
	user_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
	public_key TEXT NOT NULL UNIQUE,
	secret_enc TEXT NOT NULL,
	created_at INTEGER NOT NULL
);

-- 设备只属于一个账号。仅在原生客户端成功认证后建立/更新，不接受地址簿认领。
CREATE TABLE IF NOT EXISTS account_devices (
	peer_id TEXT NOT NULL PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	uuid TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_account_devices_user ON account_devices(user_id);
