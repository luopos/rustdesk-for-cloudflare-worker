-- Web console schema for the RustDesk relay deployment.
--
-- The relay itself (Durable Objects) needs no database at all: this schema only
-- backs the account system — login, saved server configs, the address book and
-- the favourites list. Losing it costs the console, never a remote session.
--
-- Apply with:
--   npx wrangler d1 execute rustdesk-relay --remote --file=migrations/0001_init.sql

CREATE TABLE IF NOT EXISTS users (
	id TEXT PRIMARY KEY,
	-- Lower-cased at write time, so the UNIQUE index is effectively case-insensitive.
	email TEXT NOT NULL UNIQUE,
	display_name TEXT NOT NULL DEFAULT '',
	-- pbkdf2-sha256$<iterations>$<salt_b64>$<hash_b64>
	password_hash TEXT NOT NULL,
	created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
	-- SHA-256 of the cookie token, hex. The token itself is never stored, so a
	-- database dump cannot be replayed as a live session.
	token_hash TEXT PRIMARY KEY,
	user_id TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	user_agent TEXT NOT NULL DEFAULT '',
	FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);

-- A RustDesk server configuration: the values a client needs in
-- Settings -> Network (ID server, relay server, API server, Key).
CREATE TABLE IF NOT EXISTS servers (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL,
	name TEXT NOT NULL,
	-- Bare host[:port]. The RustDesk client compares the relay host against its
	-- own option with check_port(), so a scheme or path here never matches.
	host TEXT NOT NULL,
	relay_host TEXT NOT NULL DEFAULT '',
	api_host TEXT NOT NULL DEFAULT '',
	-- Ed25519 public key shown in the client's "Key" field.
	public_key TEXT NOT NULL DEFAULT '',
	note TEXT NOT NULL DEFAULT '',
	favorite INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_servers_user ON servers(user_id, created_at DESC);

-- Address book entry. `peer_id` is the RustDesk ID as it appears in the client.
CREATE TABLE IF NOT EXISTS peers (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL,
	peer_id TEXT NOT NULL,
	alias TEXT NOT NULL DEFAULT '',
	group_name TEXT NOT NULL DEFAULT '',
	-- Comma-separated, normalised at write time (trimmed, de-duplicated, lower-cased).
	tags TEXT NOT NULL DEFAULT '',
	note TEXT NOT NULL DEFAULT '',
	favorite INTEGER NOT NULL DEFAULT 0,
	-- Last time this peer was observed online on the rendezvous server, epoch ms.
	last_seen_at INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_peers_user_peer ON peers(user_id, peer_id);
CREATE INDEX IF NOT EXISTS idx_peers_user_created ON peers(user_id, created_at DESC);
