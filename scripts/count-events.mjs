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

const ev = {}
const detail = []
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
		let k = p.message || '?'
		if (k === 'rdv msg') k += ':' + (p.type || '?')
		ev[k] = (ev[k] || 0) + 1
		if (k !== 'rdv msg' && !k.startsWith('rdv msg:') && k !== 'ignored rendezvous message') {
			detail.push(k + ' ' + JSON.stringify(p))
		}
	}
}
for (const [k, v] of Object.entries(ev).sort((a, b) => b[1] - a[1])) {
	console.log(String(v).padStart(5), k)
}
if (process.argv[3] === '-v') {
	console.log('--- detail ---')
	for (const line of detail) console.log(line)
}
