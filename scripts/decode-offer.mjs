import fs from 'node:fs'

const file = process.argv[2]
const txt = fs.readFileSync(file, 'utf8')

let depth = 0
let start = -1
let inStr = false
let esc = false
const objs = []

for (let i = 0; i < txt.length; i++) {
	const c = txt[i]
	if (inStr) {
		if (esc) esc = false
		else if (c === '\\') esc = true
		else if (c === '"') inStr = false
		continue
	}
	if (c === '"') {
		inStr = true
		continue
	}
	if (c === '{') {
		if (depth === 0) start = i
		depth++
	} else if (c === '}') {
		depth--
		if (depth === 0 && start >= 0) {
			objs.push(txt.slice(start, i + 1))
			start = -1
		}
	}
}

const seen = new Set()
for (const o of objs) {
	let j
	try {
		j = JSON.parse(o)
	} catch {
		continue
	}
	for (const l of j.logs || []) {
		let m = l.message
		let s = Array.isArray(m) ? m[0] : m
		if (typeof s !== 'string') s = JSON.stringify(s)
		let p
		try {
			p = JSON.parse(s)
		} catch {
			continue
		}
		if (p.message !== 'rdv msg') continue
		if (p.type !== 'punchHoleRequest') continue
		const hex = p.hex.replace(/\s+/g, '')
		if (seen.has(hex.slice(0, 64))) continue
		seen.add(hex.slice(0, 64))

		// walk protobuf top level to find field 12 (tag 0x62)
		const buf = Buffer.from(hex, 'hex')
		let i = 0
		while (i < buf.length) {
			const tag = buf[i]
			const field = tag >> 3
			const wire = tag & 7
			i++
			if (wire === 0) {
				while (i < buf.length && (buf[i++] & 0x80) !== 0) {}
				continue
			}
			if (wire !== 2) break
			let len = 0
			let shift = 0
			while (true) {
				const b = buf[i++]
				len |= (b & 0x7f) << shift
				if ((b & 0x80) === 0) break
				shift += 7
			}
			if (field === 12) {
				const val = buf.subarray(i, i + len).toString('utf8')
				console.log('=== offer (field 12), len', len, '===')
				console.log('prefix:', val.slice(0, 30))
				const b64 = val.replace(/^webrtc:\/\//, '')
				const json = Buffer.from(b64, 'base64').toString('utf8')
				const parsed = JSON.parse(json)
				console.log('keys:', Object.keys(parsed))
				console.log('type:', parsed.type, ' ice_policy:', parsed.ice_policy)
				console.log('--- SDP ---')
				console.log(parsed.sdp)
				console.log('--- end ---')
			}
			i += len
		}
	}
}
