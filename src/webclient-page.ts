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
#screen:focus { outline: none; }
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
				</div>
			</div>
		</section>
	</div>

	<footer>
		<span class="status" id="status">未连接</span>
		<span id="transport" title="实际数据通道"></span>
		<span class="spacer"></span>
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
