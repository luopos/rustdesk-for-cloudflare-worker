/**
 * 网页客户端的外壳页面。
 *
 * 页面本身只有骨架和样式，逻辑全在 `/client/app.js`（由 `npm run webclient`
 * 从 `src/webclient/*` 打出来的单文件 bundle）。
 *
 * 页头会注入一条 `<meta name="rd-server-key">`：Key 由服务端从签名私钥派生，
 * 是客户端四个 Key 来源里最低的一档，用来保证「账号里没存服务器配置」的
 * 新账号也能直接连。
 *
 * 这里返回的是模板字符串，所以 HTML/CSS 里不能出现反引号和 `${`——
 * 只有下面故意写的 `${host}` 这类插值例外。
 */

export interface WebClientPageOptions {
	host: string
	origin: string
	/** bundle 的内容指纹，用来破缓存。 */
	version: string
	/**
	 * hbbs 的 Ed25519 公钥（base64），由服务端从签名私钥派生后注入。
	 *
	 * 客户端按 `?key=` > 账号里的服务器配置 > 本 meta > localStorage 的顺序取值。
	 * 有它兜底，账号里一条「服务器配置」都没存时网页客户端也能连。
	 */
	serverKey: string
	/** 隔离模式禁止 URL/localStorage 的旧 Key 覆盖当前登录账号。 */
	accountIsolation?: boolean
}

/** 属性值转义：Key 是 base64，但 HTML 里拼属性就按 HTML 的规矩来，别赌字符集。 */
function escapeHtmlAttribute(value: string): string {
	// 调用方还没同步传 Key 时（`src/index.ts` 的收尾改动），别让整页渲染直接炸：
	// meta 留空，客户端继续按 `?key=` → 账号配置 → localStorage 兜底。
	const text = typeof value === 'string' ? value : ''
	return text
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
}

export function renderWebClient(options: WebClientPageOptions): string {
	const { host, origin, version, serverKey } = options
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="rd-server-key" content="${escapeHtmlAttribute(serverKey)}">
<meta name="rd-account-isolation" content="${options.accountIsolation ? '1' : '0'}">
<title>网页客户端 · ${host}</title>
<style>
:root {
	color-scheme: dark;
	--bg: #14161a;
	--panel: #1d2027;
	--border: #2c313b;
	--text: #e6e9ef;
	--muted: #8b94a5;
	--accent: #3b82f6;
	--danger: #ef4444;
}
* { box-sizing: border-box; }
/* 有些容器自己设了 display:flex/grid，会盖掉 UA 的 [hidden]，统一压回去。 */
[hidden] { display: none !important; }
html, body { margin: 0; height: 100%; }
body {
	background: var(--bg);
	color: var(--text);
	font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
		"Hiragino Sans GB", "Microsoft YaHei", sans-serif;
	-webkit-font-smoothing: antialiased;
}
button { font: inherit; cursor: pointer; }
input {
	width: 100%;
	padding: 7px 10px;
	border-radius: 8px;
	border: 1px solid var(--border);
	background: #12141a;
	color: var(--text);
	font: inherit;
	outline: none;
}
input:focus { border-color: var(--accent); }
a { color: var(--accent); }

.btn {
	border: 1px solid var(--border);
	background: #262b34;
	color: var(--text);
	border-radius: 8px;
	padding: 8px 14px;
	transition: border-color .15s, background .15s;
}
.btn:hover:not(:disabled) { background: #2f3540; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
.btn.primary:hover:not(:disabled) { filter: brightness(1.08); }
.btn.ghost { background: transparent; }
.btn.sm { padding: 5px 11px; font-size: 12.5px; border-radius: 7px; }
.btn:disabled { opacity: .5; cursor: not-allowed; }
/* 登录闸门里的按钮是 <a>，样式要和按钮一致。 */
a.btn { display: inline-block; text-decoration: none; line-height: 1.5; }

/* --- 未登录闸门 --- */
#login-gate { height: 100%; display: grid; place-items: center; padding: 24px; }
.gate-card {
	width: 100%; max-width: 380px;
	background: var(--panel); border: 1px solid var(--border);
	border-radius: 14px; padding: 26px;
}
.gate-card h1 { font-size: 17px; margin: 0 0 6px; }
.gate-card p { margin: 0 0 20px; color: var(--muted); font-size: 13px; }
#gate-note { color: var(--danger); }
#login-gate a.btn { display: block; text-align: center; }

/* --- 主界面：左侧设备列表 + 右侧画面 --- */
#app { height: 100%; display: flex; flex-direction: column; }
#layout { flex: 1; min-height: 0; display: flex; }
/* 连接成功后切到紧凑模式：只收起左侧设备栏和顶部控制条，画面区占满。
   页脚保留状态、断开和展开入口，否则收起后就没法自己恢复了。 */
#app.compact #sidebar,
#app.compact #remote-controls { display: none; }

#sidebar {
	width: 264px; flex: none;
	display: flex; flex-direction: column; min-height: 0;
	background: var(--panel); border-right: 1px solid var(--border);
}
.side-head {
	display: flex; align-items: center; gap: 10px;
	padding: 11px 12px; border-bottom: 1px solid var(--border);
}
.side-head .who { min-width: 0; flex: 1; }
.side-head .who b {
	display: block; font-size: 13.5px; font-weight: 600;
	overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.side-head .who span {
	display: block; color: var(--muted); font-size: 11.5px;
	overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.link {
	background: none; border: 0; padding: 0;
	color: var(--muted); font-size: 12.5px;
}
.link:hover { color: var(--text); }

.side-search { padding: 9px 12px; border-bottom: 1px solid var(--border); }
.side-search input { font-size: 13px; }

#peer-list { flex: 1; min-height: 0; overflow-y: auto; padding: 6px; }
#peer-list .empty {
	padding: 28px 10px; text-align: center;
	color: var(--muted); font-size: 12.5px; line-height: 1.7;
}
.peer-row {
	display: flex; align-items: center; gap: 8px;
	width: 100%; padding: 7px 8px; margin-bottom: 2px;
	text-align: left;
	background: transparent; color: var(--text);
	border: 1px solid transparent; border-radius: 8px;
}
.peer-row:hover { background: #ffffff0d; }
.peer-row.active { background: rgba(59, 130, 246, .14); border-color: rgba(59, 130, 246, .45); }
.peer-row .dot {
	width: 7px; height: 7px; border-radius: 50%; flex: none;
	background: #4b5563;
}
.peer-row .dot.on { background: #22c55e; box-shadow: 0 0 0 2px rgba(34, 197, 94, .16); }
.peer-row .main { flex: 1; min-width: 0; }
.peer-row .title {
	display: block; font-size: 13px;
	overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.peer-row .sub {
	display: block; color: var(--muted); font-size: 11px;
	overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.peer-row .mark {
	flex: none; padding: 0 5px; border-radius: 5px;
	border: 1px solid var(--border); color: var(--muted);
	font-size: 10.5px; line-height: 1.6;
}
.peer-row .mark.fav { color: #d29922; border-color: rgba(210, 153, 34, .3); background: rgba(210, 153, 34, .1); }
/* 「已发现」分组标题：在线但还没进地址簿的设备。 */
.section-head {
	padding: 12px 8px 4px;
	color: var(--muted); font-size: 11px; letter-spacing: .3px;
}
.peer-row.discovered { cursor: pointer; }
.peer-row.discovered .title { color: #b6bdcb; }
.peer-row .join {
	flex: none; padding: 1px 7px; border-radius: 6px;
	border: 1px solid var(--border); background: transparent;
	color: var(--muted); font-size: 10.5px; line-height: 1.7; cursor: pointer;
}
.peer-row .join:hover { color: var(--text); border-color: #4b5563; background: #ffffff0d; }

#credential-row {
	display: grid; gap: 8px;
	padding: 10px 12px;
	border-top: 1px solid var(--border);
	background: #171a20;
}
#credential-row .cap {
	color: var(--muted); font-size: 12px;
	overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
#credential-row .actions { display: flex; gap: 8px; }
#credential-row .actions .btn { flex: 1; }

#manual { border-top: 1px solid var(--border); padding: 4px 12px 12px; }
#manual summary {
	list-style: none; cursor: pointer; padding: 6px 0;
	color: var(--muted); font-size: 12.5px;
}
#manual summary::-webkit-details-marker { display: none; }
#manual summary::before { content: "+"; display: inline-block; width: 12px; }
#manual[open] summary::before { content: "−"; }
#manual .body { display: grid; gap: 8px; margin-top: 2px; }

#remote-controls { margin: 0; padding: 9px 12px; border-bottom: 1px solid var(--border); }
#remote-controls:disabled { opacity: .5; }
#remote-controls legend { color: var(--muted); font-size: 11px; padding: 0 5px; }
.control-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.control-line + .control-line { margin-top: 8px; }
.control-line label { display: flex; align-items: center; gap: 5px; font-size: 12px; color: var(--muted); }
.control-line select { min-width: 90px; max-width: 220px; background: #12141a; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 5px; font: inherit; }
#control-note { margin-top: 6px; font-size: 11px; color: var(--muted); min-height: 18px; }
#shortcut option:disabled { color: #8b94a5; }
#shortcut-note { margin-top: 6px; font-size: 12px; color: #fbbf24; white-space: pre-line; }
/* 通道文字要能自己说明为什么没直连，光靠 hover 的 title 用户看不到。 */
#transport { color: #93c5fd; font-size: 11px; max-width: 46vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#transport.fallback { color: #fbbf24; }
#stage.actual { overflow: auto; align-items: flex-start; justify-content: flex-start; }
#stage.actual #screen, #stage.actual #cursor { max-width: none; max-height: none; }
@media (max-width: 760px) { #sidebar { width: 190px; } .control-line select { max-width: 140px; } footer { flex-wrap: wrap; } }

/* --- 右侧画面 --- */
#screen-panel { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
#stage {
	position: relative; flex: 1; min-height: 0; overflow: hidden;
	display: flex; align-items: center; justify-content: center;
	background: #000;
	/* 让画面能用容器单位限制尺寸：canvas 的百分比 max-* 在自动高度的父级里
	   会退化成 none，撑破布局；cqw/cqh 是确定的。 */
	container-type: size;
}
#banner {
	position: absolute; left: 0; right: 0; top: 0; z-index: 2;
	padding: 8px 14px;
	background: rgba(239, 68, 68, .16);
	border-bottom: 1px solid rgba(239, 68, 68, .4);
	color: #fca5a5; font-size: 13px; white-space: pre-wrap;
	/* 横幅压在画面上，别把点击吃掉。 */
	pointer-events: none;
}
#stage-hint {
	position: absolute; inset: 0; z-index: 1;
	display: flex; align-items: center; justify-content: center;
	padding: 24px; text-align: center;
	color: var(--muted); font-size: 13px;
	pointer-events: none;
}
#frame { position: relative; line-height: 0; }
#screen, #cursor { display: block; max-width: 100cqw; max-height: 100cqh; }
#screen { touch-action: none; user-select: none; -webkit-user-select: none; }
#screen:focus { outline: none; }
/* 手机软键盘的输入锚点：必须真实可聚焦，不能用 display:none / visibility:hidden /
   readonly / tabindex=-1，否则 iOS Safari 不会弹键盘。1px + opacity:0 + 16px 字号
   （16px 避免 iOS 聚焦时自动缩放页面）是移动端通用的做法。位置留在 #stage 里，
   不放进会被紧凑模式隐藏的 #sidebar。 */
#remote-text { position: absolute; left: 0; top: 0; width: 1px; height: 1px; opacity: 0; border: 0; padding: 0; margin: 0; font-size: 16px; pointer-events: none; }
#touch-pointer { position: absolute; width: 24px; height: 30px; z-index: 1; pointer-events: none; transform: translate(-1px, -1px); filter: drop-shadow(0 1px 2px #0008); }
#touch-pointer svg { display: block; width: 100%; height: 100%; }
/* 参照原生 floating_mouse.dart：半透明分体鼠标、中央滚轮及底部圆弧移动区。
   本体保持窄腰比例，按区放大、变蓝；工具键独立，不再盖一整条文字面板。 */
#touch-controls { position: absolute; right: max(16px, env(safe-area-inset-right)); bottom: max(16px, env(safe-area-inset-bottom)); z-index: 3; width: 132px; touch-action: manipulation; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; filter: drop-shadow(0 2px 5px #0005); }
.touch-tools { display: flex; margin-bottom: 8px; }
#touch-controls button { display: grid; place-items: center; border: 0; padding: 0; color: #fff; background: rgba(128, 128, 128, .7); -webkit-tap-highlight-color: transparent; transition: background .12s, transform .12s; }
#touch-controls button:focus-visible, #touch-move:focus-visible { outline: 2px solid #fff; outline-offset: 3px; }
.touch-tools button { width: 44px; height: 44px; border-radius: 50%; background: rgba(45, 48, 54, .65) !important; }
#touch-controls svg { width: 22px; height: 22px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.touch-mouse { position: relative; width: 132px; height: 198px; }
#touch-left, #touch-right { position: absolute; top: 0; width: 45px; height: 90px; }
#touch-left { left: 0; border-radius: 36px 0 0 0; transform-origin: bottom right; }
#touch-right { right: 0; border-radius: 0 36px 0 0; transform-origin: bottom left; }
.touch-key-mark { width: 4px; height: 24px; border-radius: 3px; background: #ffffff80; }
.touch-wheel { position: absolute; top: -3px; left: 46px; width: 40px; height: 110px; z-index: 2; display: flex; flex-direction: column; border-radius: 20px 20px 26px 26px; background: rgba(100, 100, 100, .7); }
#touch-controls .touch-wheel button { width: 40px; min-height: 44px; flex: 1; background: transparent; border-radius: 20px; }
.touch-wheel-grip { height: 18px; flex: none; margin: 0 10px; background: repeating-linear-gradient(to bottom, #ffffff99 0 2px, transparent 2px 6px); }
#touch-move { position: absolute; left: 0; bottom: 0; width: 132px; height: 106px; display: grid; place-items: center; background: rgba(128, 128, 128, .7); border-radius: 0 0 62px 62px; touch-action: none; /* 中央凹口给滚轮留空，不画成一整块方板。 */ clip-path: polygon(0 0, 34% 0, 34% 8%, 38% 15%, 44% 19%, 56% 19%, 62% 15%, 66% 8%, 66% 0, 100% 0, 100% 100%, 0 100%); }
#touch-move svg { width: 28px; height: 28px; margin-top: 12px; stroke: #ffffffb3; }
#touch-controls button:active, #touch-controls #touch-drag[aria-pressed="true"], #touch-move.moving { background: rgba(33, 150, 243, .7) !important; }
#touch-left:active, #touch-right:active { transform: scale(1.12); z-index: 3; }
#touch-controls.dragging #touch-left { background: rgba(33, 150, 243, .7); }
#touch-controls.scrolling .touch-wheel { background: rgba(33, 150, 243, .7); }
#touch-help { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (prefers-reduced-motion: reduce) { #touch-controls button { transition: none; } }
@container (max-height: 270px) { #touch-controls { right: 8px; bottom: 8px; transform: scale(.8); transform-origin: bottom right; } }
@media (pointer: coarse) { footer .btn { min-height: 44px; } #app { height: 100dvh; } }
#cursor {
	position: absolute; inset: 0; width: 100%; height: 100%;
	pointer-events: none;
}
#stage:fullscreen { width: 100vw; height: 100vh; }

footer {
	flex: none;
	display: flex; align-items: center; gap: 10px;
	padding: 7px 14px;
	border-top: 1px solid var(--border);
	background: var(--panel);
	font-size: 12.5px;
}
footer .status {
	color: var(--muted);
	overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
footer .spacer { flex: 1; }
</style>
</head>
<body>
<div id="login-gate" hidden>
	<div class="gate-card">
		<h1>请先在控制台登录</h1>
		<p>网页客户端用的是控制台的登录会话。登录后回到这里，就能看到你账号下的设备，点一台直接连。</p>
		<p id="gate-note" hidden></p>
		<a class="btn primary" href="/">去控制台登录</a>
	</div>
</div>

<div id="app" hidden>
	<div id="layout">
		<aside id="sidebar">
			<div class="side-head">
				<div class="who">
					<b id="user-name">—</b>
					<span>${host}</span>
				</div>
				<button id="logout" class="link" type="button">退出</button>
			</div>
			<div class="side-search">
				<input id="peer-search" type="search" placeholder="搜索 ID / 别名 / 分组 / 标签" autocomplete="off">
			</div>
			<div id="peer-list"></div>
			<div id="credential-row" hidden>
				<div class="cap" id="credential-title"></div>
				<input id="credential-password" type="password" autocomplete="off" placeholder="设备密码（设备没设永久密码时才可留空）">
				<div class="actions">
					<button id="credential-connect" class="btn primary sm" type="button">连接</button>
					<button id="credential-cancel" class="btn ghost sm" type="button">取消</button>
				</div>
			</div>
			<details id="manual">
				<summary>手动输入 ID</summary>
				<div class="body">
					<input id="manual-id" type="text" inputmode="numeric" autocomplete="off" placeholder="例如 467681469">
					<button id="manual-connect" class="btn sm" type="button">连接</button>
				</div>
			</details>
		</aside>

		<section id="screen-panel">
			<fieldset id="remote-controls" disabled>
				<legend>远程控制</legend>
				<div class="control-line">
					<label>快捷键 <select id="shortcut" aria-label="远端快捷键"></select></label>
					<button id="send-shortcut" class="btn sm" type="button">发送到远端</button>
					<label>显示器 <select id="display-select" aria-label="远端显示器"></select></label>
					<button id="refresh-video" class="btn ghost sm" type="button">刷新画面</button>
				</div>
				<div class="control-line">
					<label>远端分辨率 <select id="resolution-select" aria-label="远端真实分辨率"></select></label>
					<button id="apply-resolution" class="btn sm" type="button">应用</button>
					<button id="restore-resolution" class="btn ghost sm" type="button">恢复原始</button>
					<label>画质 <select id="quality"><option value="low">流畅</option><option value="balanced" selected>均衡</option><option value="best">清晰</option></select></label>
					<label>帧率 <select id="fps"><option value="15">15 FPS</option><option value="30" selected>30 FPS</option><option value="60">60 FPS</option></select></label>
					<label>本地显示 <select id="view-mode"><option value="fit">适应窗口</option><option value="actual">原始大小 1:1</option></select></label>
				</div>
				<div id="control-note" role="status" aria-live="polite">分辨率修改作用于远端桌面；本地显示只调整网页缩放。</div>
				<div id="shortcut-note" role="status" aria-live="polite" hidden></div>
			</fieldset>
			<div id="stage">
				<div id="banner" hidden></div>
				<div id="stage-hint">从左侧选一台设备</div>
				<div id="frame">
					<canvas id="screen" tabindex="0"></canvas>
					<canvas id="cursor"></canvas>
					<span id="touch-pointer" aria-hidden="true" hidden><svg viewBox="0 0 24 30" xmlns="http://www.w3.org/2000/svg"><path d="M1 1 L1 24 L7.5 18.5 L12 28 L16 26 L11.5 17 L20 17 Z" fill="#fff" stroke="#222" stroke-width="1.5" stroke-linejoin="round"/></svg></span>
				</div>
				<!-- 手机软键盘锚点：点「键盘」后在用户手势里 focus，软键盘弹起后用
				     input / compositionend 收字，经 seq 字段送远端（Legacy 模式）。 -->
				<input id="remote-text" type="text" aria-label="远端文字输入" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text">
				<div id="touch-controls" role="group" aria-label="模拟鼠标" aria-describedby="touch-help" hidden>
					<div class="touch-tools">
						<button id="touch-drag" type="button" aria-pressed="false" aria-label="锁定左键拖动" title="锁定左键拖动"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V6a4 4 0 0 1 8 0v4M12 14v3"/></svg></button>
						<button id="touch-keyboard" type="button" aria-label="呼出手机键盘输入文字" title="键盘"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 12h.01M10 12h.01M14 12h.01M18 12h.01M7 16h10"/></svg></button>
						<button id="touch-close" type="button" aria-label="关闭触控板" title="关闭触控板"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button>
					</div>
					<div class="touch-mouse">
						<button id="touch-left" type="button" aria-label="远端鼠标左键" title="左键"><span class="touch-key-mark" aria-hidden="true"></span></button>
						<button id="touch-right" type="button" aria-label="远端鼠标右键" title="右键"><span class="touch-key-mark" aria-hidden="true"></span></button>
						<div class="touch-wheel">
							<button id="touch-scroll-up" type="button" aria-label="远端向上滚动" title="上滚"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 14 5-5 5 5"/></svg></button>
							<span class="touch-wheel-grip" aria-hidden="true"></span>
							<button id="touch-scroll-down" type="button" aria-label="远端向下滚动" title="下滚"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg></button>
						</div>
						<div id="touch-move" aria-label="滑动此处移动鼠标"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 6h.01M12 6h.01M16 6h.01M8 12h.01M12 12h.01M16 12h.01M8 18h.01M12 18h.01M16 18h.01" stroke-width="3.5"/></svg></div>
					</div>
					<span id="touch-help">在画面或鼠标下半部滑动移鼠标 · 轻点左键 · 双指滚动 · 锁形按钮锁定或松开拖动 · 键盘输入文字</span>
				</div>
			</div>
		</section>
	</div>

	<footer>
		<span class="status" id="status">未连接</span>
		<span id="transport" title="实际数据通道"></span>
		<span class="spacer"></span>
		<button id="touch-toggle" class="btn ghost sm" type="button" aria-controls="touch-controls" aria-pressed="false" disabled>触控板</button>
		<button id="panel-toggle" class="btn ghost sm" type="button" aria-controls="sidebar remote-controls" aria-expanded="true" title="收起或展开左侧设备栏与顶部控制条" disabled>收起面板</button>
		<button id="fullscreen" class="btn ghost sm" type="button">全屏</button>
		<button id="disconnect" class="btn ghost sm" type="button" disabled>断开</button>
	</footer>
</div>
<script type="module" src="${origin}/client/app.js?v=${version}"></script>
</body>
</html>`
}

/**
 * 自检页。只做一件事：在浏览器里编码一段 VP8 再解码回来，
 * 证明 WebCodecs 和 `VideoRenderer` 这条链是通的。
 * 没有真实设备密码时，这是唯一能自查画面链路的手段。
 */
export function renderWebClientSelftest(options: Omit<WebClientPageOptions, 'serverKey'>): string {
	const { host, origin, version } = options
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>解码自检 · ${host}</title>
<style>
:root { color-scheme: dark; }
body {
	margin: 0; padding: 20px; background: #14161a; color: #e6e9ef;
	font: 13px/1.6 ui-monospace, Consolas, monospace;
}
h1 { font-size: 15px; font-weight: 600; margin: 0 0 4px; }
p { color: #8b94a5; margin: 0 0 16px; font-size: 12.5px; }
canvas { border: 1px solid #2c313b; border-radius: 8px; background: #000; }
pre {
	margin: 16px 0 0; padding: 12px; border-radius: 8px;
	background: #1d2027; border: 1px solid #2c313b; white-space: pre-wrap;
}
pre.ok { border-color: #22c55e66; }
pre.bad { border-color: #ef444466; }
a { color: #8b94a5; }
</style>
</head>
<body>
<h1>解码渲染自检</h1>
<p>在浏览器里用 WebCodecs 编一段 VP8，再喂给客户端的解码器解回来。全绿说明画面链路可用。</p>
<canvas id="screen"></canvas>
<pre id="result">running…</pre>
<p><a href="/client">返回网页客户端</a></p>
<script type="module" src="${origin}/client/selftest.js?v=${version}"></script>
</body>
</html>`
}
