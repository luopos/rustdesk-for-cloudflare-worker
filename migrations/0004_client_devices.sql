-- RustDesk 客户端账号登录时上报的设备。
--
-- 一个账号可以在多台机器上登录，这里只记录「谁在哪儿登录过」，不参与鉴权：
-- token 能不能用只看 sessions 表。放在这里是为了以后能在控制台里展示
-- 「已登录的设备」，以及让管理员能一眼看出异常登录。
CREATE TABLE IF NOT EXISTS client_devices (
	user_id TEXT NOT NULL,
	peer_id TEXT NOT NULL,
	uuid TEXT NOT NULL DEFAULT '',
	device_name TEXT NOT NULL DEFAULT '',
	os TEXT NOT NULL DEFAULT '',
	version TEXT NOT NULL DEFAULT '',
	first_login_at INTEGER NOT NULL,
	last_login_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, peer_id),
	FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
