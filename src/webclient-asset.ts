/**
 * 内联的浏览器 bundle：gzip + base64 存在 Worker 里，首次用到时解压一次。
 *
 * 为什么不直接内联明文：`/client/app.js` 有 1 MiB 出头，明文塞进 Worker 会让
 * 每次 `wrangler deploy` 都多传近 1 MiB。上行慢的时候部署直接超时（真的踩过）。
 * gzip 后是 292 KiB，base64 后 389 KiB，部署体积砍掉 70%。
 *
 * 代价是首次请求多一次解压（毫秒级），之后走 isolate 内的缓存。
 * 解压用标准 `DecompressionStream`，不引第三方库。
 */

/** 同一个 isolate 里只解一次；key 是 base64 串本身（就是内容指纹）。 */
const cache = new Map<string, Promise<string>>()

function decodeBase64(encoded: string): Uint8Array {
	const binary = atob(encoded)
	const bytes = new Uint8Array(binary.length)
	for (let index = 0; index < binary.length; index += 1) {
		bytes[index] = binary.charCodeAt(index)
	}
	return bytes
}

async function gunzip(bytes: Uint8Array): Promise<string> {
	const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
	return new Response(stream).text()
}

/**
 * 把 `WEBCLIENT_*_GZIP` 还原成可以直接吐给浏览器的 JS 文本。
 *
 * 解压失败不缓存失败结果：下次请求会重试，而不是把这个 isolate 永久弄坏。
 */
export function inflateBundle(encoded: string): Promise<string> {
	const cached = cache.get(encoded)
	if (cached) {
		return cached
	}
	const pending = gunzip(decodeBase64(encoded)).catch((error: unknown) => {
		cache.delete(encoded)
		throw error
	})
	cache.set(encoded, pending)
	return pending
}
