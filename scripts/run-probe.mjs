/**
 * 把探针（scripts/webclient-probe.ts）用 esbuild 打成一个 Node 能跑的
 * ESM 文件，然后执行。Node 直接跑不了 TS，esbuild 顺手把 libsodium 的
 * CJS 产物也处理掉。
 *
 * 用法：node scripts/run-probe.mjs <设备ID> [密码] [服务器Key]
 */
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = resolve(root, '.wrangler/probe')
await mkdir(outDir, { recursive: true })
const outFile = resolve(outDir, 'probe.cjs')

await build({
	entryPoints: [resolve(root, 'scripts/webclient-probe.ts')],
	outfile: outFile,
	bundle: true,
	format: 'cjs',
	platform: 'node',
	target: ['node22'],
	packages: 'bundle',
	logLevel: 'warning',
	alias: {
		'libsodium-wrappers': resolve(root, 'node_modules/libsodium-wrappers/dist/modules/libsodium-wrappers.js'),
	},
})

const child = spawn(process.execPath, [outFile, ...process.argv.slice(2)], {
	stdio: 'inherit',
	env: process.env,
})
child.on('exit', (code) => process.exit(code ?? 1))
