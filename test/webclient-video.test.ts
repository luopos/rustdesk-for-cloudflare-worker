/** 用真实 renderer + WebCodecs 桩覆盖队列边界、GOP 恢复和异步资源生命周期。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as message from '../src/message'
import {
	MAX_DECODE_QUEUE, MAX_STAGED_BYTES, MAX_STAGED_FRAMES, VideoRenderer, backlogAction, webCodecsSupported,
} from '../src/webclient/video'

class MockChunk {
	readonly type: EncodedVideoChunkType
	readonly timestamp: number
	constructor(readonly init: EncodedVideoChunkInit) {
		this.type = init.type
		this.timestamp = init.timestamp
	}
}

class MockDecoder {
	static instances: MockDecoder[] = []
	static configureError: Error | null = null
	state: CodecState = 'unconfigured'
	ondequeue: ((event?: Event) => void) | null = null
	decodeQueueSize = 0
	maxQueueSize = 0
	failNextDecode: Error | null = null
	private needsKey = true
	readonly chunks: MockChunk[] = []
	readonly configure = vi.fn((config: VideoDecoderConfig) => {
		if (MockDecoder.configureError) throw MockDecoder.configureError
		if (this.state === 'closed') throw new Error('decoder already closed')
		this.state = 'configured'
		void config
	})
	readonly decode = vi.fn((chunk: MockChunk) => {
		if (this.state !== 'configured') throw new Error('decoder not configured')
		if (this.failNextDecode) {
			const error = this.failNextDecode
			this.failNextDecode = null
			throw error
		}
		if (this.needsKey && chunk.type !== 'key') throw new Error('keyframe required')
		this.needsKey = false
		this.chunks.push(chunk)
		this.decodeQueueSize += 1
		this.maxQueueSize = Math.max(this.maxQueueSize, this.decodeQueueSize)
	})
	readonly close = vi.fn(() => {
		this.state = 'closed'
		this.decodeQueueSize = 0
	})
	constructor(readonly callbacks: VideoDecoderInit) { MockDecoder.instances.push(this) }
	output(frame: VideoFrame): void {
		this.decodeQueueSize = Math.max(0, this.decodeQueueSize - 1)
		this.callbacks.output(frame)
	}
	dequeue(count = 1): void {
		this.decodeQueueSize = Math.max(0, this.decodeQueueSize - count)
		this.ondequeue?.()
	}
	fail(reason = '模拟解码失败'): void {
		this.state = 'closed'
		this.callbacks.error(new DOMException(reason))
	}
}

function encoded(index: number, key = false): message.EncodedVideoFrame {
	return { data: new Uint8Array([index % 256]), key, pts: BigInt(index * 33_333) }
}

function batch(frames: message.EncodedVideoFrame[], kind: 'vp8S' | 'vp9S' = 'vp8S'): message.VideoFrame {
	return kind === 'vp8S'
		? { display: 0, union: { oneofKind: 'vp8S', vp8S: { frames } } }
		: { display: 0, union: { oneofKind: 'vp9S', vp9S: { frames } } }
}

function decoded(width = 640, height = 480) {
	return { displayWidth: width, displayHeight: height, close: vi.fn() }
}

const renderers: VideoRenderer[] = []
function setup(width = 300, height = 150) {
	const drawImage = vi.fn()
	const getContext = vi.fn((): { drawImage: typeof drawImage } | null => ({ drawImage }))
	const canvas = { width, height, getContext } as unknown as HTMLCanvasElement
	const onSize = vi.fn()
	const onError = vi.fn()
	const onNeedKeyframe = vi.fn()
	const renderer = new VideoRenderer(canvas, onSize, onError, onNeedKeyframe)
	renderers.push(renderer)
	return { renderer, canvas, drawImage, getContext, onSize, onError, onNeedKeyframe }
}
const currentDecoder = () => MockDecoder.instances.at(-1)!
const timestamps = (decoder: MockDecoder) => decoder.chunks.map(chunk => chunk.timestamp)

beforeEach(() => {
	MockDecoder.instances = []
	MockDecoder.configureError = null
	vi.stubGlobal('VideoDecoder', MockDecoder)
	vi.stubGlobal('EncodedVideoChunk', MockChunk)
})
afterEach(() => {
	for (const renderer of renderers.splice(0)) renderer.close()
	vi.useRealTimers()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

describe('解码队列积压策略', () => {
	it('有入队余量才继续解，满队列不能再塞第七帧', () => {
		expect(backlogAction(0, false)).toBe('keep')
		expect(backlogAction(MAX_DECODE_QUEUE - 1, false)).toBe('keep')
		expect(backlogAction(MAX_DECODE_QUEUE, false)).toBe('drop')
		expect(backlogAction(MAX_DECODE_QUEUE, true)).toBe('resync')
	})

	it('预判整个批次是否会超限，而不只检查当前队列', () => {
		expect(backlogAction(MAX_DECODE_QUEUE - 2, false, 2)).toBe('keep')
		expect(backlogAction(MAX_DECODE_QUEUE - 2, false, 3)).toBe('drop')
		expect(backlogAction(0, true, MAX_DECODE_QUEUE + 1)).toBe('resync')
	})

	it('严重积压也只在关键帧边界恢复', () => {
		expect(backlogAction(MAX_DECODE_QUEUE * 10, true)).toBe('resync')
		expect(backlogAction(MAX_DECODE_QUEUE * 10, false)).toBe('drop')
		expect(MAX_DECODE_QUEUE).toBeGreaterThan(0)
		expect(MAX_DECODE_QUEUE).toBeLessThan(60)
	})
})

describe('VideoRenderer 的 GOP 和积压恢复', () => {
	it('空消息不创建 decoder，初始 delta 会计数并请求 key', () => {
		const { renderer, onNeedKeyframe, onError } = setup()
		renderer.handle({ display: 0, union: { oneofKind: undefined } })
		renderer.handle(batch([]))
		expect(MockDecoder.instances).toHaveLength(0)
		renderer.handle(batch([encoded(0), encoded(1)]))
		expect(MockDecoder.instances).toHaveLength(0)
		expect(renderer.stats).toEqual({ decodeQueue: 0, droppedFrames: 2, renderedFrames: 0 })
		expect(onNeedKeyframe).toHaveBeenCalledOnce()
		expect(onError).not.toHaveBeenCalled()
	})

	it('首次等待 key 时丢前缀，随后完整保留依赖链', () => {
		const { renderer, onError, onNeedKeyframe } = setup()
		renderer.handle(batch([encoded(0), encoded(1, true), encoded(2)]))
		const decoder = currentDecoder()
		expect(decoder.configure).toHaveBeenCalledWith({ codec: 'vp8', optimizeForLatency: true })
		expect(timestamps(decoder)).toEqual([33_333, 66_666])
		expect(renderer.stats).toEqual({ decodeQueue: 2, droppedFrames: 1, renderedFrames: 0 })
		renderer.handle(batch([encoded(3), encoded(4)]))
		expect(timestamps(decoder)).toEqual([33_333, 66_666, 99_999, 133_332])
		expect(MockDecoder.instances).toHaveLength(1)
		expect(onError).not.toHaveBeenCalled()
		expect(onNeedKeyframe).not.toHaveBeenCalled()
	})

	it('staging 超限时同批重建 decoder 并吃最新 key，而不是丢掉可用 key', () => {
		const { renderer, onError, onNeedKeyframe } = setup()
		renderer.handle(batch([encoded(0, true)]))
		const oldDecoder = currentDecoder()
		oldDecoder.decodeQueueSize = MAX_DECODE_QUEUE
		const frames = Array.from({ length: MAX_STAGED_FRAMES + 4 }, (_, index) => encoded(index + 1, index === 60 || index === 66))
		renderer.handle(batch(frames))
		const replacement = currentDecoder()
		expect(replacement).not.toBe(oldDecoder)
		expect(oldDecoder.close).toHaveBeenCalledOnce()
		expect(timestamps(replacement)).toEqual([67 * 33_333, 68 * 33_333])
		expect(replacement.maxQueueSize).toBeLessThanOrEqual(MAX_DECODE_QUEUE)
		expect(renderer.stats.droppedFrames).toBe(MAX_DECODE_QUEUE + 66)
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
		expect(onNeedKeyframe).not.toHaveBeenCalled()
		expect(onError).not.toHaveBeenCalled()
	})

	it('无 key 的 staging 超载会清空积压，之后不会继续喂断链 delta', () => {
		const { renderer, onNeedKeyframe, onError } = setup()
		renderer.handle(batch([encoded(0, true)]))
		const oldDecoder = currentDecoder()
		oldDecoder.decodeQueueSize = MAX_DECODE_QUEUE
		const deltas = Array.from({ length: MAX_STAGED_FRAMES + 1 }, (_, index) => encoded(index + 1))
		renderer.handle(batch(deltas))
		expect(oldDecoder.close).toHaveBeenCalledOnce()
		expect(renderer.stats.decodeQueue).toBe(0)
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
		renderer.handle(batch([encoded(70)]))
		expect(MockDecoder.instances).toHaveLength(1)
		expect(oldDecoder.decode).toHaveBeenCalledOnce()
		expect(onNeedKeyframe).toHaveBeenCalledOnce()
		renderer.handle(batch([encoded(71, true), encoded(72)]))
		expect(timestamps(currentDecoder())).toEqual([71 * 33_333, 72 * 33_333])
		expect(renderer.stats.droppedFrames).toBe(MAX_DECODE_QUEUE + deltas.length + 1)
		expect(onError).not.toHaveBeenCalled()
	})

	it('无新 key 的超载可以保留 staging 中最新 key 连同后续完整依赖链', () => {
		const { renderer, onNeedKeyframe } = setup()
		const first = Array.from({ length: MAX_STAGED_FRAMES }, (_, index) => encoded(index, index === 0 || index === 60))
		renderer.handle(batch(first))
		const oldDecoder = currentDecoder()
		const deltas = Array.from({ length: 10 }, (_, index) => encoded(64 + index))
		renderer.handle(batch(deltas))
		const replacement = currentDecoder()
		expect(replacement).not.toBe(oldDecoder)
		expect(oldDecoder.close).toHaveBeenCalledOnce()
		expect(renderer.stagingStats.frames).toBe(8)
		for (let index = 0; index < 14; index += 1) replacement.dequeue()
		expect(timestamps(replacement)).toEqual(Array.from({ length: 14 }, (_, index) => (60 + index) * 33_333))
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
		expect(renderer.stats.droppedFrames).toBe(60)
		expect(onNeedKeyframe).not.toHaveBeenCalled()
	})

	it('超过 staging 字节上限也会放弃链并请求 key，即使帧数不多', () => {
		const { renderer, onNeedKeyframe } = setup()
		const frame = { ...encoded(0, true), data: new Uint8Array(MAX_STAGED_BYTES + 1) }
		renderer.handle(batch([frame]))
		expect(MockDecoder.instances).toHaveLength(0)
		expect(renderer.stats).toEqual({ decodeQueue: 0, droppedFrames: 1, renderedFrames: 0 })
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
		expect(onNeedKeyframe).toHaveBeenCalledOnce()
		renderer.handle(batch([encoded(1, true)]))
		expect(timestamps(currentDecoder())).toEqual([33_333])
	})

	it('staging 的累计字节数超限时不会把超限数据继续保留', () => {
		const { renderer, onNeedKeyframe } = setup()
		renderer.handle(batch([encoded(0, true)]))
		const decoder = currentDecoder()
		decoder.decodeQueueSize = MAX_DECODE_QUEUE
		const largeData = new Uint8Array(MAX_STAGED_BYTES / 2)
		renderer.handle(batch([{ ...encoded(1), data: largeData }, { ...encoded(2), data: largeData }]))
		expect(renderer.stagingStats).toEqual({ frames: 2, bytes: MAX_STAGED_BYTES })
		renderer.handle(batch([encoded(3)]))
		expect(decoder.close).toHaveBeenCalledOnce()
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
		expect(renderer.stats.droppedFrames).toBe(MAX_DECODE_QUEUE + 3)
		expect(onNeedKeyframe).toHaveBeenCalledOnce()
	})

	it('连续多条大批消息会保留跨批依赖，直到真正超过 staging 上限才恢复', () => {
		const { renderer, onNeedKeyframe } = setup()
		const first = Array.from({ length: 30 }, (_, index) => encoded(index, index === 0))
		const second = Array.from({ length: 30 }, (_, index) => encoded(30 + index))
		renderer.handle(batch(first))
		const decoder = currentDecoder()
		renderer.handle(batch(second))
		expect(renderer.stagingStats.frames).toBe(60 - MAX_DECODE_QUEUE)
		for (let index = 0; index < 60; index += 1) decoder.dequeue()
		expect(timestamps(decoder)).toEqual(Array.from({ length: 60 }, (_, index) => index * 33_333))
		expect(MockDecoder.instances).toHaveLength(1)
		expect(renderer.stats.droppedFrames).toBe(0)
		expect(onNeedKeyframe).not.toHaveBeenCalled()
	})

	it('dequeue 通知滞后时入站会先用空位排出旧 staging，避免误判超载', () => {
		const { renderer, onNeedKeyframe } = setup()
		renderer.handle(batch(Array.from({ length: MAX_STAGED_FRAMES }, (_, index) => encoded(index, index === 0))))
		const decoder = currentDecoder()
		decoder.decodeQueueSize = 0
		renderer.handle(batch(Array.from({ length: 7 }, (_, index) => encoded(64 + index))))
		expect(decoder.close).not.toHaveBeenCalled()
		expect(renderer.stagingStats.frames).toBe(59)
		for (let index = 0; index < 71; index += 1) decoder.dequeue()
		expect(timestamps(decoder)).toEqual(Array.from({ length: 71 }, (_, index) => index * 33_333))
		expect(renderer.stats.droppedFrames).toBe(0)
		expect(onNeedKeyframe).not.toHaveBeenCalled()
	})

	it('单批超过六帧的完整 GOP 会在 dequeue 中全部按顺序解码', () => {
		const { renderer, onNeedKeyframe, onError } = setup()
		const frames = Array.from({ length: MAX_DECODE_QUEUE + 20 }, (_, index) => encoded(index, index === 0))
		renderer.handle(batch(frames))
		const decoder = currentDecoder()
		expect(decoder.chunks).toHaveLength(MAX_DECODE_QUEUE)
		expect(renderer.stagingStats).toEqual({ frames: 20, bytes: 20 })
		for (let index = 0; index < frames.length; index += 1) decoder.dequeue()
		expect(timestamps(decoder)).toEqual(frames.map(frame => Number(frame.pts)))
		expect(renderer.stats).toEqual({ decodeQueue: 0, droppedFrames: 0, renderedFrames: 0 })
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
		expect(decoder.maxQueueSize).toBe(MAX_DECODE_QUEUE)
		expect(decoder.close).not.toHaveBeenCalled()
		expect(onNeedKeyframe).not.toHaveBeenCalled()
		expect(onError).not.toHaveBeenCalled()
	})

	it('超大批次中有新的独立 GOP 时只跳到最新 key，仍解其全部依赖帧', () => {
		const { renderer, onNeedKeyframe } = setup()
		const frames = Array.from({ length: 100 }, (_, index) => encoded(index, index === 0 || index === 98))
		renderer.handle(batch(frames))
		expect(timestamps(currentDecoder())).toEqual([98 * 33_333, 99 * 33_333])
		expect(renderer.stats).toEqual({ decodeQueue: 2, droppedFrames: 98, renderedFrames: 0 })
		expect(onNeedKeyframe).not.toHaveBeenCalled()
	})

	it('批次加现有 decoder 队列超过六帧时先 staging，不任意打断 GOP', () => {
		const { renderer } = setup()
		renderer.handle(batch([encoded(0, true), encoded(1), encoded(2), encoded(3)]))
		const decoder = currentDecoder()
		renderer.handle(batch([encoded(4), encoded(5, true), encoded(6)]))
		expect(decoder.close).not.toHaveBeenCalled()
		expect(decoder.maxQueueSize).toBe(MAX_DECODE_QUEUE)
		expect(renderer.stagingStats).toEqual({ frames: 1, bytes: 1 })
		decoder.dequeue(2)
		expect(timestamps(decoder)).toEqual(Array.from({ length: 7 }, (_, index) => index * 33_333))
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
		expect(renderer.stats.droppedFrames).toBe(0)
	})

	it('恰好 64 帧的单批保持完整，dequeue 合并事件也能补满六帧而不越界', () => {
		const { renderer, onNeedKeyframe } = setup()
		const frames = Array.from({ length: MAX_STAGED_FRAMES }, (_, index) => encoded(index, index === 0))
		renderer.handle(batch(frames))
		const decoder = currentDecoder()
		expect(renderer.stagingStats.frames).toBe(MAX_STAGED_FRAMES - MAX_DECODE_QUEUE)
		for (let index = 0; index < Math.ceil(MAX_STAGED_FRAMES / MAX_DECODE_QUEUE); index += 1) {
			decoder.dequeue(MAX_DECODE_QUEUE)
		}
		expect(timestamps(decoder)).toEqual(frames.map(frame => Number(frame.pts)))
		expect(decoder.maxQueueSize).toBe(MAX_DECODE_QUEUE)
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
		expect(renderer.stats.droppedFrames).toBe(0)
		expect(onNeedKeyframe).not.toHaveBeenCalled()
	})

	it('单个超过 staging 上限的 GOP 不会只丢中间 delta 后继续解码', () => {
		const { renderer, onNeedKeyframe } = setup()
		const frames = Array.from({ length: MAX_STAGED_FRAMES + 1 }, (_, index) => encoded(index, index === 0))
		renderer.handle(batch(frames))
		expect(MockDecoder.instances).toHaveLength(0)
		expect(renderer.stats).toEqual({ decodeQueue: 0, droppedFrames: frames.length, renderedFrames: 0 })
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
		expect(onNeedKeyframe).toHaveBeenCalledOnce()
	})

	it('重复无余量 dequeue 事件不会多提交或越过队列上限', () => {
		const { renderer } = setup()
		renderer.handle(batch(Array.from({ length: 20 }, (_, index) => encoded(index, index === 0))))
		const decoder = currentDecoder()
		for (let index = 0; index < 100; index += 1) decoder.ondequeue?.()
		expect(decoder.decode).toHaveBeenCalledTimes(MAX_DECODE_QUEUE)
		expect(decoder.maxQueueSize).toBe(MAX_DECODE_QUEUE)
		expect(renderer.stagingStats).toEqual({ frames: 14, bytes: 14 })
	})

	it('没有 dequeue 事件的 mock 不启动计时器忙轮询，仍可随 output 补帧', () => {
		vi.useFakeTimers()
		const { renderer } = setup()
		renderer.handle(batch(Array.from({ length: 12 }, (_, index) => encoded(index, index === 0))))
		const decoder = currentDecoder()
		decoder.ondequeue = null
		vi.advanceTimersByTime(10_000)
		expect(decoder.decode).toHaveBeenCalledTimes(MAX_DECODE_QUEUE)
		expect(vi.getTimerCount()).toBe(0)
		for (let index = 0; index < 12; index += 1) decoder.output(decoded() as unknown as VideoFrame)
		expect(decoder.decode).toHaveBeenCalledTimes(12)
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
	})

	it('正常队列的边界批次完整保留，不任意抽掉依赖帧', () => {
		const { renderer, onNeedKeyframe, onError } = setup()
		const frames = Array.from({ length: MAX_DECODE_QUEUE }, (_, index) => encoded(index, index === 0))
		renderer.handle(batch(frames))
		expect(timestamps(currentDecoder())).toEqual(frames.map(frame => Number(frame.pts)))
		expect(renderer.stats).toEqual({ decodeQueue: MAX_DECODE_QUEUE, droppedFrames: 0, renderedFrames: 0 })
		expect(onNeedKeyframe).not.toHaveBeenCalled()
		expect(onError).not.toHaveBeenCalled()
	})

	it('连续多批超载等待 key 不会反复创建 decoder 或累积队列', () => {
		const { renderer, onNeedKeyframe } = setup()
		renderer.handle(batch([encoded(0, true)]))
		currentDecoder().decodeQueueSize = MAX_DECODE_QUEUE
		for (let index = 1; index <= 500; index += 1) renderer.handle(batch([encoded(index)]))
		expect(MockDecoder.instances).toHaveLength(1)
		expect(currentDecoder().close).toHaveBeenCalledOnce()
		expect(renderer.stats).toEqual({ decodeQueue: 0, droppedFrames: MAX_DECODE_QUEUE + 500, renderedFrames: 0 })
		expect(onNeedKeyframe).toHaveBeenCalledOnce()
	})

	it('请求 key 从时钟零点立即发送，并在持续等待期间每秒最多一次', () => {
		vi.useFakeTimers()
		vi.setSystemTime(0)
		const { renderer, onNeedKeyframe } = setup()
		renderer.handle(batch([encoded(0)]))
		expect(onNeedKeyframe).toHaveBeenCalledOnce()
		vi.advanceTimersByTime(999)
		renderer.handle(batch([encoded(1)]))
		expect(onNeedKeyframe).toHaveBeenCalledOnce()
		vi.advanceTimersByTime(1)
		renderer.handle(batch([encoded(2)]))
		expect(onNeedKeyframe).toHaveBeenCalledTimes(2)
	})

	it('切换 codec 会先等新 key，不把旧 codec 的引用帧带过去', () => {
		const { renderer, onError } = setup()
		renderer.handle(batch([encoded(0, true)]))
		const oldDecoder = currentDecoder()
		renderer.handle(batch([encoded(1)], 'vp9S'))
		expect(oldDecoder.close).toHaveBeenCalledOnce()
		expect(MockDecoder.instances).toHaveLength(1)
		renderer.handle(batch([encoded(2, true), encoded(3)], 'vp9S'))
		expect(currentDecoder().configure).toHaveBeenCalledWith({ codec: 'vp09.00.10.08', optimizeForLatency: true })
		expect(timestamps(currentDecoder())).toEqual([66_666, 99_999])
		expect(onError).not.toHaveBeenCalled()
	})

	it('连续稳定解码超过 3000 帧不会无故 reset 破坏 GOP', () => {
		const { renderer, onError, onNeedKeyframe } = setup()
		for (let index = 0; index < 3010; index += 1) {
			renderer.handle(batch([encoded(index, index === 0)]))
			currentDecoder().decodeQueueSize = 0
		}
		expect(MockDecoder.instances).toHaveLength(1)
		expect(currentDecoder().decode).toHaveBeenCalledTimes(3010)
		expect(currentDecoder().close).not.toHaveBeenCalled()
		expect(onError).not.toHaveBeenCalled()
		expect(onNeedKeyframe).not.toHaveBeenCalled()
	})
})

describe('VideoRenderer 的错误、渲染和资源生命周期', () => {
	it('renderedFrames 只统计成功 drawImage，提交/出队输入不冒充已绘制', () => {
		const { renderer, drawImage, getContext } = setup()
		renderer.handle(batch(Array.from({ length: 12 }, (_, index) => encoded(index, index === 0))))
		const decoder = currentDecoder()
		expect(renderer.stats.renderedFrames).toBe(0)
		decoder.dequeue()
		expect(renderer.stats.renderedFrames).toBe(0)
		decoder.output(decoded() as unknown as VideoFrame)
		expect(renderer.stats.renderedFrames).toBe(1)
		drawImage.mockImplementationOnce(() => { throw new Error('绘制失败不计数') })
		decoder.output(decoded() as unknown as VideoFrame)
		expect(renderer.stats.renderedFrames).toBe(1)
		getContext.mockReturnValueOnce(null)
		decoder.output(decoded() as unknown as VideoFrame)
		expect(renderer.stats.renderedFrames).toBe(1)
		renderer.requestKeyframe()
		decoder.output(decoded() as unknown as VideoFrame)
		expect(renderer.stats.renderedFrames).toBe(1)
		renderer.handle(batch([encoded(20, true)]))
		currentDecoder().output(decoded() as unknown as VideoFrame)
		expect(renderer.stats.renderedFrames).toBe(2)
	})

	it('十二帧单批最终成功绘制十二帧，而不是把输入计数当作解码结果', () => {
		const { renderer } = setup()
		renderer.handle(batch(Array.from({ length: 12 }, (_, index) => encoded(index, index === 0))))
		const decoder = currentDecoder()
		expect(renderer.stats.renderedFrames).toBe(0)
		for (let index = 0; index < 12; index += 1) decoder.output(decoded() as unknown as VideoFrame)
		expect(decoder.decode).toHaveBeenCalledTimes(12)
		expect(renderer.stats).toEqual({ decodeQueue: 0, droppedFrames: 0, renderedFrames: 12 })
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
	})

	it('WebCodecs 能力检查也要求 EncodedVideoChunk，缺失时给出错误而不创建 decoder', () => {
		vi.stubGlobal('EncodedVideoChunk', undefined)
		expect(webCodecsSupported()).toBe(false)
		const { renderer, onError } = setup()
		renderer.handle(batch([encoded(0, true)]))
		expect(MockDecoder.instances).toHaveLength(0)
		expect(onError).toHaveBeenCalledWith(expect.stringContaining('WebCodecs'))
	})

	it('configure 失败会关闭刚创建的实例，并能在新 key 到来时恢复', () => {
		const { renderer, onError } = setup()
		MockDecoder.configureError = new Error('不支持当前 profile')
		renderer.handle(batch([encoded(0, true)]))
		const failedDecoder = currentDecoder()
		expect(failedDecoder.close).toHaveBeenCalledOnce()
		expect(renderer.stats.decodeQueue).toBe(0)
		expect(onError).toHaveBeenCalledWith('不支持当前 profile')
		MockDecoder.configureError = null
		renderer.handle(batch([encoded(1, true)]))
		expect(timestamps(currentDecoder())).toEqual([33_333])
	})

	it('同步 decode 错误会丢掉剩余失效链、关闭并请求 key', () => {
		const { renderer, onError, onNeedKeyframe } = setup()
		renderer.handle(batch([encoded(0, true)]))
		const failedDecoder = currentDecoder()
		failedDecoder.decodeQueueSize = 0
		failedDecoder.failNextDecode = new Error('损坏的码流')
		renderer.handle(batch([encoded(1), encoded(2)]))
		expect(failedDecoder.close).toHaveBeenCalledOnce()
		expect(onError).toHaveBeenCalledWith('损坏的码流')
		expect(onNeedKeyframe).toHaveBeenCalledOnce()
		expect(renderer.stats).toEqual({ decodeQueue: 0, droppedFrames: 2, renderedFrames: 0 })
		renderer.handle(batch([encoded(3)]))
		expect(MockDecoder.instances).toHaveLength(1)
		renderer.handle(batch([encoded(4, true)]))
		expect(timestamps(currentDecoder())).toEqual([133_332])
	})

	it('dequeue 泵中的 decode 异常会同时释放 staging 并等待新 key', () => {
		const { renderer, onError, onNeedKeyframe } = setup()
		renderer.handle(batch(Array.from({ length: 20 }, (_, index) => encoded(index, index === 0))))
		const decoder = currentDecoder()
		decoder.failNextDecode = new Error('后台解码失败')
		expect(() => decoder.dequeue()).not.toThrow()
		expect(decoder.close).toHaveBeenCalledOnce()
		expect(decoder.ondequeue).toBeNull()
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
		expect(onError).toHaveBeenCalledWith('后台解码失败')
		expect(onNeedKeyframe).toHaveBeenCalledOnce()
		renderer.handle(batch([encoded(30)]))
		expect(MockDecoder.instances).toHaveLength(1)
		renderer.handle(batch([encoded(31, true)]))
		expect(timestamps(currentDecoder())).toEqual([31 * 33_333])
	})

	it('decoder 没有错误回调就自行关闭时，也会在下一批安全重建', () => {
		const { renderer, onError } = setup()
		renderer.handle(batch([encoded(0, true)]))
		const oldDecoder = currentDecoder()
		oldDecoder.close()
		renderer.handle(batch([encoded(1), encoded(2, true), encoded(3)]))
		expect(currentDecoder()).not.toBe(oldDecoder)
		expect(oldDecoder.close).toHaveBeenCalledOnce()
		expect(timestamps(currentDecoder())).toEqual([66_666, 99_999])
		expect(onError).not.toHaveBeenCalled()
	})

	it('异步 decoder 错误会立即进入等待 key 并主动恢复', () => {
		const { renderer, onError, onNeedKeyframe } = setup()
		renderer.handle(batch([encoded(0, true)]))
		currentDecoder().fail()
		expect(renderer.stats.decodeQueue).toBe(0)
		expect(onError).toHaveBeenCalledWith('模拟解码失败')
		expect(onNeedKeyframe).toHaveBeenCalledOnce()
		renderer.handle(batch([encoded(1)]))
		expect(MockDecoder.instances).toHaveLength(1)
		renderer.handle(batch([encoded(2, true)]))
		expect(timestamps(currentDecoder())).toEqual([66_666])
	})

	it('切换 codec 会释放旧 staging，不让旧 codec 的余帧混入新 decoder', () => {
		const { renderer } = setup()
		renderer.handle(batch(Array.from({ length: 20 }, (_, index) => encoded(index, index === 0))))
		const oldDecoder = currentDecoder()
		const queuedDequeue = oldDecoder.ondequeue!
		renderer.handle(batch([encoded(50, true), encoded(51)], 'vp9S'))
		const replacement = currentDecoder()
		expect(oldDecoder.close).toHaveBeenCalledOnce()
		expect(oldDecoder.ondequeue).toBeNull()
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
		expect(renderer.stats.droppedFrames).toBe(20)
		queuedDequeue()
		expect(timestamps(replacement)).toEqual([50 * 33_333, 51 * 33_333])
	})

	it('requestKeyframe 会清空 staging，旧 dequeue 即使已排队也不能泵入新 decoder', () => {
		const { renderer } = setup()
		renderer.handle(batch(Array.from({ length: 20 }, (_, index) => encoded(index, index === 0))))
		const oldDecoder = currentDecoder()
		const queuedDequeue = oldDecoder.ondequeue!
		expect(renderer.stagingStats).toEqual({ frames: 14, bytes: 14 })
		renderer.requestKeyframe()
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
		expect(renderer.stats.droppedFrames).toBe(20)
		expect(oldDecoder.ondequeue).toBeNull()
		renderer.handle(batch(Array.from({ length: 10 }, (_, index) => encoded(100 + index, index === 0))))
		const replacement = currentDecoder()
		replacement.decodeQueueSize = 0
		queuedDequeue()
		expect(replacement.decode).toHaveBeenCalledTimes(MAX_DECODE_QUEUE)
		expect(renderer.stagingStats.frames).toBe(4)
		replacement.dequeue()
		expect(timestamps(replacement)).toEqual(Array.from({ length: 10 }, (_, index) => (100 + index) * 33_333))
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
	})

	it('close 会释放未提交的 staging，旧 dequeue 不会重新提交编码帧', () => {
		const { renderer } = setup()
		renderer.handle(batch(Array.from({ length: 20 }, (_, index) => encoded(index, index === 0))))
		const decoder = currentDecoder()
		const queuedDequeue = decoder.ondequeue!
		renderer.close()
		expect(renderer.stagingStats).toEqual({ frames: 0, bytes: 0 })
		expect(decoder.ondequeue).toBeNull()
		queuedDequeue()
		expect(decoder.decode).toHaveBeenCalledTimes(MAX_DECODE_QUEUE)
		expect(renderer.stats.decodeQueue).toBe(0)
	})

	it('requestKeyframe 后旧 decoder 的异步 output/error 不能绘制或关闭新 decoder', () => {
		const { renderer, drawImage, onError, onNeedKeyframe } = setup()
		renderer.handle(batch([encoded(0, true)]))
		const oldDecoder = currentDecoder()
		renderer.requestKeyframe()
		renderer.handle(batch([encoded(1, true)]))
		const replacement = currentDecoder()
		const staleFrame = decoded()
		oldDecoder.output(staleFrame as unknown as VideoFrame)
		oldDecoder.fail('旧 decoder 的迟到报错')
		expect(staleFrame.close).toHaveBeenCalledOnce()
		expect(drawImage).not.toHaveBeenCalled()
		expect(onError).not.toHaveBeenCalled()
		expect(onNeedKeyframe).not.toHaveBeenCalled()
		expect(replacement.close).not.toHaveBeenCalled()
		expect(replacement.state).toBe('configured')
		const freshFrame = decoded()
		replacement.output(freshFrame as unknown as VideoFrame)
		expect(drawImage).toHaveBeenCalledWith(freshFrame, 0, 0)
		expect(freshFrame.close).toHaveBeenCalledOnce()
	})

	it('size 即使首帧尺寸与 canvas 相同也会更新，并只在变化时通知', () => {
		const { renderer, onSize, drawImage } = setup(640, 480)
		renderer.handle(batch([encoded(0, true)]))
		const firstFrame = decoded()
		currentDecoder().output(firstFrame as unknown as VideoFrame)
		expect(renderer.size).toEqual({ width: 640, height: 480 })
		expect(onSize).toHaveBeenCalledExactlyOnceWith(640, 480)
		const sameFrame = decoded()
		currentDecoder().output(sameFrame as unknown as VideoFrame)
		expect(onSize).toHaveBeenCalledOnce()
		expect(drawImage).toHaveBeenCalledTimes(2)
		expect(firstFrame.close).toHaveBeenCalledOnce()
		expect(sameFrame.close).toHaveBeenCalledOnce()
	})

	it('onSize 回调同步断开时不会再画旧帧，但仍释放 VideoFrame', () => {
		const { renderer, onSize, drawImage } = setup()
		onSize.mockImplementationOnce(() => renderer.close())
		renderer.handle(batch([encoded(0, true)]))
		const videoFrame = decoded()
		currentDecoder().output(videoFrame as unknown as VideoFrame)
		expect(currentDecoder().close).toHaveBeenCalledOnce()
		expect(drawImage).not.toHaveBeenCalled()
		expect(videoFrame.close).toHaveBeenCalledOnce()
	})

	it('拿不到 canvas context 时也会释放 VideoFrame', () => {
		const { renderer, getContext, onError } = setup()
		getContext.mockReturnValueOnce(null)
		renderer.handle(batch([encoded(0, true)]))
		const videoFrame = decoded()
		currentDecoder().output(videoFrame as unknown as VideoFrame)
		expect(videoFrame.close).toHaveBeenCalledOnce()
		expect(onError).not.toHaveBeenCalled()
	})

	it('绘制异常也会关闭 VideoFrame，错误交给 onError 而不是逃出 output 回调', () => {
		const { renderer, drawImage, onError } = setup()
		renderer.handle(batch([encoded(0, true)]))
		drawImage.mockImplementationOnce(() => { throw new Error('模拟 canvas 绘制失败') })
		const videoFrame = decoded()
		expect(() => currentDecoder().output(videoFrame as unknown as VideoFrame)).not.toThrow()
		expect(videoFrame.close).toHaveBeenCalledOnce()
		expect(onError).toHaveBeenCalledWith('模拟 canvas 绘制失败')
	})

	it('close 幂等并阻止后续 handle、刷新和旧回调占用资源', () => {
		const { renderer, drawImage, onError, onNeedKeyframe } = setup()
		renderer.handle(batch([encoded(0, true)]))
		const decoder = currentDecoder()
		renderer.close()
		renderer.close()
		renderer.requestKeyframe()
		renderer.handle(batch([encoded(1, true)]))
		const staleFrame = decoded()
		decoder.output(staleFrame as unknown as VideoFrame)
		decoder.fail('已断开')
		expect(decoder.close).toHaveBeenCalledOnce()
		expect(MockDecoder.instances).toHaveLength(1)
		expect(renderer.stats.decodeQueue).toBe(0)
		expect(staleFrame.close).toHaveBeenCalledOnce()
		expect(drawImage).not.toHaveBeenCalled()
		expect(onError).not.toHaveBeenCalled()
		expect(onNeedKeyframe).not.toHaveBeenCalled()
	})
})
