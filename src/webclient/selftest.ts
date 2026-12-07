/**
 * 自检页：`/client/selftest`
 *
 * 没有真实设备密码时，怎么验证「解码 + 渲染」这条链是通的？
 * 自己在浏览器里编一段 VP8，再喂给 `VideoRenderer` 解回来 ——
 * `VideoEncoder` 和 `VideoDecoder` 是同一套 WebCodecs，跑通了说明
 * codec 串、chunk 类型、canvas 绘制、尺寸回调都没问题。
 *
 * 验不到的是 RustDesk 那边的码流细节（profile、空间分层、关键帧节奏），
 * 那只能拿真机试。这里至少把「代码路径」和「浏览器能力」分开：
 * 出问题时能立刻判断是环境不支持还是我们的实现错了。
 */
import * as message from '../message'
import { VideoRenderer, webCodecsSupported } from './video'

const WIDTH = 320
const HEIGHT = 240
const FRAME_COUNT = 12

interface Report {
	webCodecs: boolean
	encoder: boolean
	decoder: boolean
	decodedFrames: number
	canvasSize: string
	sampled: string
	/** 超过解码队列上限的整批帧是否全部喂完（暂存清零）。 */
	batchDrained: boolean
	/** 该批实际绘制到画布的帧数，应等于投递帧数。 */
	batchRendered: number
	/** 批量投递后画布中心颜色，应接近末帧的色相。 */
	lastFrameColor: string
	ok: boolean
	notes: string[]
}

const report: Report = {
	webCodecs: false,
	encoder: false,
	decoder: false,
	decodedFrames: 0,
	canvasSize: '-',
	sampled: '-',
	batchDrained: false,
	batchRendered: 0,
	lastFrameColor: '-',
	ok: false,
	notes: [],
}

/** 取画布中心像素的 RGB；批量投递后用它确认画面真的更新到末帧。 */
function sampleHue(canvas: HTMLCanvasElement): string {
	try {
		const context = canvas.getContext('2d')
		const sample = context?.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data
		if (!sample) return '-'
		return `${sample[0]},${sample[1]},${sample[2]}`
	} catch {
		return '-'
	}
}

function paintResult(): void {
	const box = document.getElementById('result')
	if (!box) {
		return
	}
	box.textContent = JSON.stringify(report, null, 2)
	box.className = report.ok ? 'ok' : 'bad'
	document.title = report.ok ? 'selftest PASS' : 'selftest FAIL'
}

/** 画一帧有明显颜色的图，方便解码后采样校验。`hueBase` 让两批帧颜色可分。 */
function drawFrame(context: CanvasRenderingContext2D, index: number, hueBase = 0): void {
	const hue = (hueBase + index * 30) % 360
	context.fillStyle = `hsl(${hue} 80% 50%)`
	context.fillRect(0, 0, WIDTH, HEIGHT)
	context.fillStyle = '#000'
	context.fillRect(8, 8, 60, 40)
}

async function encodeVp8(hueBase = 0): Promise<message.EncodedVideoFrame[]> {
	const canvas = document.createElement('canvas')
	canvas.width = WIDTH
	canvas.height = HEIGHT
	const context = canvas.getContext('2d')
	if (!context) {
		throw new Error('拿不到 2d context')
	}

	const frames: message.EncodedVideoFrame[] = []
	const encoder = new VideoEncoder({
		output: (chunk) => {
			const data = new Uint8Array(chunk.byteLength)
			chunk.copyTo(data)
			frames.push(message.EncodedVideoFrame.create({
				data,
				key: chunk.type === 'key',
				pts: BigInt(chunk.timestamp),
			}))
		},
		error: (error) => {
			report.notes.push(`encoder: ${error.message}`)
		},
	})
	encoder.configure({
		codec: 'vp8',
		width: WIDTH,
		height: HEIGHT,
		bitrate: 800_000,
		framerate: 30,
	})

	for (let index = 0; index < FRAME_COUNT; index += 1) {
		drawFrame(context, index, hueBase)
		const frame = new VideoFrame(canvas, { timestamp: index * 33_333 })
		encoder.encode(frame, { keyFrame: index === 0 })
		frame.close()
	}
	await encoder.flush()
	encoder.close()
	report.encoder = frames.length > 0
	report.notes.push(`编码出 ${frames.length} 帧，关键帧 ${frames.filter((f) => f.key).length} 个`)
	return frames
}

async function run(): Promise<void> {
	report.webCodecs = webCodecsSupported()
	if (!report.webCodecs) {
		report.notes.push('浏览器没有 WebCodecs')
		paintResult()
		return
	}

	const canvas = document.getElementById('screen') as HTMLCanvasElement | null
	if (!canvas) {
		report.notes.push('页面缺少 #screen')
		paintResult()
		return
	}

	let decoded = 0
	const renderer = new VideoRenderer(
		canvas,
		(width, height) => {
			report.canvasSize = `${width}x${height}`
		},
		(reason) => {
			report.notes.push(`renderer: ${reason}`)
		},
	)

	const frames = await encodeVp8()
	// 每帧单独包成一条 VideoFrame，模拟 RustDesk 一条消息一帧的样子。
	for (const frame of frames) {
		renderer.handle(message.VideoFrame.create({
			union: {
				oneofKind: 'vp8S',
				vp8S: message.EncodedVideoFrames.create({ frames: [frame] }),
			},
		}))
		decoded += 1
		// 给解码器一点时间把帧吐出来。
		await new Promise((resolve) => setTimeout(resolve, 30))
	}
	// 等最后一帧渲染完。
	await new Promise((resolve) => setTimeout(resolve, 400))
	// 第二批：整段一次投递，条数超过解码队列上限，验证有界暂存能把整条
	// 依赖链喂完，而不是从中间丢帧后一直等关键帧。画布最终应停在末帧颜色。
	const batch = await encodeVp8(120)
	const before = renderer.stagingStats
	const renderedBefore = renderer.stats.renderedFrames
	renderer.handle(message.VideoFrame.create({
		union: {
			oneofKind: 'vp8S',
			vp8S: message.EncodedVideoFrames.create({ frames: batch }),
		},
	}))
	report.notes.push(`批量 ${batch.length} 帧投递，暂存 ${before.frames} → ${renderer.stagingStats.frames}`)
	await new Promise((resolve) => setTimeout(resolve, 600))
	const drainWait = Date.now()
	while (renderer.stagingStats.frames > 0 && Date.now() - drainWait < 3000) {
		await new Promise((resolve) => setTimeout(resolve, 50))
	}
	report.notes.push(`批量解码后暂存 ${renderer.stagingStats.frames} 帧`)
	report.batchDrained = renderer.stagingStats.frames === 0
	report.batchRendered = renderer.stats.renderedFrames - renderedBefore
	report.notes.push(`批量实际绘制 ${report.batchRendered}/${batch.length} 帧`)
	report.lastFrameColor = sampleHue(canvas)
	renderer.close()

	report.decoder = decoded > 0
	report.decodedFrames = decoded
	report.canvasSize = `${canvas.width}x${canvas.height}`

	try {
		const context = canvas.getContext('2d')
		const sample = context?.getImageData(16, 16, 1, 1).data
		if (sample) {
			report.sampled = `rgba(${sample[0]},${sample[1]},${sample[2]},${sample[3]})`
			// 黑色方块区域，只要不是全 0（透明/未绘制）就说明真的画上去了。
			const painted = sample[3] === 255
			// 批量投递的末帧色相是 90°（绿），和第一批的紫红不同：只有真的
			// 把整条依赖链解完，画布中心才会从紫红变成绿色。
			const center = report.lastFrameColor === '-' ? null : report.lastFrameColor.split(',').map(Number)
			const advanced = !!center && center[1] > 100 && center[1] > center[2]
			report.ok = painted && canvas.width === WIDTH && canvas.height === HEIGHT
				&& report.batchDrained && report.batchRendered === batch.length && advanced
			if (!painted) {
				report.notes.push('画布采样是空的，可能没渲染')
			}
			if (report.batchRendered !== batch.length) {
				report.notes.push(`批量只绘制了 ${report.batchRendered}/${batch.length} 帧，依赖链有缺口`)
			}
			if (!report.batchDrained) {
				report.notes.push('批量投递后暂存没有排空，解码泵可能卡住')
			}
			if (!advanced) {
				report.notes.push('批量投递后画面没有推进到末帧')
			}
		}
	} catch (error) {
		report.notes.push(`采样失败: ${error instanceof Error ? error.message : String(error)}`)
	}

	paintResult()
}

void run()
