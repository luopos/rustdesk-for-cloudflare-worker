/**
 * 测试用的 D1 schema 初始化。
 *
 * D1 的 `exec()` 是逐行执行的：纯注释行和多行语句都会报错。所以把迁移文件
 * 按顺序拼起来、拆成一条条完整语句，用 batch 发过去。
 *
 * 顺带验证迁移链：0001 建表(带 email) → 0002 改名成 username →
 * 0003 加 is_admin/settings → 0004 加 client_devices → 0005 加 peers.password_enc，
 * 和线上老库升级走的是同一条路。
 */
import { env } from 'cloudflare:workers'
import initSql from '../migrations/0001_init.sql?raw'
import usernameSql from '../migrations/0002_username.sql?raw'
import adminSql from '../migrations/0003_admin_settings.sql?raw'
import clientDevicesSql from '../migrations/0004_client_devices.sql?raw'
import peerCredentialSql from '../migrations/0005_peer_credential.sql?raw'

import accountKeysSql from '../migrations/0006_account_keys.sql?raw'

const SCHEMA_STATEMENTS = [initSql, usernameSql, adminSql, clientDevicesSql, peerCredentialSql, accountKeysSql]
	.join('\n')
	.split('\n')
	.filter((line) => line.trim().length > 0 && !line.trimStart().startsWith('--'))
	.join('\n')
	.split(';')
	.map((statement) => statement.trim())
	.filter((statement) => statement.length > 0)

export async function applySchema(): Promise<void> {
	await env.DB.batch(SCHEMA_STATEMENTS.map((statement) => env.DB.prepare(statement)))
}
