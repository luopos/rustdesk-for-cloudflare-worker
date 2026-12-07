/**
 * 给 `.tmp/selftest-harness` 起一个只监听 127.0.0.1 的静态服务。
 * 仅用于在真实浏览器里跑 WebCodecs 解码自检，不参与部署。
 */
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../.tmp/selftest-harness')
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' }

createServer(async (req, res) => {
	const url = (req.url || '/').split('?')[0]
	const name = url === '/' ? 'index.html' : url.replace(/^\/+/, '')
	const file = normalize(join(root, name))
	if (!file.startsWith(root)) {
		res.writeHead(403).end()
		return
	}
	try {
		const body = await readFile(file)
		res.writeHead(200, {
			'content-type': types[extname(file)] || 'application/octet-stream',
			'cache-control': 'no-store',
		})
		res.end(body)
	} catch {
		res.writeHead(404).end('not found')
	}
}).listen(8802, '127.0.0.1', () => console.log('selftest harness on http://127.0.0.1:8802'))
