import * as message from '../message'

type Shortcut = { id: string; label: string; windowsOnly?: boolean; sas?: boolean }
type ShortcutDefinition = Shortcut & { key: message.ControlKey | string; modifiers?: message.ControlKey[] }

const definitions: ShortcutDefinition[] = [
	{ id: 'alt-tab', label: 'Alt+Tab', key: message.ControlKey.Tab, modifiers: [message.ControlKey.Alt] },
	// Windows 上走专用 SAS 键；其他平台按 RustDesk 原生行为退化为 Legacy 的 Alt+Ctrl+Delete。
	{ id: 'ctrl-alt-del', label: 'Ctrl+Alt+Del', key: message.ControlKey.Delete, modifiers: [message.ControlKey.Alt, message.ControlKey.Control], sas: true },
	{ id: 'ctrl-shift-esc', label: 'Ctrl+Shift+Esc', key: message.ControlKey.Escape, modifiers: [message.ControlKey.Control, message.ControlKey.Shift], windowsOnly: true },
	{ id: 'win', label: 'Win', key: message.ControlKey.Meta, windowsOnly: true },
	{ id: 'win-d', label: 'Win+D', key: 'd', modifiers: [message.ControlKey.Meta], windowsOnly: true },
	{ id: 'win-e', label: 'Win+E', key: 'e', modifiers: [message.ControlKey.Meta], windowsOnly: true },
	{ id: 'win-r', label: 'Win+R', key: 'r', modifiers: [message.ControlKey.Meta], windowsOnly: true },
	{ id: 'alt-f4', label: 'Alt+F4', key: message.ControlKey.F4, modifiers: [message.ControlKey.Alt] },
	...['c', 'v', 'x', 'a', 'z', 'y', 's', 'f', 'r'].map((key) => ({
		id: `ctrl-${key}`, label: `Ctrl+${key.toUpperCase()}`, key, modifiers: [message.ControlKey.Control],
	})),
	{ id: 'f5', label: 'F5', key: message.ControlKey.F5 },
	{ id: 'esc', label: 'Esc', key: message.ControlKey.Escape },
	{ id: 'tab', label: 'Tab', key: message.ControlKey.Tab },
	{ id: 'enter', label: 'Enter', key: message.ControlKey.Return },
]

export const SHORTCUTS: Array<{ id: string; label: string; windowsOnly?: boolean; sas?: boolean }> = definitions.map(
	({ key, modifiers, ...shortcut }) => shortcut,
)

function isWindowsPlatform(platform: string): boolean {
	const normalized = platform.trim().toLowerCase()
	return normalized === 'windows' || normalized.startsWith('windows ') || normalized === 'win32' || normalized === 'win64'
}

/** 页面和实际发送共用同一条规则，避免菜单放行但会话拒绝。 */
export function shortcutUnavailableReason(id: string, info: Pick<message.PeerInfo, 'platform' | 'sasEnabled'>): string | null {
	const shortcut = SHORTCUTS.find(item => item.id === id)
	if (!shortcut) return '未知快捷键'
	const windows = isWindowsPlatform(info.platform)
	if (shortcut.windowsOnly && !windows) return `仅适用于 Windows（对端：${info.platform.trim() || '未上报平台'}）`
	// 只有 Windows 对端依赖专用 SAS 键；其他平台按官方行为发普通的 Alt+Ctrl+Delete，
	// 不要求对端启用安全注意序列。
	if (shortcut.sas && windows && !info.sasEnabled) return '对端未启用安全注意序列；需要安装服务并允许 Ctrl+Alt+Del，完成后重新连接'
	return null
}

export function shortcutEvents(id: string, platform = ''): message.KeyEvent[] {
	const shortcut = definitions.find((entry) => entry.id === id)
	if (!shortcut) throw new RangeError('未知快捷键')
	// 与 RustDesk 官方 event_ctrl_alt_del 一致：Windows 用专用 SAS 键，
	// 其余平台用 Legacy 的 Alt+Ctrl+Delete 组合（X11 下表现为 Delete 按下）。
	const sasKey = id === 'ctrl-alt-del' && isWindowsPlatform(platform)
	const key = sasKey ? message.ControlKey.CtrlAltDel : shortcut.key
	const modifiers = sasKey ? [] : [...(shortcut.modifiers ?? [])]
	// Legacy 的 chr 是 Unicode 码点；Map 的 chr 是被控端扫描码，不能混用。
	const union: message.KeyEvent['union'] = typeof key === 'string'
		? { oneofKind: 'chr', chr: key.codePointAt(0)! }
		: { oneofKind: 'controlKey', controlKey: key }
	const events = [message.KeyEvent.create({
		down: true,
		press: true,
		union,
		modifiers,
		mode: message.KeyboardMode.Legacy,
	})]
	// press 自动按抬主键，但修饰键仍需显式逆序释放，且不能重新声明已释放键。
	for (let i = modifiers.length - 1; i >= 0; i--) {
		events.push(message.KeyEvent.create({
			union: { oneofKind: 'controlKey', controlKey: modifiers[i] },
			down: false,
			press: false,
			modifiers: modifiers.slice(0, i),
			mode: message.KeyboardMode.Legacy,
		}))
	}
	return events
}

function validDimension(value: number): boolean {
	return Number.isInteger(value) && value > 0 && value <= 16384
}

export function resolutionChoices(info: message.PeerInfo): Array<{ width: number; height: number }> {
	const display = info.displays[info.currentDisplay]
	const candidates = [...(info.resolutions?.resolutions ?? [])]
	if (display) {
		candidates.push(display)
		if (display.originalResolution) candidates.push(display.originalResolution)
	}
	const choices: Array<{ width: number; height: number }> = []
	const seen = new Set<string>()
	for (const { width, height } of candidates) {
		if (!validDimension(width) || !validDimension(height)) continue
		const key = `${width}x${height}`
		if (seen.has(key)) continue
		seen.add(key)
		choices.push({ width, height })
	}
	return choices
}

function validateDisplay(display: number): void {
	if (!Number.isInteger(display) || display < 0 || display > 0x7fffffff) {
		throw new RangeError('显示器编号必须是非负 int32 整数')
	}
}

export function resolutionRequest(display: number, width: number, height: number): message.Message {
	validateDisplay(display)
	if (!validDimension(width) || !validDimension(height)) {
		throw new RangeError('分辨率宽高必须是 1..16384 的整数')
	}
	return message.Message.create({
		union: {
			oneofKind: 'misc',
			misc: message.Misc.create({
				union: {
					oneofKind: 'changeDisplayResolution',
					changeDisplayResolution: message.DisplayResolution.create({
						display,
						resolution: message.Resolution.create({ width, height }),
					}),
				},
			}),
		},
	})
}

export function switchDisplayRequest(display: number): message.Message {
	validateDisplay(display)
	return message.Message.create({
		union: {
			oneofKind: 'misc',
			misc: message.Misc.create({
				union: { oneofKind: 'switchDisplay', switchDisplay: message.SwitchDisplay.create({ display }) },
			}),
		},
	})
}

export function qualityRequest(quality: 'low' | 'balanced' | 'best', fps: number): message.Message {
	let imageQuality: message.ImageQuality
	switch (quality) {
		case 'low': imageQuality = message.ImageQuality.Low; break
		case 'balanced': imageQuality = message.ImageQuality.Balanced; break
		case 'best': imageQuality = message.ImageQuality.Best; break
		default: throw new RangeError('未知画质')
	}
	if (!Number.isInteger(fps) || fps < 1 || fps > 60) throw new RangeError('帧率必须是 1..60 的整数')
	return message.Message.create({
		union: {
			oneofKind: 'misc',
			misc: message.Misc.create({
				union: { oneofKind: 'option', option: message.OptionMessage.create({ imageQuality, customFps: fps }) },
			}),
		},
	})
}
