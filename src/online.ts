/**
 * 从 hbbs Durable Object 读「当前在线的设备」。
 *
 * 在线状态只有 DO 知道：客户端注册时 socket 就挂在那个单实例 DO 上。
 * 这里走 DO 的内部 HTTP 路由（`https://hbbs.internal/peers`），
 * 该路径只能通过 Worker 的 binding 访问，外网打不到。
 */
import type { WorkerEnv } from './env'
import {
	HBBS_INTERNAL_ORIGIN,
	readLocationHint,
	RENDEZVOUS_DO_NAME,
} from './protocol-utils'

export interface OnlinePeer {
	id: string
	ip: string
	registeredAt: number
}

/**
 * Returns an empty map on any failure: the console degrades to "在线状态未知"
 * instead of failing the whole page when the DO is being migrated.
 */
export async function fetchOnlinePeers(env: WorkerEnv, userId?: string): Promise<Map<string, OnlinePeer>> {
	// 隔离模式缺账号上下文必须返回空，不能退回全局设备列表。
	if (env.ACCOUNT_ISOLATION === '1' && !userId) return new Map()
	try {
		const stub = env.HBBS.get(env.HBBS.idFromName(RENDEZVOUS_DO_NAME), {
			locationHint: readLocationHint(env.DO_LOCATION_HINT),
		})
		const query = env.ACCOUNT_ISOLATION === '1' ? `?userId=${encodeURIComponent(userId!)}` : ''
		const response = await stub.fetch(`${HBBS_INTERNAL_ORIGIN}/peers${query}`)
		if (!response.ok) {
			return new Map()
		}
		const body = await response.json() as { peers?: OnlinePeer[] }
		const peers = new Map<string, OnlinePeer>()
		for (const peer of body.peers ?? []) {
			if (typeof peer?.id === 'string' && peer.id.length > 0) {
				peers.set(peer.id, peer)
			}
		}
		return peers
	} catch {
		return new Map()
	}
}
