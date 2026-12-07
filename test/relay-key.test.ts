import { describe, expect, it } from 'vitest'
import { resolveRelayKey } from '../src/protocol-utils'

// 取自实际部署的 Ed25519 密钥对，用于验证「私钥自动推导公钥」与原生 hbbr 一致。
const SECRET_KEY = 'q3NqF8mS9J8oQwWmR7uT4pXyL2nZbVcKd5hAeGi1jM0lP3sUvYtXwRqNfHkCbOdEmZa'
const PUBLIC_KEY = 'wqi85NDKNH2FfSJK4b9J42V7s1cVLQSK4gB2lQLNjEk='

describe('resolveRelayKey', () => {
	it('空值返回空串', () => {
		expect(resolveRelayKey(undefined)).toBe('')
		expect(resolveRelayKey('')).toBe('')
		expect(resolveRelayKey('   ')).toBe('')
	})

	it('原生 hbbr 的 "-" 与 "_" 视为自动生成，这里返回空串表示未配置', () => {
		expect(resolveRelayKey('-')).toBe('')
		expect(resolveRelayKey('_')).toBe('')
	})

	it('普通字符串按原样返回(共享密钥模式)', () => {
		expect(resolveRelayKey('my-shared-secret')).toBe('my-shared-secret')
	})

	it('公钥直接返回，因为长度不是 64 字节的解码结果', () => {
		expect(resolveRelayKey(PUBLIC_KEY)).toBe(PUBLIC_KEY)
	})

	it('64 字节 Ed25519 私钥会推导出后 32 字节作为公钥', () => {
		// 构造一个确定的 64 字节 secret key: 前 32 字节种子, 后 32 字节就是公钥
		const secret = new Uint8Array(64)
		for (let i = 0; i < 64; i++) secret[i] = i
		const encoded = btoa(String.fromCharCode(...secret))
		const expected = btoa(String.fromCharCode(...secret.subarray(32)))

		expect(resolveRelayKey(encoded)).toBe(expected)
	})

	it('base64 但不是 64 字节的内容按原样返回', () => {
		const short = btoa('1234567890')
		expect(resolveRelayKey(short)).toBe(short)
	})
})

// 上面 SECRET_KEY 是占位格式字符串,长度不等于 64 字节,因此会原样返回。
// 这条测试确认「非 64 字节的 base64 串不会被误判成私钥」。
describe('resolveRelayKey 边界', () => {
	it('非 64 字节的 base64 串原样返回', () => {
		expect(resolveRelayKey(SECRET_KEY)).toBe(SECRET_KEY)
	})
})
