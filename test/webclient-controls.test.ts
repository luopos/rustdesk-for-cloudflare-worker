import { describe, expect, it } from 'vitest'
import * as message from '../src/message'
import {
	SHORTCUTS,
	qualityRequest,
	resolutionChoices,
	resolutionRequest,
	shortcutEvents,
	shortcutUnavailableReason,
	switchDisplayRequest,
} from '../src/webclient/controls'

function roundTrip(value: message.Message): message.Message {
	return message.Message.fromBinary(message.Message.toBinary(value))
}

function keyMessage(keyEvent: message.KeyEvent): message.Message {
	return message.Message.create({ union: { oneofKind: 'keyEvent', keyEvent } })
}

function decodedKey(event: message.KeyEvent): message.KeyEvent {
	const decoded = roundTrip(keyMessage(event))
	if (decoded.union.oneofKind !== 'keyEvent') throw new Error('应为按键消息')
	return decoded.union.keyEvent
}

function decodedMisc(value: message.Message): message.Misc['union'] {
	const decoded = roundTrip(value)
	if (decoded.union.oneofKind !== 'misc') throw new Error('应为 misc 消息')
	return decoded.union.misc.union
}

const controlShortcuts: Array<[string, message.ControlKey, message.ControlKey[]]> = [
	['alt-tab', message.ControlKey.Tab, [message.ControlKey.Alt]],
	// 非 Windows 对端：按官方行为退化为 Legacy 的 Alt+Ctrl+Delete。
	['ctrl-alt-del', message.ControlKey.Delete, [message.ControlKey.Alt, message.ControlKey.Control]],
	['ctrl-shift-esc', message.ControlKey.Escape, [message.ControlKey.Control, message.ControlKey.Shift]],
	['win', message.ControlKey.Meta, []],
	['alt-f4', message.ControlKey.F4, [message.ControlKey.Alt]],
	['f5', message.ControlKey.F5, []],
	['esc', message.ControlKey.Escape, []],
	['tab', message.ControlKey.Tab, []],
	['enter', message.ControlKey.Return, []],
]
const characterShortcuts: Array<[string, string, message.ControlKey[]]> = [
	...['d', 'e', 'r'].map((key): [string, string, message.ControlKey[]] => [`win-${key}`, key, [message.ControlKey.Meta]]),
	...['c', 'v', 'x', 'a', 'z', 'y', 's', 'f', 'r'].map(
		(key): [string, string, message.ControlKey[]] => [`ctrl-${key}`, key, [message.ControlKey.Control]],
	),
]

// 所有测试只构造及编解码数据，不导入会话、不连接设备、不派发真实键鼠事件。
describe('快捷键纯协议', () => {
	it('包含全部要求的唯一 ID、标签及 Windows/SAS 元数据', () => {
		const ids = [...controlShortcuts, ...characterShortcuts].map(([id]) => id)
		expect(SHORTCUTS.map(({ id }) => id).sort()).toEqual(ids.sort())
		expect(new Set(SHORTCUTS.map(({ id }) => id)).size).toBe(SHORTCUTS.length)
		for (const shortcut of SHORTCUTS) expect(shortcut.label.trim()).not.toBe('')
		for (const id of ['win', 'win-d', 'win-e', 'win-r', 'ctrl-shift-esc']) {
			expect(SHORTCUTS.find((entry) => entry.id === id)?.windowsOnly).toBe(true)
		}
		expect(SHORTCUTS.find((entry) => entry.id === 'ctrl-alt-del')?.windowsOnly).toBeUndefined()
		expect(SHORTCUTS.filter(({ sas }) => sas).map(({ id }) => id)).toEqual(['ctrl-alt-del'])
	})

	it.each(controlShortcuts)('%s 使用正确控制键及修饰键', (id, controlKey, modifiers) => {
		const event = decodedKey(shortcutEvents(id)[0])
		expect(event.union).toEqual({ oneofKind: 'controlKey', controlKey })
		expect(event.modifiers).toEqual(modifiers)
		expect(event.mode).toBe(message.KeyboardMode.Legacy)
		expect(event.down).toBe(true)
		expect(event.press).toBe(true)
	})

	it.each(characterShortcuts)('%s 使用 Legacy Unicode 码点而非扫描码', (id, character, modifiers) => {
		const event = decodedKey(shortcutEvents(id)[0])
		expect(event.union).toEqual({ oneofKind: 'chr', chr: character.codePointAt(0) })
		expect(event.modifiers).toEqual(modifiers)
		expect(event.mode).toBe(message.KeyboardMode.Legacy)
		expect(event.press).toBe(true)
	})

	it.each(SHORTCUTS.map(({ id }) => id))('%s 主键按抬后逆序释放修饰键且不重新按下', (id) => {
		const events = shortcutEvents(id).map(decodedKey)
		const modifiers = events[0].modifiers
		expect(events).toHaveLength(1 + modifiers.length)
		expect(events[0].press).toBe(true)
		for (let index = 1; index < events.length; index++) {
			const modifierIndex = modifiers.length - index
			expect(events[index].union).toEqual({ oneofKind: 'controlKey', controlKey: modifiers[modifierIndex] })
			expect(events[index].down).toBe(false)
			expect(events[index].press).toBe(false)
			expect(events[index].modifiers).toEqual(modifiers.slice(0, modifierIndex))
		}
		for (const event of events) {
			expect(event.mode).toBe(message.KeyboardMode.Legacy)
			expect(event.union.oneofKind).not.toBeUndefined()
			if (event.union.oneofKind === 'controlKey') expect(event.union.controlKey).not.toBe(message.ControlKey.Unknown)
			expect(event.modifiers).not.toContain(message.ControlKey.Unknown)
		}
	})

	it('Ctrl+Alt+Del 只发送专用 SAS 键而不是 Ctrl/Alt/Delete 组合', () => {
		const events = shortcutEvents('ctrl-alt-del', 'Windows').map(decodedKey)
		expect(events).toHaveLength(1)
		expect(events[0].union).toEqual({ oneofKind: 'controlKey', controlKey: message.ControlKey.CtrlAltDel })
		expect(events[0].modifiers).toEqual([])
		expect(Array.from(message.Message.toBinary(keyMessage(events[0])))).toEqual([
			0x7a, 0x06, 0x08, 0x01, 0x10, 0x01, 0x18, 0x64,
		])
	})

	it('Ctrl+Alt+Del 在非 Windows 对端退化为 Legacy 的 Alt+Ctrl+Delete', () => {
		for (const platform of ['Linux', 'Mac OS', '']) {
			const events = shortcutEvents('ctrl-alt-del', platform).map(decodedKey)
			expect(events).toHaveLength(3)
			expect(events[0].union).toEqual({ oneofKind: 'controlKey', controlKey: message.ControlKey.Delete })
			expect(events[0].modifiers).toEqual([message.ControlKey.Alt, message.ControlKey.Control])
			expect(events[0]).toMatchObject({ mode: message.KeyboardMode.Legacy, down: true, press: true })
			expect(events[1].union).toEqual({ oneofKind: 'controlKey', controlKey: message.ControlKey.Control })
			expect(events[1]).toMatchObject({ down: false, press: false, modifiers: [message.ControlKey.Alt] })
			expect(events[2].union).toEqual({ oneofKind: 'controlKey', controlKey: message.ControlKey.Alt })
			expect(events[2]).toMatchObject({ down: false, press: false, modifiers: [] })
		}
	})

	it('固定 wire bytes 锁定 Message.keyEvent=15、press=2、chr=4、modifiers=8', () => {
		expect(Array.from(message.Message.toBinary(keyMessage(shortcutEvents('ctrl-c')[0])))).toEqual([
			0x7a, 0x09, 0x08, 0x01, 0x10, 0x01, 0x20, 0x63, 0x42, 0x01, 0x04,
		])
		expect(Array.from(message.Message.toBinary(keyMessage(shortcutEvents('alt-tab')[0])))).toEqual([
			0x7a, 0x09, 0x08, 0x01, 0x10, 0x01, 0x18, 0x1f, 0x42, 0x01, 0x01,
		])
	})

	it.each(['', 'unknown', 'Ctrl-C', 'ctrl-alt-delete', '__proto__', 'constructor'])('拒绝未知 ID %s', (id) => {
		expect(() => shortcutEvents(id)).toThrow(RangeError)
	})

	it('每次返回独立消息，调用者修改不会污染后续快捷键', () => {
		const events = shortcutEvents('ctrl-shift-esc')
		events[0].modifiers.length = 0
		events[1].union = { oneofKind: 'controlKey', controlKey: message.ControlKey.Unknown }
		const fresh = shortcutEvents('ctrl-shift-esc')
		expect(fresh[0].modifiers).toEqual([message.ControlKey.Control, message.ControlKey.Shift])
		expect(fresh[1].union).toEqual({ oneofKind: 'controlKey', controlKey: message.ControlKey.Shift })
	})
})

describe('快捷键可用性', () => {
	const windows = (sasEnabled: boolean) => message.PeerInfo.create({ platform: 'Windows', sasEnabled })

	it('Windows 且 SAS 可用时全部快捷键放行', () => {
		for (const { id } of SHORTCUTS) expect(shortcutUnavailableReason(id, windows(true))).toBeNull()
	})

	it('平台值大小写不敏感，Windows 别名也认可', () => {
		for (const platform of ['Windows', 'windows', 'Windows 10', 'Windows Server 2022', 'WIN32', 'win64']) {
			expect(shortcutUnavailableReason('win-d', message.PeerInfo.create({ platform }))).toBeNull()
		}
	})

	it('非 Windows 对端只禁用 Windows 专属项', () => {
		const linux = message.PeerInfo.create({ platform: 'Linux' })
		expect(shortcutUnavailableReason('win', linux)).toContain('仅适用于 Windows')
		expect(shortcutUnavailableReason('win', linux)).toContain('对端：Linux')
		expect(shortcutUnavailableReason('ctrl-shift-esc', linux)).toContain('仅适用于 Windows')
		expect(shortcutUnavailableReason('alt-tab', linux)).toBeNull()
		expect(shortcutUnavailableReason('ctrl-c', linux)).toBeNull()
		// Ctrl+Alt+Del 不再是 Windows 专属：Linux 对端未启用 SAS 也照样可用。
		expect(shortcutUnavailableReason('ctrl-alt-del', linux)).toBeNull()
		expect(shortcutUnavailableReason('win', message.PeerInfo.create())).toContain('未上报平台')
	})

	it('Windows 未启用 SAS 时只禁用 Ctrl+Alt+Del', () => {
		const info = windows(false)
		expect(shortcutUnavailableReason('ctrl-alt-del', info)).toContain('安全注意序列')
		expect(shortcutUnavailableReason('ctrl-shift-esc', info)).toBeNull()
		expect(shortcutUnavailableReason('alt-tab', info)).toBeNull()
	})

	it('未知快捷键给出明确原因', () => {
		expect(shortcutUnavailableReason('nope', windows(true))).toBe('未知快捷键')
	})
})

describe('被控端分辨率列表', () => {
	it('合并支持列表和当前显示器尺寸/原始分辨率，稳定去重且不包含其他显示器', () => {
		const info = message.PeerInfo.create({
			currentDisplay: 1,
			displays: [
				{ width: 800, height: 600, originalResolution: { width: 1024, height: 768 } },
				{ width: 1920, height: 1080, originalResolution: { width: 2560, height: 1440 } },
			],
			resolutions: { resolutions: [{ width: 1280, height: 720 }, { width: 1920, height: 1080 }, { width: 1280, height: 720 }] },
		})
		const decoded = message.PeerInfo.fromBinary(message.PeerInfo.toBinary(info))
		expect(resolutionChoices(decoded)).toEqual([
			{ width: 1280, height: 720 }, { width: 1920, height: 1080 }, { width: 2560, height: 1440 },
		])
		expect(info.resolutions?.resolutions).toHaveLength(3)
	})

	it('没有支持列表时只使用当前与原始尺寸，不硬造常见分辨率', () => {
		expect(resolutionChoices(message.PeerInfo.create())).toEqual([])
		expect(resolutionChoices(message.PeerInfo.create({ displays: [{ width: 1234, height: 567, originalResolution: { width: 2345, height: 678 } }] }))).toEqual([
			{ width: 1234, height: 567 }, { width: 2345, height: 678 },
		])
	})

	it('当前显示器缺失时仍保留支持列表，不回退到其他显示器', () => {
		expect(resolutionChoices(message.PeerInfo.create({
			currentDisplay: 5, displays: [{ width: 800, height: 600 }], resolutions: { resolutions: [{ width: 1024, height: 768 }] },
		}))).toEqual([{ width: 1024, height: 768 }])
	})

	it('原始分辨率与当前/支持列表重复时只保留一项', () => {
		expect(resolutionChoices(message.PeerInfo.create({
			displays: [{ width: 1920, height: 1080, originalResolution: { width: 1920, height: 1080 } }],
			resolutions: { resolutions: [{ width: 1920, height: 1080 }] },
		}))).toEqual([{ width: 1920, height: 1080 }])
	})

	it('过滤所有来源的非法尺寸，包含上限 16384，不修改输入或共享返回对象', () => {
		const invalid = [0, -1, 1.5, NaN, Infinity, -Infinity, 16385]
		const info = message.PeerInfo.create({
			displays: [{ width: 0, height: 1080, originalResolution: { width: 1920, height: -1 } }],
			resolutions: { resolutions: [
				...invalid.flatMap((value) => [{ width: value, height: 1080 }, { width: 1920, height: value }]),
				{ width: 16384, height: 16384 }, { width: 1, height: 1 },
			] },
		})
		const choices = resolutionChoices(info)
		expect(choices).toEqual([{ width: 16384, height: 16384 }, { width: 1, height: 1 }])
		choices[0].width = 2
		expect(resolutionChoices(info)[0].width).toBe(16384)
		expect(info.resolutions?.resolutions).toHaveLength(16)
	})
})

describe('显示与画质请求', () => {
	it('分辨率请求 roundtrip 且锁定 misc=19、changeDisplayResolution=36，不用旧字段 24', () => {
		const request = resolutionRequest(2, 1920, 1080)
		const union = decodedMisc(request)
		expect(union.oneofKind).toBe('changeDisplayResolution')
		if (union.oneofKind !== 'changeDisplayResolution') throw new Error('应为显示器分辨率请求')
		expect(union.changeDisplayResolution.display).toBe(2)
		expect(union.changeDisplayResolution.resolution).toEqual(message.Resolution.create({ width: 1920, height: 1080 }))
		expect(Array.from(message.Message.toBinary(request))).toEqual([
			0x9a, 0x01, 0x0d, 0xa2, 0x02, 0x0a, 0x08, 0x02, 0x12, 0x06, 0x08, 0x80, 0x0f, 0x10, 0xb8, 0x08,
		])
	})

	it.each([0, 2, 0x7fffffff])('切换显示器 %i roundtrip，使用 misc.switchDisplay=5', (display) => {
		const request = switchDisplayRequest(display)
		const union = decodedMisc(request)
		expect(union.oneofKind).toBe('switchDisplay')
		if (union.oneofKind !== 'switchDisplay') throw new Error('应为显示器切换请求')
		expect(union.switchDisplay).toEqual(message.SwitchDisplay.create({ display }))
		if (display === 2) expect(Array.from(message.Message.toBinary(request))).toEqual([0x9a, 0x01, 0x04, 0x2a, 0x02, 0x08, 0x02])
		if (display === 0) expect(Array.from(message.Message.toBinary(request))).toEqual([0x9a, 0x01, 0x02, 0x2a, 0x00])
	})

	it.each([-1, 0.5, NaN, Infinity, -Infinity, 0x80000000, Number.MAX_SAFE_INTEGER])('拒绝非法显示器编号 %s', (display) => {
		expect(() => switchDisplayRequest(display)).toThrow(RangeError)
		expect(() => resolutionRequest(display, 1920, 1080)).toThrow(RangeError)
	})

	it.each([0, -1, 0.5, NaN, Infinity, -Infinity, 16385])('拒绝非法请求尺寸 %s', (size) => {
		expect(() => resolutionRequest(0, size, 1080)).toThrow(RangeError)
		expect(() => resolutionRequest(0, 1920, size)).toThrow(RangeError)
	})

	it('分辨率请求接受尺寸边界并保留显示器零号', () => {
		const union = decodedMisc(resolutionRequest(0, 1, 16384))
		if (union.oneofKind !== 'changeDisplayResolution') throw new Error('应为显示器分辨率请求')
		expect(union.changeDisplayResolution).toEqual(message.DisplayResolution.create({ display: 0, resolution: { width: 1, height: 16384 } }))
	})

	it.each([
		['low', message.ImageQuality.Low, 2],
		['balanced', message.ImageQuality.Balanced, 3],
		['best', message.ImageQuality.Best, 4],
	] as const)('%s 映射协议画质，锁定 option=7、imageQuality=1、customFps=11', (quality, imageQuality, wireQuality) => {
		const request = qualityRequest(quality, 30)
		const union = decodedMisc(request)
		if (union.oneofKind !== 'option') throw new Error('应为画质选项')
		expect(union.option).toEqual(message.OptionMessage.create({ imageQuality, customFps: 30 }))
		expect(Array.from(message.Message.toBinary(request))).toEqual([0x9a, 0x01, 0x06, 0x3a, 0x04, 0x08, wireQuality, 0x58, 0x1e])
	})

	it.each([1, 60])('接受帧率边界 %i', (fps) => {
		const union = decodedMisc(qualityRequest('balanced', fps))
		if (union.oneofKind !== 'option') throw new Error('应为画质选项')
		expect(union.option.customFps).toBe(fps)
	})

	it.each([0, -1, 1.5, 61, NaN, Infinity, -Infinity])('拒绝非法帧率 %s', (fps) => {
		expect(() => qualityRequest('best', fps)).toThrow(RangeError)
	})

	it.each(['', 'ultra', 'LOW', 'constructor', '__proto__'])('运行时拒绝非法画质 %s', (quality) => {
		expect(() => qualityRequest(quality as 'low', 30)).toThrow(RangeError)
	})
})
