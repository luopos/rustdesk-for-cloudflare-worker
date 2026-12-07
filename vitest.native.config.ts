/**
 * 原生端口的测试必须跑在 Node 里：`node:net` / `node:dgram` 在 workerd 里只有
 * "not implemented" 的桩。其余测试仍走默认的 workerd 配置，两边互不影响。
 */
import { defineConfig } from 'vitest/config'

export default defineConfig({
	test: {
		environment: 'node',
		include: ['test/native-wire.test.ts', 'test/native-rendezvous.test.ts', 'test/native-loopback.test.ts'],
	},
})
