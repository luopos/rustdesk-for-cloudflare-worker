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

console.log('objects:', objs.length)

const ev = {}
const rdv = []
const all = []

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
		try {
			const p = JSON.parse(s)
			const k = p.event || p.message || '?'
			ev[k] = (ev[k] || 0) + 1
			all.push(p)
			if (k === 'rdv msg') rdv.push(p)
		} catch {
			ev['raw'] = (ev['raw'] || 0) + 1
		}
	}
}

console.log('events:', JSON.stringify(ev, null, 2))
console.log('rdv count:', rdv.length)
for (const s of rdv.slice(0, 8)) console.log(JSON.stringify(s))
console.log('--- last 5 events ---')
for (const s of all.slice(-5)) console.log(JSON.stringify(s))
