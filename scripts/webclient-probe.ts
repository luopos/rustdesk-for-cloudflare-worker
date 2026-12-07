/**
 * 网页客户端协议层的命令行探针。
 *
 * 和浏览器里跑的是**同一份** `src/webclient/session.ts`，只是把 UI 换成
 * 控制台输出。用它验证「申请中继 → 密钥交换 → 登录」整条链路，
 * 比在浏览器里猜快得多。
 *
 * 用法：
 *   npm run webclient:probe -- <设备ID> [密码] [服务器Key]
 *
 * 服务器 Key 不给就从 RustDesk2.toml 里读本机的 `key`。
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { WebSession } from '../src/webclient/session'
import type { SessionStatus } from '../src/webclient/session'

const ORIGIN = (process.env.RD_ORIGIN ?? 'https://rust.example.com').replace(/\/+$/, '')

function log(...parts: unknown[]): void {
	const stamp = new Date().toISOString().slice(11, 23)
	console.log(`[${stamp}]`, ...parts)
}

async function localServerKey(): Promise<string> {
	const path = join(homedir(), 'AppData', 'Roaming', 'RustDesk', 'config', 'RustDesk2.toml')
	try {
		const text = await readFile(path, 'utf8')
		const match = /^key\s*=\s*'([^']+)'/m.exec(text)
		return match ? match[1] : ''
	} catch {
		return ''
	}
}

async function main(): Promise<void> {
	const [id, passwordArg = '', keyArg] = process.argv.slice(2)
	// 密码里有不可见字符时没法走命令行，用  从 RD_PASSWORD 读。
	const password = passwordArg === '-' ? (process.env.RD_PASSWORD ?? '') : passwordArg
	if (!id) {
		console.error('用法：npm run webclient:probe -- <设备ID> [密码] [服务器Key]')
		process.exit(2)
	}
	const serverKey = keyArg || (await localServerKey())
	if (!serverKey) {
		console.error('没有服务器 Key，第三个参数传进来')
		process.exit(2)
	}

	log('target', id, 'key', `${serverKey.slice(0, 8)}…`)

	const session = new WebSession({ id, password, serverKey, origin: ORIGIN }, {
		onStatus: (status: SessionStatus, detail: string) => log('status', status, detail),
		onPeerInfo: (info) => {
			const display = info.displays[info.currentDisplay] ?? info.displays[0]
			log('peer_info', {
				hostname: info.hostname,
				platform: info.platform,
				version: info.version,
				display: display ? `${display.width}x${display.height}` : '?',
				displays: info.displays.length,
			})
		},
		onVideoFrame: (frame) => {
			videoFrames += 1
			if (videoFrames <= 3 || videoFrames % 100 === 0) {
				const kind = frame.union?.oneofKind ?? '?'
				const batch = frame.union && 'vp8S' in frame.union ? frame.union.vp8S
					: frame.union && 'vp9S' in frame.union ? frame.union.vp9S
						: frame.union && 'h264S' in frame.union ? frame.union.h264S
							: frame.union && 'av1S' in frame.union ? frame.union.av1S
								: undefined
				log('video', kind, {
					frames: batch?.frames.length ?? 0,
					key: batch?.frames[0]?.key ?? false,
					bytes: batch?.frames[0]?.data.length ?? 0,
					total: videoFrames,
				})
			}
		},
		onCursor: () => {
			cursorUpdates += 1
		},
		onClipboard: (text) => log('clipboard', text.slice(0, 40)),
		onClosed: (reason) => {
			log('closed', reason)
			finish(0)
		},
	})

	let videoFrames = 0
	let cursorUpdates = 0
	let done = false
	function finish(code: number): void {
		if (done) return
		done = true
		log('summary', { videoFrames, cursorUpdates })
		session.close()
		setTimeout(() => process.exit(code), 100)
	}

	try {
		await session.connect()
		log('connected, 收 5 秒画面')
		setTimeout(() => {
			// 连上之后发一次鼠标移动，验证上行也通。
			session.mouse(0, 10, 10)
			log('sent mouse move')
		}, 500)
		setTimeout(() => finish(0), 5000)
	} catch (error) {
		log('FAILED', error instanceof Error ? error.message : String(error))
		finish(1)
	}
}

void main()
