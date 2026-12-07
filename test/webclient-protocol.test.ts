/**
 * 网页客户端用到的那几个 protobuf 消息，编码/解码往返一遍。
 *
 * 这类错误最阴：字段号写错不会报错，对端只会「没反应」。真机上排查一次
 * 要十几分钟，这里一秒钟就能抓到。
 */
import { describe, expect, it } from 'vitest'
import * as message from '../src/message'
import * as rendezvous from '../src/rendezvous'

function roundTrip<T>(codec: { fromBinary: (bytes: Uint8Array) => T }, bytes: Uint8Array): T {
	return codec.fromBinary(bytes)
}

describe('网页客户端的消息编码', () => {
	it('鼠标掩码是 (button << 3) | type', () => {
		// 左键按下 = MOUSE_TYPE_DOWN(1) | MOUSE_BUTTON_LEFT(0x01) << 3
		const mask = 1 | (0x01 << 3)
		expect(mask).toBe(0x09)

		const bytes = message.Message.toBinary(message.Message.create({
			union: {
				oneofKind: 'mouseEvent',
				mouseEvent: message.MouseEvent.create({ mask, x: 1280, y: 720 }),
			},
		}))
		const decoded = roundTrip(message.Message, bytes)
		expect(decoded.union.oneofKind).toBe('mouseEvent')
		if (decoded.union.oneofKind !== 'mouseEvent') return
		expect(decoded.union.mouseEvent.mask).toBe(0x09)
		expect(decoded.union.mouseEvent.x).toBe(1280)
		expect(decoded.union.mouseEvent.y).toBe(720)
	})

	it('滚轮用 button 位区分上下', () => {
		const up = 3 | (0x04 << 3)
		const down = 3 | (0x08 << 3)
		expect(up).toBe(0x23)
		expect(down).toBe(0x43)
		// 低 3 位始终是 MOUSE_TYPE_WHEEL
		expect(up & 0x7).toBe(3)
		expect(down & 0x7).toBe(3)
	})

	it('控制键走 controlKey，可打印字符走 chr + Map 模式', () => {
		const enter = roundTrip(message.Message, message.Message.toBinary(message.Message.create({
			union: {
				oneofKind: 'keyEvent',
				keyEvent: message.KeyEvent.create({
					down: true,
					union: { oneofKind: 'controlKey', controlKey: message.ControlKey.Return },
					mode: message.KeyboardMode.Map,
				}),
			},
		})))
		expect(enter.union.oneofKind).toBe('keyEvent')
		if (enter.union.oneofKind !== 'keyEvent') return
		expect(enter.union.keyEvent.union.oneofKind).toBe('controlKey')
		expect(enter.union.keyEvent.mode).toBe(message.KeyboardMode.Map)

		const char = roundTrip(message.Message, message.Message.toBinary(message.Message.create({
			union: {
				oneofKind: 'keyEvent',
				keyEvent: message.KeyEvent.create({
					down: true,
					press: true,
					union: { oneofKind: 'chr', chr: '中'.codePointAt(0) ?? 0 },
					mode: message.KeyboardMode.Map,
				}),
			},
		})))
		if (char.union.oneofKind !== 'keyEvent') return
		expect(char.union.keyEvent.union.oneofKind).toBe('chr')
		if (char.union.keyEvent.union.oneofKind !== 'chr') return
		expect(char.union.keyEvent.union.chr).toBe(0x4e2d)
		expect(char.union.keyEvent.press).toBe(true)
	})

	it('登录请求里的密码是 32 字节挑战响应，不是明文', () => {
		// 这条断言以前写错了：断言密码是 utf8 明文，等于把缺陷当成了规格。
		// 被控端只接受 SHA256(h1 ++ challenge)，明文必然被拒。
		const proof = new Uint8Array(32).fill(0x5a)
		const decoded = roundTrip(message.Message, message.Message.toBinary(message.Message.create({
			union: {
				oneofKind: 'loginRequest',
				loginRequest: message.LoginRequest.create({
					username: '467681469',
					password: proof,
					myId: '123456',
					myPlatform: 'Web',
					version: '1.5.3',
					videoAckRequired: false,
				}),
			},
		})))
		if (decoded.union.oneofKind !== 'loginRequest') throw new Error('类型不对')
		expect(decoded.union.loginRequest.password).toHaveLength(32)
		expect(Array.from(decoded.union.loginRequest.password)).toEqual(Array.from(proof))
		expect(decoded.union.loginRequest.videoAckRequired).toBe(false)
	})

	it('Hash 消息的 salt / challenge 能原样解出来', () => {
		const decoded = roundTrip(message.Message, message.Message.toBinary(message.Message.create({
			union: {
				oneofKind: 'hash',
				hash: message.Hash.create({ salt: 'salt-abc', challenge: 'challenge-xyz' }),
			},
		})))
		if (decoded.union.oneofKind !== 'hash') throw new Error('类型不对')
		expect(decoded.union.hash.salt).toBe('salt-abc')
		expect(decoded.union.hash.challenge).toBe('challenge-xyz')
	})

	it('申请中继时 force_relay 必须为 true（浏览器打不了洞）', () => {
		const decoded = roundTrip(rendezvous.RendezvousMessage, rendezvous.RendezvousMessage.toBinary(
			rendezvous.RendezvousMessage.create({
				union: {
					oneofKind: 'punchHoleRequest',
					punchHoleRequest: rendezvous.PunchHoleRequest.create({
						id: '467681469',
						licenceKey: 'wqi85NDKNH2FfSJK4b9J42V7s1cVLQSK4gB2lQLNjEk=',
						forceRelay: true,
						connType: rendezvous.ConnType.DEFAULT_CONN,
					}),
				},
			}),
		))
		if (decoded.union.oneofKind !== 'punchHoleRequest') throw new Error('类型不对')
		expect(decoded.union.punchHoleRequest.forceRelay).toBe(true)
		expect(decoded.union.punchHoleRequest.id).toBe('467681469')
		expect(decoded.union.punchHoleRequest.licenceKey).toBe(
			'wqi85NDKNH2FfSJK4b9J42V7s1cVLQSK4gB2lQLNjEk=',
		)
	})
})
