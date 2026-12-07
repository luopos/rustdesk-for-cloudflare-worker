/**
 * 把浏览器侧代码打成单文件 bundle，再生成一个导出字符串的 TS 模块，
 * 让 Worker 能直接把它当文本吐出去。
 *
 * 为什么不放 `public/` 走静态资源：这个部署没有配 assets binding，多一个
 * 绑定就多一处部署配置。塞进 Worker 的字符串里，`wrangler deploy` 一步到位，
 * 代价是脚本体积大一点（gzip 后约 100 KB）。
 *
 * 两个入口：
 *   main.ts     → /client/app.js      网页客户端本体
 *   selftest.ts → /client/selftest.js 解码渲染自检页
 *
 * 用法：npm run webclient
 */
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outFile = resolve(root, 'src/webclient-bundle.ts')

async function bundle(entry) {
	const result = await build({
		entryPoints: [resolve(root, 'src/webclient', entry)],
		bundle: true,
		format: 'esm',
		target: ['chrome111'],
		minify: true,
		write: false,
		legalComments: 'none',
		alias: {
			// libsodium-wrappers 的 ESM 产物 import 的是 `./libsodium.mjs`，
			// 但那个文件在另一个包（libsodium）里，esbuild 解析不到。
			// 直接指到 CJS 版本，打包器能正常处理。
			'libsodium-wrappers': resolve(root, 'node_modules/libsodium-wrappers/dist/modules/libsodium-wrappers.js'),
		},
		define: {
			'process.env.NODE_ENV': '"production"',
		},
	})

	const output = result.outputFiles[0]
	if (!output) {
		throw new Error(`esbuild 没有产出文件：${entry}`)
	}
	const code = output.text
	// 内容指纹当版本号，塞进 `<script src="...?v=...">`。
	// 没有它，浏览器会一直用缓存里的旧 bundle —— 改了代码看不到效果，
	// 排查起来能浪费半小时。
	const version = createHash('sha256').update(code).digest('hex').slice(0, 12)
	return { code, version }
}

const main = await bundle('main.ts')
const selftest = await bundle('selftest.ts')

const banner = `/**
 * 由 \`npm run webclient\` 从 src/webclient/* 生成，别手改。
 * 源文件：src/webclient/main.ts、src/webclient/selftest.ts
 */
`

await writeFile(
	outFile,
	`${banner}export const WEBCLIENT_BUNDLE_VERSION = '${main.version}'\n`
	+ `export const WEBCLIENT_BUNDLE = ${JSON.stringify(main.code)}\n`
	+ `export const WEBCLIENT_SELFTEST_VERSION = '${selftest.version}'\n`
	+ `export const WEBCLIENT_SELFTEST = ${JSON.stringify(selftest.code)}\n`,
	'utf8',
)

const kb = (text) => (text.length / 1024).toFixed(1)
console.log(
	`webclient bundle: ${kb(main.code)} KiB (${main.version}), `
	+ `selftest: ${kb(selftest.code)} KiB (${selftest.version}) -> src/webclient-bundle.ts`,
)
