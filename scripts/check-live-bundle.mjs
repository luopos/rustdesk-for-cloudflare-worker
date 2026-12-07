/**
 * 核对线上 bundle 里到底有没有这几段文案。
 *
 * esbuild 会把非 ASCII 转义成大写 \uXXXX、把部分 ASCII 转成 \xNN，
 * 所以先整体还原再搜，别拿转义形式拼字符串去比对。
 *
 * 用法：node scripts/check-live-bundle.mjs [域名]
 * 也可以设 RD_ORIGIN，例如 RD_ORIGIN=https://rust.example.com
 */
const targets = ['浏览器未提供 WebRTC', '微信内置浏览器', '换 Chrome/Edge', '路径待确认', 'P2P直连']

const ORIGIN = (process.env.RD_ORIGIN
	|| (process.argv[2] ? `https://${process.argv[2]}` : 'https://rust.example.com')).replace(/\/+$/, '')

const raw = await (await fetch(`${ORIGIN}/client/app.js`, { cache: 'no-store' })).text()
const decoded = raw
	.replace(/\\u([\dA-Fa-f]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
	.replace(/\\x([\dA-Fa-f]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))

for (const target of targets) {
	console.log(target, decoded.includes(target))
}
console.log('bytes', raw.length)
