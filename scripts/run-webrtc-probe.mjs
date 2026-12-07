import { createServer } from 'node:http'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
mkdirSync(join(root, '.tmp'), { recursive: true })

const build = spawnSync(
	process.execPath,
	[
		join(root, 'node_modules/esbuild/bin/esbuild'),
		join(here, 'webrtc-probe.ts'),
		'--bundle',
		'--format=iife',
		'--alias:libsodium-wrappers=./node_modules/libsodium-wrappers/dist/modules/libsodium-wrappers.js',
		'--target=es2022',
		'--outfile=.tmp/webrtc-probe.js',
		'--log-level=warning',
	],
	{ cwd: root, stdio: 'inherit' },
)
if (build.status !== 0) process.exit(build.status ?? 1)

const js = readFileSync(join(root, '.tmp/webrtc-probe.js'), 'utf8')
const html = `<!doctype html><meta charset="utf-8">
<title>WebRTC 信令探针</title>
<style>body{font:13px/1.5 monospace;background:#111;color:#ddd;margin:16px}pre{white-space:pre-wrap}</style>
<h3>信令探针</h3>
<p>输入设备 ID 与 hbbs 公钥后运行。只做 SDP/ICE，不登录。</p>
<input id="id" size="20" placeholder="设备ID"> <input id="key" size="50" placeholder="hbbs 公钥">
<button id="go">运行</button>
<pre id="out">ready</pre>
<script>${js}</script>
<script>
const out = document.getElementById('out')
const params = new URLSearchParams(location.search)
const id = params.get('id') || ''
const key = params.get('key') || ''
window.__probeHost = params.get('host') || '${process.env.RD_HOST || 'rust.example.com'}'
document.getElementById('id').value = id
document.getElementById('key').value = key
setInterval(() => {
  const s = window.__probeLog
  if (!s) return
  out.textContent = s.lines.join('\\n') + (s.done ? '\\n\\n[已结束]' : '\\n\\n[运行中]')
}, 200)
document.getElementById('go').onclick = async () => {
  window.__probeLog = { lines: [], done: false }
  try { await window.__probeRun(document.getElementById('id').value.trim(), document.getElementById('key').value.trim()) }
  catch (e) { window.__probeLog.lines.push('EXCEPTION ' + String(e)); window.__probeLog.done = true
    fetch('/log', { method: 'POST', body: JSON.stringify(window.__probeLog) }).catch(() => {}) }
}
if (id && key) document.getElementById('go').click()
</script>`

const server = createServer((req, res) => {
	if (req.method === 'POST' && req.url === '/log') {
		const chunks = []
		req.on('data', (chunk) => chunks.push(chunk))
		req.on('end', () => {
			const body = Buffer.concat(chunks).toString('utf8')
			appendFileSync(join(root, '.tmp/probe-log.json'), body + '\n')
			console.log('--- probe log saved ---')
			res.writeHead(204).end()
		})
		return
	}
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
	res.end(html)
})
server.listen(8801, '127.0.0.1', () => console.log('probe on http://127.0.0.1:8801'))
