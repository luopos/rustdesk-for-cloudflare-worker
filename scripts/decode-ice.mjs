import fs from 'node:fs'

const txt = fs.readFileSync(process.argv[2], 'utf8')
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

function readVarint(buf, i) {
	let value = 0
	let shift = 0
	while (true) {
		const b = buf[i++]
		value |= (b & 0x7f) << shift
		if ((b & 0x80) === 0) break
		shift += 7
	}
	return [value, i]
}

function parseFields(buf) {
	const out = {}
	let i = 0
	while (i < buf.length) {
		let tag
		;[tag, i] = readVarint(buf, i)
		const field = tag >> 3
		const wire = tag & 7
		if (wire === 2) {
			let len
			;[len, i] = readVarint(buf, i)
			out[field] = buf.subarray(i, i + len)
			i += len
		} else if (wire === 0) {
			let value
			;[value, i] = readVarint(buf, i)
			out[field] = value
		} else {
			break
		}
	}
	return out
}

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
		if (p.message !== 'rdv msg' || p.type !== 'iceCandidate') continue
		const buf = Buffer.from(p.hex.replace(/\s+/g, ''), 'hex')
		const envelope = parseFields(buf)
		const inner = envelope[29]
		if (!inner) {
			console.log('no field 29', p.hex.slice(0, 60))
			continue
		}
		const ice = parseFields(inner)
		const id = ice[1] ? ice[1].toString('utf8') : ''
		const addrLen = ice[2] ? ice[2].length : 0
		const sessionKey = ice[3] ? ice[3].toString('utf8') : ''
		const candidate = ice[4] ? ice[4].toString('utf8') : ''
		const dir = addrLen > 0 ? 'answerer->controller' : 'controller->answerer'
		console.log(`${dir.padEnd(22)} addr=${String(addrLen).padEnd(3)} id=${id.padEnd(12)} key=${sessionKey.slice(0, 18)} cand=${candidate}`)
	}
}
