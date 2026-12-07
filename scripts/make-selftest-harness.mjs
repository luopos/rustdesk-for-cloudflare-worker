/**
 * 把 `src/webclient-bundle.ts` 里的 selftest bundle 摊成一个本地静态页面，
 * 好在真实 Chromium 里跑一遍 WebCodecs 解码自检。
 *
 * bundle 在 Worker 里是 gzip+base64 存的，这里先解开再落盘。
 *
 * 只在验证时用：`node scripts/make-selftest-harness.mjs`，然后起个静态服务
 * 打开 `.tmp/selftest-harness/index.html`。不参与部署。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(root, 'src/webclient-bundle.ts'), 'utf8')
const prefix = 'export const WEBCLIENT_SELFTEST_GZIP = '
const line = source.split('\n').find((row) => row.startsWith(prefix))
if (!line) {
	throw new Error('webclient-bundle.ts 里没有 selftest bundle，先跑 npm run webclient')
}
const js = gunzipSync(Buffer.from(line.slice(prefix.length).replace(/^'|'$/g, ''), 'base64')).toString('utf8')

const dir = join(root, '.tmp/selftest-harness')
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'selftest.js'), js)
writeFileSync(join(dir, 'index.html'), `<!doctype html><meta charset="utf-8">
<title>解码渲染自检</title>
<style>body{background:#111;color:#ddd;font:13px/1.5 monospace;margin:16px}canvas{border:1px solid #444}.ok{color:#6f6}.bad{color:#f66}</style>
<h3>解码渲染自检</h3>
<canvas id="screen" width="320" height="240"></canvas>
<pre id="result">running</pre>
<script type="module" src="/selftest.js"></script>`)
console.log(`harness: ${dir} (${(js.length / 1024).toFixed(1)} KiB)`)
