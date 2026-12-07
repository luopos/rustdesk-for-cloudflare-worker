import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
	test: {
		// 原生端口测试要真的开 socket，workerd 里只有桩实现；它们由
		// `npm run test:native`（vitest.native.config.ts, environment: node）单独跑。
		exclude: ['**/node_modules/**', 'test/native-*.test.ts'],
	},
	plugins: [
		cloudflareTest({
			wrangler: { configPath: './wrangler.json' },
			miniflare: {
				// The console's D1 database. Each test file applies
				// migrations/0001_init.sql itself, so the schema stays in one place.
				d1Databases: ['DB'],
				bindings: {
					// 旧协议回归保留兼容模式；账号隔离有独立测试显式开启。
					ACCOUNT_ISOLATION: '0',
					RELAY_KEY: 'test-relay-key',
					// 设备密码加密用的主 secret（src/credential.ts）。固定值，
					// 这样同一个测试里的 seal/open 能对上；换值等于换密钥。
					CRED_KEY: 'test-cred-key',
					// Deterministic Ed25519 keypair (seed = 0x01..0x20) so the
					// punch-hole tests can assert on the server-signed peer pk.
					HBBS_SIGN_SK: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyB5tVYuj+ZU+UB4sRLoqYunkB+FOuaVvtfg45ELrQSWZA==',
				},
			},
		}),
	],
})
