/**
 * 网页客户端服务器 Key 的来源选择与本地缓存策略。
 *
 * 单独抽成纯函数：隔离模式曾经把「不写 localStorage」和「没有 Key」写在同一个
 * 分支里，结果 `/api/account/connection` 已经拿到当前账号公钥、连接也能成功，
 * 页面却仍然弹出「无法确定服务器 Key」。
 */

export const NO_SERVER_KEY = '无法确定服务器 Key，请从控制台「网页连接」入口进入'

export interface ServerKeySources {
	/** 账号隔离模式：只允许使用服务端按当前登录账号下发的 Key。 */
	accountIsolation: boolean
	/** URL 的 `?key=`，控制台「网页连接」入口现拼的。 */
	preset?: string | null
	/** 账号地址簿里的第一个服务器配置公钥。 */
	savedKey?: string | null
	/** `/client` 页面 meta 注入的 Key。 */
	metaKey?: string | null
	/** 非隔离模式下 localStorage 里上次成功使用的 Key。 */
	cachedKey?: string | null
	/** 隔离模式下 `/api/account/connection` 返回的当前账号公钥。 */
	accountKey?: string | null
}

export interface ServerKeyResolution {
	key: string
	/** 是否应写回 localStorage 作为兜底缓存；隔离模式禁止写。 */
	cache: boolean
	/** 没有任何可用 Key 时的横幅文案；有 Key 时为 null。 */
	notice: string | null
}

function clean(value: string | null | undefined): string {
	return typeof value === 'string' ? value.trim() : ''
}

/**
 * 选择本次页面会话使用的服务器 Key。
 *
 * - 隔离模式只看当前账号 Key（`/api/account/connection`）与页面 meta，
 *   `?key=`、地址簿配置、localStorage 里的旧值都不能覆盖当前登录账号。
 * - 兼容模式按 `?key=` → 地址簿配置 → 页面 meta → localStorage 的顺序取。
 */
export function resolveServerKey(sources: ServerKeySources): ServerKeyResolution {
	const key = sources.accountIsolation
		? clean(sources.accountKey) || clean(sources.metaKey)
		: clean(sources.preset)
			|| clean(sources.savedKey)
			|| clean(sources.metaKey)
			|| clean(sources.cachedKey)
	return {
		key,
		cache: Boolean(key) && !sources.accountIsolation,
		notice: key ? null : NO_SERVER_KEY,
	}
}
