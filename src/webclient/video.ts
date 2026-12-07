/**
 * 视频解码 + 渲染。
 *
 * RustDesk 的 `VideoFrame` 是一个 oneof：`vp8s` / `vp9s` / `h264s` / `h265s` /
 * `av1s` 都是 `EncodedVideoFrames{repeated EncodedVideoFrame frames}`，
 * 每个 `EncodedVideoFrame{data, key, pts}` 就是一段编码后的裸帧。
 * 浏览器这边用 WebCodecs 的 `VideoDecoder` 直接吃，`key` 决定 chunk 类型。
 *
 * 不用 `<video>` + MSE：MSE 要封装成 fMP4，延迟也压不下来；WebCodecs 是
 * 逐帧进逐帧出，适合远程桌面。
 */
import type * as message from '../message'

/** RustDesk 的 oneof 成员名 → WebCodecs 的 codec 串。 */
const CODEC_STRINGS: Record<string, string> = {
	vp8S: 'vp8',
	vp9S: 'vp09.00.10.08',
	h264S: 'avc1.42E01E',
	h265S: 'hvc1.1.6.L93.B0',
	av1S: 'av01.0.04M.08',
}

/** WebCodecs 中最多允许积压的输入帧数；其余帧按原顺序等待 dequeue。 */
export const MAX_DECODE_QUEUE = 6
/** 应用层只保存有界的编码帧，兼容单条消息含多帧而不无限累积延迟/内存。 */
export const MAX_STAGED_FRAMES = 64
export const MAX_STAGED_BYTES = 16 * 1024 * 1024

/**
 * 直接入解码器的预算判断；renderer 会把暂时放不下的依赖帧留在有界 staging。
 * incomingFrames 默认 1，兼容逐帧调用；不使用 staging 的调用者只能在 key 处恢复。
 */
export function backlogAction(queueSize: number, hasKeyframe: boolean, incomingFrames = 1): 'keep' | 'resync' | 'drop' {
	if (queueSize + incomingFrames <= MAX_DECODE_QUEUE) return 'keep'
	return hasKeyframe ? 'resync' : 'drop'
}

export function webCodecsSupported(): boolean {
	return typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined'
}

interface FrameBatch {
	kind: string
	frames: message.EncodedVideoFrames
}

function readBatch(frame: message.VideoFrame): FrameBatch | null {
	const union = frame.union
	if (!union || union.oneofKind === undefined) {
		return null
	}
	switch (union.oneofKind) {
		case 'vp8S':
			return { kind: 'vp8S', frames: union.vp8S }
		case 'vp9S':
			return { kind: 'vp9S', frames: union.vp9S }
		case 'h264S':
			return { kind: 'h264S', frames: union.h264S }
		case 'h265S':
			return { kind: 'h265S', frames: union.h265S }
		case 'av1S':
			return { kind: 'av1S', frames: union.av1S }
		default:
			return null
	}
}

export class VideoRenderer {
	private decoder: VideoDecoder | null = null
	private codecKind = ''
	private pendingKey = true
	private closed = false
	private staged: message.EncodedVideoFrame[] = []
	private stagedBytes = 0
	private pumping = false
	private lastWidth = 0
	private lastHeight = 0
	private droppedFrames = 0
	private renderedFrames = 0
	private lastResyncRequest = Number.NEGATIVE_INFINITY

	constructor(
		private readonly canvas: HTMLCanvasElement,
		private readonly onSize: (width: number, height: number) => void,
		private readonly onError: (reason: string) => void,
		/** 等待关键帧时通知远端；renderer 内部每秒最多调用一次。 */
		private readonly onNeedKeyframe?: () => void,
	) {}

	/** 输入积压/丢帧与实际成功绘制帧数分开统计，不把提交输入误当成已经出画面。 */
	get stats(): { decodeQueue: number; droppedFrames: number; renderedFrames: number } {
		return {
			decodeQueue: this.decoder?.decodeQueueSize ?? 0,
			droppedFrames: this.droppedFrames,
			renderedFrames: this.renderedFrames,
		}
	}

	get size(): { width: number; height: number } {
		return { width: this.lastWidth, height: this.lastHeight }
	}

	/** 编码帧的有界等待区，和 WebCodecs 内部队列分开统计。 */
	get stagingStats(): { frames: number; bytes: number } {
		return { frames: this.staged.length, bytes: this.stagedBytes }
	}

	handle(frame: message.VideoFrame): void {
		if (this.closed) return
		const batch = readBatch(frame)
		if (!batch || batch.frames.frames.length === 0) return
		const frames = batch.frames.frames

		// codec 切换/decoder 自动关闭后，旧 decoder 和 staging 的参考帧都不可用。
		if (this.decoder && (this.codecKind !== batch.kind || this.decoder.state !== 'configured')) {
			this.reset()
		}
		// dequeue 事件可能合并/尚未派发；入站时先利用已经空出来的实际队列余量。
		this.pump()
		if (this.closed) return

		let start = 0
		if (this.pendingKey) {
			start = frames.findIndex(encoded => encoded.key)
			if (start < 0) {
				this.droppedFrames += frames.length
				this.askForKeyframe()
				return
			}
			this.droppedFrames += start
		}

		let incomingBytes = 0
		let latestKey = -1
		for (let index = start; index < frames.length; index += 1) {
			incomingBytes += frames[index].data.byteLength
			if (frames[index].key) latestKey = index
		}
		const remaining = frames.length - start
		if (this.staged.length + remaining > MAX_STAGED_FRAMES
			|| this.stagedBytes + incomingBytes > MAX_STAGED_BYTES) {
			// 背压确实超过 staging 上限才丢依赖链。优先保留本批最新 key 后的
			// 完整后缀；若新批没 key，也可从 staging 中尚未提交的 key 恢复。
			const retained: message.EncodedVideoFrame[] = []
			let retainedBytes = incomingBytes
			if (latestKey >= start) {
				retainedBytes = 0
				for (let index = latestKey; index < frames.length; index += 1) {
					retainedBytes += frames[index].data.byteLength
				}
				if (frames.length - latestKey <= MAX_STAGED_FRAMES && retainedBytes <= MAX_STAGED_BYTES) {
					for (let index = latestKey; index < frames.length; index += 1) retained.push(frames[index])
				}
			} else {
				let stagedKey = -1
				for (let index = this.staged.length - 1; index >= 0; index -= 1) {
					if (this.staged[index].key) { stagedKey = index; break }
				}
				if (stagedKey >= 0 && this.staged.length - stagedKey + remaining <= MAX_STAGED_FRAMES) {
					for (let index = stagedKey; index < this.staged.length; index += 1) {
						retainedBytes += this.staged[index].data.byteLength
					}
					if (retainedBytes <= MAX_STAGED_BYTES) {
						for (let index = stagedKey; index < this.staged.length; index += 1) retained.push(this.staged[index])
						for (let index = start; index < frames.length; index += 1) retained.push(frames[index])
					}
				}
			}
			this.reset()
			this.droppedFrames += remaining
			if (retained.length === 0) {
				this.askForKeyframe()
				return
			}
			if (!this.ensureDecoder(batch.kind)) return
			this.droppedFrames -= retained.length
			this.staged = retained
			this.stagedBytes = retainedBytes
		} else {
			if (!this.ensureDecoder(batch.kind)) {
				this.droppedFrames += remaining
				return
			}
			for (let index = start; index < frames.length; index += 1) this.staged.push(frames[index])
			this.stagedBytes += incomingBytes
		}
		this.pump()
	}

	/** 有空位才提交下一帧；只由入站消息、output/dequeue 事件驱动，不定时忙轮询。 */
	private pump(): void {
		if (this.closed || this.pumping) return
		const decoder = this.decoder
		if (!decoder || decoder.state !== 'configured') {
			if (this.staged.length > 0) {
				this.reset()
				this.askForKeyframe()
			}
			return
		}
		this.pumping = true
		try {
			while (!this.closed && this.decoder === decoder && decoder.state === 'configured'
				&& this.staged.length > 0 && decoder.decodeQueueSize < MAX_DECODE_QUEUE) {
				const encoded = this.staged[0]
				if (this.pendingKey && !encoded.key) {
					this.reset()
					this.askForKeyframe()
					return
				}
				decoder.decode(new EncodedVideoChunk({
					type: encoded.key ? 'key' : 'delta',
					timestamp: Number(encoded.pts),
					data: encoded.data,
				}))
				if (this.decoder !== decoder) return
				this.staged.shift()
				this.stagedBytes -= encoded.data.byteLength
				this.pendingKey = false
			}
		} catch (error) {
			this.reset()
			this.onError(error instanceof Error ? error.message : String(error))
			this.askForKeyframe()
		} finally {
			this.pumping = false
		}
	}

	/** 清空本地解码器等待 key；调用方负责发送对应的手动 refresh 请求。 */
	requestKeyframe(): void {
		if (!this.closed) this.reset()
	}

	/** 断开连接时释放解码器；重复调用安全，迟到的回调/网络帧也不能重新激活它。 */
	close(): void {
		if (this.closed) return
		this.closed = true
		this.reset()
	}

	private askForKeyframe(): void {
		if (this.closed) return
		const now = Date.now()
		if (now >= this.lastResyncRequest && now - this.lastResyncRequest < 1000) return
		this.lastResyncRequest = now
		this.onNeedKeyframe?.()
	}

	private reset(): void {
		const decoder = this.decoder
		// 先让回调失效，再关闭；旧实例排好的 output/error 不能影响替代实例。
		this.decoder = null
		this.codecKind = ''
		this.pendingKey = true
		this.droppedFrames += this.staged.length
		this.staged = []
		this.stagedBytes = 0
		if (!decoder) return
		this.droppedFrames += decoder.decodeQueueSize
		try {
			decoder.ondequeue = null
			if (decoder.state !== 'closed') decoder.close()
		} catch {
			// 已经关掉了，忽略。
		}
	}

	private ensureDecoder(kind: string): boolean {
		if (this.closed) return false
		if (this.decoder && this.codecKind === kind && this.decoder.state === 'configured') {
			return true
		}
		this.reset()

		if (!webCodecsSupported()) {
			this.onError('这个浏览器不支持 WebCodecs，请用 Chrome / Edge 111+')
			return false
		}

		const codec = CODEC_STRINGS[kind]
		if (!codec) {
			this.onError(`不支持的编码 ${kind}`)
			return false
		}

		try {
			const decoder: VideoDecoder = new VideoDecoder({
				output: (videoFrame) => {
					if (this.closed || this.decoder !== decoder) {
						videoFrame.close()
						return
					}
					this.paint(videoFrame)
					// output 也可用于没有 dequeue 支持的实现，不需要启动轮询计时器。
					if (this.decoder === decoder) this.pump()
				},
				error: (error) => {
					if (this.closed || this.decoder !== decoder) return
					this.reset()
					this.onError(error.message || '视频解码失败')
					this.askForKeyframe()
				},
			})
			this.decoder = decoder
			this.codecKind = kind
			decoder.ondequeue = () => {
				if (!this.closed && this.decoder === decoder) this.pump()
			}
			decoder.configure({ codec, optimizeForLatency: true })
			return this.decoder === decoder && decoder.state === 'configured'
		} catch (error) {
			this.reset()
			this.onError(error instanceof Error ? error.message : String(error))
			return false
		}
	}

	private paint(videoFrame: VideoFrame): void {
		try {
			if (this.canvas.width !== videoFrame.displayWidth
				|| this.canvas.height !== videoFrame.displayHeight) {
				this.canvas.width = videoFrame.displayWidth
				this.canvas.height = videoFrame.displayHeight
			}
			if (this.lastWidth !== videoFrame.displayWidth || this.lastHeight !== videoFrame.displayHeight) {
				this.lastWidth = videoFrame.displayWidth
				this.lastHeight = videoFrame.displayHeight
				this.onSize(this.lastWidth, this.lastHeight)
			}
			if (this.closed) return
			const context = this.canvas.getContext('2d', { alpha: false })
			if (context) {
				context.drawImage(videoFrame, 0, 0)
				this.renderedFrames += 1
			}
		} catch (error) {
			this.onError(error instanceof Error ? error.message : String(error))
		} finally {
			videoFrame.close()
		}
	}
}

/**
 * 远端光标：`CursorData.colors` 是 RGBA 像素，`hotx/hoty` 是热点。
 * 把 RGBA 拷进 canvas 再 `putImageData`，只在对端换光标时重绘一次。
 */
export class CursorPainter {
	private readonly offscreen = document.createElement('canvas')
	private hotX = 0
	private hotY = 0
	private visible = false
	private lastId = ''

	constructor(private readonly overlay: HTMLCanvasElement) {}

	update(data: message.CursorData): void {
		if (!data.width || !data.height || data.colors.length < data.width * data.height * 4) {
			return
		}
		if (data.id === this.lastId) {
			return
		}
		this.lastId = data.id
		this.offscreen.width = data.width
		this.offscreen.height = data.height
		const context = this.offscreen.getContext('2d')
		if (!context) {
			return
		}
		const image = context.createImageData(data.width, data.height)
		image.data.set(data.colors.subarray(0, data.width * data.height * 4))
		context.putImageData(image, 0, 0)
		this.hotX = data.hotx
		this.hotY = data.hoty
		this.visible = true
		this.redraw()
	}

	/** 本地鼠标位置（相对 overlay 的 CSS 像素）。 */
	moveTo(x: number, y: number): void {
		if (!this.visible) {
			return
		}
		const context = this.overlay.getContext('2d')
		if (!context) {
			return
		}
		context.clearRect(0, 0, this.overlay.width, this.overlay.height)
		const scale = this.overlay.width / (this.overlay.clientWidth || this.overlay.width)
		context.drawImage(
			this.offscreen,
			(x * scale) - this.hotX * scale,
			(y * scale) - this.hotY * scale,
			this.offscreen.width * scale,
			this.offscreen.height * scale,
		)
	}

	private redraw(): void {
		const context = this.overlay.getContext('2d')
		context?.clearRect(0, 0, this.overlay.width, this.overlay.height)
	}
}
