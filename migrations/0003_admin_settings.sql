-- 后台开关 + 管理员标记。
--
-- 第一个注册的账号自动成为管理员（见 src/api.ts 的 register），
-- 之后可以在控制台的「设置」页里关掉注册。

ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);

-- 默认允许注册；关掉之后 /api/auth/register 返回 403。
INSERT OR IGNORE INTO settings (key, value, updated_at)
VALUES ('allow_registration', 'Y', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
