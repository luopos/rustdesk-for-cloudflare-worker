// 本地 UI 验证：真实页面和 main.ts，模拟设备，不连接或控制任何真实机器。
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
const root = new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
// 页面内探针：把收到的鼠标帧打到页面上，`?selftest=1` 时跑合成触摸用例。
const probe = readFileSync(new URL('./webclient-ui-probe.js', import.meta.url), 'utf8')
const port = Number(process.env.UI_SMOKE_PORT || 8799)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('UI_SMOKE_PORT must be an integer from 1024 to 65535')
const origin = `http://127.0.0.1:${port}`
const pageResult = await build({ entryPoints: [root + 'src/webclient-page.ts'], bundle: true, write: false, platform: 'node', format: 'cjs' })
const mod = { exports: {} }
new Function('module', 'exports', pageResult.outputFiles[0].text)(mod, mod.exports)
const sessionStub = `
import * as m from '../message';
const info=m.PeerInfo.create({hostname:'本地模拟设备（非真机）',platform:'Windows',sasEnabled:true,currentDisplay:0,
 displays:[{width:1920,height:1080,online:true,originalResolution:{width:1920,height:1080}},{x:1920,width:1280,height:720,online:true}],
 resolutions:{resolutions:[{width:1280,height:720},{width:1600,height:900},{width:1920,height:1080}]}});
const conn=globalThis.__uiSmokeDevice={get info(){return info},frames:{}};
export const MouseKind={MOVE:0,DOWN:1,UP:2,WHEEL:3};export const MouseButton={LEFT:1,RIGHT:2,WHEEL_UP:4,WHEEL_DOWN:8};
export class WebSession{
 constructor(o,e){this.o=o;this.e=e;this.remoteSize={width:1920,height:1080}}
 async connect(){this.e.onStatus('login','模拟认证');this.e.onPeerInfo(info);this.e.onTransport?.({path:'模拟 WebRTC · 非真实连接'});this.e.onStatus('connected','模拟连接成功')}
 close(){} mouse(kind,x,y,button,mods){ (conn.frames.mouse ||= []).push([kind, Math.round(x), Math.round(y), button|0, mods ? mods.length : 0]) } wheel(x,y,delta){ (conn.frames.wheel ||= []).push([Math.round(x), Math.round(y), delta]) } key(ev){ (conn.frames.key ||= []).push([ev.union?.oneofKind, ev.union?.seq ?? ev.union?.chr ?? ev.union?.controlKey ?? 0, ev.mode, ev.down, ev.press]) }
 shortcut(id){conn.frames.shortcut=id;this.e.onNotice?.('模拟收到快捷键：'+id)}
 changeResolution(w,h){conn.frames.resolution=[w,h];Object.assign(info.displays[info.currentDisplay],{width:w,height:h});this.remoteSize={width:w,height:h};this.e.onPeerInfo(info);this.e.onNotice?.('模拟确认分辨率：'+w+'×'+h)}
 switchDisplay(n){conn.frames.display=n;info.currentDisplay=n;this.e.onPeerInfo(info);this.e.onNotice?.('模拟切换显示器 '+(n+1))}
 setQuality(q,f){conn.frames.quality=[q,f];this.e.onNotice?.('模拟画质 '+q+' / '+f+' FPS')} refreshVideo(){}
}`
const appResult = await build({
 entryPoints: [root + 'src/webclient/main.ts'], bundle: true, write: false, format: 'esm',
 plugins: [{ name: 'local-ui-device', setup(b) {
  b.onResolve({ filter: /^\.\/session$/ }, () => ({ path: root + 'src/webclient/session.ts', namespace: 'ui-stub' }))
  b.onLoad({ filter: /.*/, namespace: 'ui-stub' }, () => ({ contents: sessionStub, loader: 'ts', resolveDir: root + 'src/webclient' }))
 } }],
})
const js = appResult.outputFiles[0].text
const server = http.createServer((req,res) => {
 res.setHeader('Cache-Control','no-store')
 const path = req.url.split('?')[0]
 if (path === '/client/app.js') {res.setHeader('Content-Type','text/javascript');res.end(js);return}
 if (path === '/client/selftest.js') {res.setHeader('Content-Type','text/javascript');res.end(probe);return}
 if (path === '/client') {res.setHeader('Content-Type','text/html');res.end(mod.exports.renderWebClient({host:'本地 UI 验证',origin,version:'ui-smoke',serverKey:'test-public-key'}).replace('</body>','<script src="/client/selftest.js"></script></body>'));return}
 const peer={id:'test-row',peerId:'123456789',alias:'本地模拟设备（非真机）',groupName:'测试',tags:[],hasPassword:false,online:true,favorite:false};
 const bodies={ '/api/auth/me':{user:{id:'test-user',username:'ui-test',displayName:'本地测试'}},'/api/servers':{servers:[]},'/api/peers':{peers:[peer]},'/api/online':{known:[peer.peerId],peers:[{id:peer.peerId}]}}
 if (bodies[path]) {res.setHeader('Content-Type','application/json');res.end(JSON.stringify(bodies[path]));return}
 res.writeHead(404);res.end('Not found')
})
server.listen(port,'127.0.0.1',()=>console.log(`UI smoke ready ${origin}/client — 模拟设备，无真实远控`))
