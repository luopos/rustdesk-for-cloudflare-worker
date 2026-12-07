/**
 * 设备密码挑战响应。
 *
 * 这套算法是和原生 `client.rs::handle_login_from_ui` 逐字节对齐的：
 *
 *   h1  = SHA256(UTF8(password) ++ UTF8(salt))
 *   res = SHA256(h1 的 32 字节裸值 ++ UTF8(challenge))
 *
 * 下面两个向量是独立用 Node 的 `crypto` 算出来的，不是拿本实现的输出回填。
 * 这样即使实现写错，测试也会在同一个地方红，而不是跟着错。
 */
import { describe, expect, it } from 'vitest'
import { passwordProof, permanentPasswordH1 } from '../src/webclient/password'

const hex = (bytes: Uint8Array): string =>
	Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

describe('设备密码挑战响应', () => {
	it('h1 = SHA256(password ++ salt)', async () => {
		const h1 = await permanentPasswordH1('Correct-Horse9', 'salt-abc')
		expect(hex(h1)).toBe(
			'fbc7359e41950fcc1397dbb52d4caa4bcab1a424cb3f71a861c9cd73e05f4595',
		)
	})

	it('响应 = SHA256(h1 bytes ++ challenge)', async () => {
		const proof = await passwordProof('Correct-Horse9', {
			salt: 'salt-abc',
			challenge: 'challenge-xyz',
		})
		expect(proof).toHaveLength(32)
		expect(hex(proof)).toBe(
			'cbc96ba4f6245fdb5621770b1cd8d9a6493c4fea7ad692b02c5254cbbb00f455',
		)
	})

	it('中间结果不转 hex：对 h1 的十六进制串做第二次哈希会算出别的值', async () => {
		// 这就是「密码明明对却被拒」最常见的错法，留一条断言把它钉住。
		const proof = await passwordProof('Correct-Horse9', {
			salt: 'salt-abc',
			challenge: 'challenge-xyz',
		})
		const h1 = await permanentPasswordH1('Correct-Horse9', 'salt-abc')
		const wrong = new Uint8Array(await crypto.subtle.digest(
			'SHA-256',
			new TextEncoder().encode(hex(h1) + 'challenge-xyz') as unknown as ArrayBuffer,
		))
		expect(hex(wrong)).not.toBe(hex(proof))
	})

	it('challenge 每次都参与计算：换一个挑战结果就不同', async () => {
		const a = await passwordProof('Correct-Horse9', { salt: 'salt-abc', challenge: 'one' })
		const b = await passwordProof('Correct-Horse9', { salt: 'salt-abc', challenge: 'two' })
		expect(hex(a)).not.toBe(hex(b))
	})

	it('salt 为空的设备也能算出确定值', async () => {
		const proof = await passwordProof('Correct-Horse9', { salt: '', challenge: '' })
		expect(proof).toHaveLength(32)
		// h1 = SHA256("Correct-Horse9")，res = SHA256(h1 裸值)，独立用 Node 算出。
		expect(hex(proof)).toBe(
			'44672aa954cc5bd58170493acaaa2188880c87ed1b078b46752ce8d51636bec5',
		)
	})

	it('空密码发空字节：走「让对方点接受」那条路，不参与哈希', async () => {
		const proof = await passwordProof('', { salt: 'salt-abc', challenge: 'challenge-xyz' })
		expect(proof).toHaveLength(0)
	})

	it('不 trim 密码：首尾空格是密码的一部分', async () => {
		const padded = await passwordProof(' Correct-Horse9 ', {
			salt: 'salt-abc',
			challenge: 'challenge-xyz',
		})
		const plain = await passwordProof('Correct-Horse9', {
			salt: 'salt-abc',
			challenge: 'challenge-xyz',
		})
		expect(hex(padded)).not.toBe(hex(plain))
	})
})
