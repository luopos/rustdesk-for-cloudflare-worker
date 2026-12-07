/**
 * 用真实的设备凭据验证「挑战响应」这条链路。
 *
 * 用的是浏览器里跑的那份 `src/webclient/session.ts`，区别只是把 UI 换成日志。
 * 密码从控制台的加密存储里解出来，**不打印**，用完就丢。
 *
 * 用法：
 *   RD_UID=<user id> RD_PEER_ROW=<peers.id> RD_SEALED=<password_enc> \
 *   RD_CRED_KEY=<CRED_KEY> node verify-login.cjs <设备ID> [服务器Key]
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { openPassword, peerCredentialAad } from '../src/credential.ts'
import { WebSession } from '../src/webclient/session.ts'

const ORIGIN = (process.env.RD_ORIGIN ?? 'https://rust.example.com').replace(/\/+$/, '')

function log(...parts) {
	console.log(`[${new Date().toISOString().slice(11, 23)}]`, ...parts)
}

async function localServerKey() {
	const path = join(homedir(), 'AppData', 'Roaming', 'RustDesk', 'config', 'RustDesk2.toml')
	const text = await readFile(path, 'utf8')
	const match = /^key\s*=\s*'([^']+)'/m.exec(text)
	return match ? match[1] : ''
}

async function main() {
	const [id, keyArg] = process.argv.slice(2)
	const uid = process.env.RD_UID
	const row = process.env.RD_PEER_ROW
	const sealed = process.env.RD_SEALED
	const credKey = process.env.RD_CRED_KEY

	if (!id || !uid || !row || !sealed || !credKey) {
		console.error('缺少参数')
		process.exit(2)
	}

	const password = await openPassword(credKey, peerCredentialAad(uid, row), sealed)
	if (password === null) {
		console.error('解密失败：CRED_KEY 或 AAD 不匹配')
		process.exit(3)
	}
	log('凭据已解密，长度', password.length)

	const serverKey = keyArg || (await localServerKey())
	const session = new WebSession({ id, password, serverKey, origin: ORIGIN }, {
		onStatus: (status, detail) => log('status', status, detail),
		onPeerInfo: (info) => log('peer_info', info.hostname, info.platform, info.version),
		onVideoFrame: () => {},
		onCursor: () => {},
		onClipboard: () => {},
		onClosed: (reason) => log('closed', reason),
	})

	const timer = setTimeout(() => {
		log('超时，主动断开')
		session.close()
	}, 30_000)

	try {
		await session.connect()
		log('RESULT 登录成功（挑战响应被设备接受）')
	} catch (error) {
		log('RESULT', error instanceof Error ? error.message : String(error))
		process.exitCode = 1
	} finally {
		clearTimeout(timer)
		session.close()
		setTimeout(() => process.exit(), 300)
	}
}

void main()
