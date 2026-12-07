/**
 * 登录/注册的尽力而为限流。
 *
 * Worker 是每个 PoP 一个 isolate，跨 PoP 无法共享计数，所以这只是把
 * 单点暴力破解的成本抬高，不是硬保证。真要强限流得落到 D1 或 DO。
 *
 * 网页控制台和 RustDesk 客户端共用这一份计数——同一个 IP 打同一个用户名，
 * 不管从哪个入口进来都算同一次尝试。
 */
import type { Context } from 'hono'

const attemptLog = new Map<string, number[]>()
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000
const MAX_ATTEMPTS_PER_WINDOW = 12
const MAX_TRACKED_KEYS = 4096

export function clientIp(c: Context<any>): string {
	return c.req.header('cf-connecting-ip')
		?? c.req.header('x-real-ip')
		?? 'unknown'
}

/** Returns false when `key` has already burned its budget in the current window. */
export function consumeAttempt(key: string, now: number): boolean {
	const previous = attemptLog.get(key) ?? []
	const fresh = previous.filter((stamp) => now - stamp < ATTEMPT_WINDOW_MS)
	if (fresh.length >= MAX_ATTEMPTS_PER_WINDOW) {
		attemptLog.set(key, fresh)
		return false
	}
	fresh.push(now)
	attemptLog.set(key, fresh)

	if (attemptLog.size > MAX_TRACKED_KEYS) {
		for (const [candidate, stamps] of attemptLog) {
			if (stamps.every((stamp) => now - stamp >= ATTEMPT_WINDOW_MS)) {
				attemptLog.delete(candidate)
			}
		}
	}
	return true
}

/** 测试用：清空计数，避免用例之间互相污染。 */
export function resetAttempts(): void {
	attemptLog.clear()
}
