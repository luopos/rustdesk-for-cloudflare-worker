/**
 * 起原生撮合实验入口。用 esbuild 打包，避免依赖 tsx / Node 的 strip-types。
 * 默认只绑 127.0.0.1；公网原生端口必须另行评审后部署，不能靠改这个脚本放开。
 */
import { mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
mkdirSync(join(root, '.native-lab'), { recursive: true })
const outfile = join(root, '.native-lab/native-rendezvous.mjs')

const build = spawnSync(process.execPath, [
	join(root, 'node_modules/esbuild/bin/esbuild'),
	join(here, 'native-rendezvous.ts'),
	'--bundle',
	'--platform=node',
	'--format=esm',
	`--outfile=${outfile}`,
	'--log-level=warning',
], { cwd: root, stdio: 'inherit' })
if (build.status !== 0) process.exit(build.status ?? 1)

const mod = await import(pathToFileURL(outfile).href)
await mod.nativeMain()
