import { describe, expect, it } from 'vitest'
import { NO_SERVER_KEY, resolveServerKey } from '../src/webclient/server-key'

describe('网页客户端服务器 Key 解析', () => {
	it('隔离模式优先用账号 Key，缺失时才用页面 meta', () => {
		const fromAccount = resolveServerKey({
			accountIsolation: true,
			metaKey: 'meta-key',
			accountKey: 'account-key',
			preset: 'url-key',
			savedKey: 'saved-key',
			cachedKey: 'cached-key',
		})
		expect(fromAccount.key).toBe('account-key')
		expect(fromAccount.cache).toBe(false)
		expect(fromAccount.notice).toBeNull()

		const fromMeta = resolveServerKey({ accountIsolation: true, metaKey: ' meta-key ' })
		expect(fromMeta.key).toBe('meta-key')
		expect(fromMeta.notice).toBeNull()
	})

	it('隔离模式下拿到账号 Key 时不得误报缺少 Key', () => {
		const resolved = resolveServerKey({
			accountIsolation: true,
			metaKey: '',
			accountKey: 'fresh-account-key',
		})
		expect(resolved.key).toBe('fresh-account-key')
		expect(resolved.cache).toBe(false)
		expect(resolved.notice).toBeNull()
	})

	it('隔离模式下没有任何来源才提示', () => {
		const resolved = resolveServerKey({
			accountIsolation: true,
			metaKey: '  ',
			accountKey: '',
			preset: 'url-key',
			savedKey: 'saved-key',
			cachedKey: 'cached-key',
		})
		expect(resolved.key).toBe('')
		expect(resolved.cache).toBe(false)
		expect(resolved.notice).toBe(NO_SERVER_KEY)
	})

	it('兼容模式按 ?key= → 地址簿配置 → meta → 缓存的顺序取并允许缓存', () => {
		const sources = {
			accountIsolation: false,
			preset: ' url-key ',
			savedKey: 'saved-key',
			metaKey: 'meta-key',
			cachedKey: 'cached-key',
		}
		expect(resolveServerKey(sources)).toEqual({ key: 'url-key', cache: true, notice: null })
		expect(resolveServerKey({ ...sources, preset: '' }).key).toBe('saved-key')
		expect(resolveServerKey({ ...sources, preset: '', savedKey: '' }).key).toBe('meta-key')
		expect(resolveServerKey({ ...sources, preset: '', savedKey: '', metaKey: '' }).key).toBe('cached-key')
	})

	it('兼容模式没有任何来源时提示且不缓存', () => {
		const resolved = resolveServerKey({ accountIsolation: false })
		expect(resolved.key).toBe('')
		expect(resolved.cache).toBe(false)
		expect(resolved.notice).toBe(NO_SERVER_KEY)
	})
})
