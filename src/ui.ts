/**
 * 控制台单页。刻意不引框架、不引构建步骤：
 * 整个页面就是一段字符串，`GET /` 直接吐出去。
 *
 * 两条硬约束：
 * 1. 客户端脚本里不能用反引号和 `${`，否则会截断外层模板字符串。
 * 2. 用户数据一律走 textContent / createTextNode，绝不拼 innerHTML。
 */

export interface ConsoleOptions {
	/** 当前部署的主机名。留着给调用方对齐签名，页面本身已不再用它预填任何表单。 */
	host: string
	/** 当前部署的源地址。同上。 */
	origin: string
	/** 当前登录账号的 Ed25519 公钥（base64），只注入 meta，绝不拼进 URL。 */
	serverKey?: string
}

function escapeHtmlAttribute(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
}

export function renderConsole(options: ConsoleOptions): string {
	const serverKey = options.serverKey || ''

	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="rd-server-key" content="${escapeHtmlAttribute(serverKey)}">
<title>RustDesk 中继控制台</title>
<style>
:root {
	--bg: #0d1117;
	--panel: #161b22;
	--panel-2: #1c2129;
	--line: #2a313c;
	--text: #e6edf3;
	--muted: #8b949e;
	--accent: #2f81f7;
	--accent-soft: #1f6feb22;
	--ok: #3fb950;
	--warn: #d29922;
	--danger: #f85149;
	--lock: #39c5cf;
	--radius: 10px;
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body {
	background: var(--bg);
	color: var(--text);
	font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
		"Hiragino Sans GB", "Microsoft YaHei", sans-serif;
	-webkit-font-smoothing: antialiased;
}
a { color: var(--accent); }
button { font: inherit; cursor: pointer; }
input, textarea, select {
	font: inherit;
	color: var(--text);
	background: var(--bg);
	border: 1px solid var(--line);
	border-radius: 8px;
	padding: 8px 10px;
	width: 100%;
	outline: none;
}
input:focus, textarea:focus, select:focus { border-color: var(--accent); }
textarea { resize: vertical; min-height: 62px; }
label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; }
.field { margin-bottom: 12px; }
.hint { font-size: 12px; color: var(--muted); margin-top: 4px; }
.row { display: flex; gap: 10px; flex-wrap: wrap; }
.row > * { flex: 1 1 180px; }
.btn {
	border: 1px solid var(--line);
	background: var(--panel-2);
	color: var(--text);
	border-radius: 8px;
	padding: 7px 14px;
	transition: border-color .15s, background .15s;
}
.btn:hover { border-color: #3d4653; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
.btn.primary:hover { filter: brightness(1.08); }
.btn.ghost { background: transparent; }
.btn.danger { color: var(--danger); border-color: #f8514933; }
.btn.danger:hover { background: #f851491a; }
.btn:disabled { opacity: .5; cursor: not-allowed; }
.btn.sm { padding: 4px 10px; font-size: 12px; border-radius: 7px; }
/* 「网页连接」是个 <a>，样式要和按钮一致。 */
a.btn { display: inline-block; text-decoration: none; line-height: 1.5; }

/* --- 登录 --- */
.auth-wrap { min-height: 100%; display: grid; place-items: center; padding: 24px; }
.auth-card {
	width: 100%; max-width: 380px;
	background: var(--panel); border: 1px solid var(--line);
	border-radius: 14px; padding: 26px;
}
.auth-card h1 { font-size: 18px; margin: 0 0 4px; }
.auth-card p.sub { margin: 0 0 20px; color: var(--muted); font-size: 13px; }
.auth-tabs { display: flex; gap: 6px; margin-bottom: 18px; background: var(--bg); padding: 4px; border-radius: 9px; border: 1px solid var(--line); }
.auth-tabs button {
	flex: 1; border: 0; background: transparent; color: var(--muted);
	padding: 7px; border-radius: 6px;
}
.auth-tabs button.active { background: var(--panel-2); color: var(--text); font-weight: 600; }
.auth-closed {
	border: 1px solid var(--line); background: var(--bg); color: var(--muted);
	border-radius: 9px; padding: 10px 12px; font-size: 12.5px; margin-bottom: 18px;
}
.err { color: var(--danger); font-size: 13px; min-height: 20px; margin-top: 10px; }

/* --- 主界面 --- */
.topbar {
	display: flex; align-items: center; gap: 14px;
	padding: 14px 20px; border-bottom: 1px solid var(--line);
	background: var(--panel); position: sticky; top: 0; z-index: 10;
}
.brand { font-weight: 700; letter-spacing: .3px; }
.brand span { color: var(--accent); }
.topbar .spacer { flex: 1; }
.who { color: var(--muted); font-size: 13px; }
.tabs { display: flex; gap: 4px; padding: 12px 20px 0; flex-wrap: wrap; }
.tabs button {
	border: 1px solid transparent; background: transparent; color: var(--muted);
	padding: 7px 14px; border-radius: 8px 8px 0 0;
}
.tabs button.active { color: var(--text); background: var(--panel); border-color: var(--line); border-bottom-color: var(--panel); font-weight: 600; }
.tabs .count { color: var(--muted); font-size: 12px; margin-left: 6px; }
main { padding: 0 20px 60px; }
.panel { background: var(--panel); border: 1px solid var(--line); border-top: 0; border-radius: 0 0 12px 12px; padding: 18px; min-height: 320px; }
.toolbar { display: flex; gap: 10px; align-items: center; margin-bottom: 16px; flex-wrap: wrap; }
.toolbar .spacer { flex: 1; }
.toolbar input[type=search] { max-width: 240px; }
.check { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: 13px; }
.check input { width: auto; }

.card {
	border: 1px solid var(--line); background: var(--panel-2);
	border-radius: var(--radius); padding: 14px 16px; margin-bottom: 10px;
}
.card-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.card-title { font-weight: 600; }
.card-body { margin-top: 8px; display: grid; gap: 2px; font-size: 13px; color: var(--muted); }
.card-body .kv { display: flex; gap: 8px; }
.card-body .kv b { color: #b6c2cf; font-weight: 500; min-width: 84px; }
.card-actions { display: flex; gap: 6px; margin-left: auto; flex-wrap: wrap; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; color: #c9d1d9; word-break: break-all; }

.badge { font-size: 11.5px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--muted); }
.badge.on { color: var(--ok); border-color: #3fb95044; background: #3fb95014; }
.badge.off { color: var(--muted); }
.badge.fav { color: var(--warn); border-color: #d2992244; background: #d2992214; }
/* 设备密码已保存。用青色，别和收藏的金色撞。 */
.badge.lock { color: var(--lock); border-color: #39c5cf44; background: #39c5cf14; }
.tag { font-size: 11.5px; padding: 1px 7px; border-radius: 6px; background: #ffffff0d; color: #9aa7b4; }

.empty { text-align: center; color: var(--muted); padding: 42px 12px; font-size: 13px; }
.form-panel { border: 1px solid var(--line); background: #12171e; border-radius: var(--radius); padding: 16px; margin-bottom: 16px; }
.form-panel h3 { margin: 0 0 14px; font-size: 14px; }
.form-actions { display: flex; gap: 8px; margin-top: 4px; }
.note-line { color: var(--muted); font-size: 12.5px; }
.copy-hint { color: var(--ok); font-size: 12px; }
.copy-hint.error { color: var(--danger); }
.settings-fields { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.settings-field { display: grid; grid-template-columns: minmax(120px, 170px) minmax(0, 1fr) auto; gap: 10px; align-items: center; }
.settings-field label { margin: 0; }
.settings-field input[readonly] { user-select: text; cursor: text; }
@media (max-width: 640px) {
	.settings-field { grid-template-columns: minmax(0, 1fr) auto; }
	.settings-field label { grid-column: 1 / -1; }
}
/* --- 设备密码字段 --- */
.pwd-field input[type=password] { letter-spacing: 1px; }
.pwd-field input[type=password]:disabled { opacity: .55; }
.pwd-field .hint { line-height: 1.55; max-width: 560px; }
.pwd-field .check { margin-top: 8px; }
/* 首尾空白提示：橙色，别和错误红撞。可点击，点一下就地 trim。 */
.pwd-field .warn {
	color: var(--warn);
	font-size: 12.5px;
	margin-top: 6px;
	cursor: pointer;
	line-height: 1.5;
}
.pwd-field .warn:hover { text-decoration: underline; }
.pwd-field .warn[hidden] { display: none; }
footer { text-align: center; color: #55606d; font-size: 12px; padding: 22px 12px 34px; }
footer a { color: #6e7a88; }
</style>
</head>
<body>
<div id="app"></div>
<script>
(function () {
	'use strict';

	var state = {
		user: null,
		authMode: 'login',
		tab: 'peers',
		peers: [],
		online: [],
		known: [],
		/** 管理员在「设置」里关掉注册后，登录页就不再显示注册页签。 */
		allowRegistration: true,
		userCount: 0,
		connection: null,
		connectionLoading: false,
		connectionError: '',
		loading: false,
		error: '',
		notice: '',
		noticeError: false,
		peerForm: null,
		query: '',
		favOnly: false,
		refreshedAt: 0
	};

	// 账号切换会使旧请求/剪贴板回调失效，防止前一个账号的配置重新写回页面。
	var accountEpoch = 0;
	var connectionRequest = 0;
	var noticeTimer = null;
	var meta = typeof document.querySelector === 'function'
		? document.querySelector('meta[name="rd-server-key"]')
		: null;

	// --- DOM 小工具 ---------------------------------------------------------
	/**
	 * 把一个 child 挂上去，顺手把嵌套数组摊平。
	 *
	 * 这里必须递归：卡片里写成 h('div', null, [title, badges, actions]) 时，
	 * badges 本身就是数组。只处理一层的话 appendChild(array) 会抛
	 * "parameter 1 is not of type 'Node'"，整个页面白屏——而且只有**存在数据**
	 * 的时候才触发，空库根本看不到，属于最阴的一类 bug。
	 */
	function appendChildDeep(node, child) {
		if (child === null || child === undefined || child === false || child === true) return;
		if (Array.isArray(child)) {
			for (var i = 0; i < child.length; i++) appendChildDeep(node, child[i]);
			return;
		}
		if (typeof child === 'string' || typeof child === 'number') {
			node.appendChild(document.createTextNode(String(child)));
			return;
		}
		// 结构上必须是 Node 才挂；不是就丢掉，别为了半个坏节点把整页干掉。
		if (child.nodeType) node.appendChild(child);
	}

	function h(tag, attrs, children) {
		var node = document.createElement(tag);
		if (attrs) {
			for (var key in attrs) {
				if (!Object.prototype.hasOwnProperty.call(attrs, key)) continue;
				var value = attrs[key];
				if (value === null || value === undefined || value === false) continue;
				if (key === 'class') node.className = value;
				else if (key === 'text') node.textContent = value;
				else if (key.indexOf('on') === 0) node.addEventListener(key.slice(2), value);
				else node.setAttribute(key, value === true ? '' : value);
			}
		}
		appendChildDeep(node, children);
		return node;
	}

	function clear(node) {
		while (node.firstChild) node.removeChild(node.firstChild);
	}

	function fmtTime(ms) {
		if (!ms) return '—';
		var diff = Date.now() - ms;
		if (diff < 60000) return '刚刚';
		if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
		if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
		return new Date(ms).toLocaleDateString();
	}

	// --- API ---------------------------------------------------------------
	function api(path, options) {
		var opts = options || {};
		var init = {
			method: opts.method || 'GET',
			credentials: 'same-origin',
			headers: { 'Content-Type': 'application/json' }
		};
		if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
		return fetch('/api' + path, init).then(function (res) {
			return res.json().catch(function () { return {}; }).then(function (data) {
				if (!res.ok) {
					var err = new Error(data && data.error ? data.error : ('HTTP ' + res.status));
					err.status = res.status;
					throw err;
				}
				return data;
			});
		});
	}

	function setUser(user) {
		accountEpoch += 1;
		connectionRequest += 1;
		if (noticeTimer !== null) clearTimeout(noticeTimer);
		noticeTimer = null;
		state.user = user || null;
		state.connection = null;
		state.connectionLoading = false;
		state.connectionError = '';
		state.userCount = 0;
		state.peers = [];
		state.online = [];
		state.known = [];
		state.peerForm = null;
		state.tab = 'peers';
		state.query = '';
		state.favOnly = false;
		state.loading = false;
		state.error = '';
		state.notice = '';
		state.noticeError = false;
		// /client 在服务端读取当前账号公钥；控制台不使用可能过期的 meta。
		if (meta) meta.setAttribute('content', '');
	}

	function reportError(err) {
		if (err && err.status === 401) {
			setUser(null);
			render();
			return;
		}
		state.error = err && err.message ? err.message : String(err);
		render();
	}

	function copyText(text, label) {
		var epoch = accountEpoch;
		var finish = function (success) {
			if (!state.user || epoch !== accountEpoch) return;
			if (noticeTimer !== null) clearTimeout(noticeTimer);
			state.notice = success ? (label || '已复制') + ' ✓' : '复制失败，请选中文本后手动复制。';
			state.noticeError = !success;
			render();
			noticeTimer = setTimeout(function () {
				if (epoch !== accountEpoch) return;
				state.notice = '';
				state.noticeError = false;
				noticeTimer = null;
				render();
			}, success ? 1800 : 5000);
		};
		var fallback = function () {
			if (!state.user || epoch !== accountEpoch) return;
			try { fallbackCopy(text, function () { finish(true); }, function () { finish(false); }); }
			catch (e) { finish(false); }
		};
		var clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null;
		if (clipboard && typeof clipboard.writeText === 'function') {
			try {
				return Promise.resolve(clipboard.writeText(text)).then(function () { finish(true); }, fallback);
			} catch (e) { /* 同步抛错也走兼容复制。 */ }
		}
		fallback();
	}

	function fallbackCopy(text, done, fail) {
		if (typeof document === 'undefined' || !document.body) { fail(); return; }
		var area = h('textarea', { style: 'position:fixed;left:-9999px;top:0', readonly: true });
		area.value = text;
		var success = false;
		try {
			document.body.appendChild(area);
			area.focus();
			area.select();
			if (typeof area.setSelectionRange === 'function') area.setSelectionRange(0, area.value.length);
			success = typeof document.execCommand === 'function' && document.execCommand('copy') === true;
		} catch (e) { /* 失败时保留可见字段，提示手动复制。 */ }
		finally { if (area.parentNode) area.parentNode.removeChild(area); }
		if (success) done();
		else fail();
	}

	// --- 数据加载 -----------------------------------------------------------
	function loadAll() {
		var epoch = accountEpoch;
		state.loading = true;
		state.error = '';
		return Promise.all([
			api('/peers'),
			api('/online')
		]).then(function (results) {
			if (!state.user || epoch !== accountEpoch) return;
			state.peers = results[0].peers || [];
			state.online = results[1].peers || [];
			state.known = results[1].known || [];
			state.refreshedAt = Date.now();
			state.loading = false;
			render();
		}).catch(function (err) {
			if (!state.user || epoch !== accountEpoch) return;
			state.loading = false;
			reportError(err);
		});
	}

	function loadUser() {
		return api('/auth/me').then(function (data) {
			setUser(data.user);
			render();
			return state.user ? loadAll() : null;
		}).catch(function () {
			setUser(null);
			render();
		});
	}

	/**
	 * 先问一次注册开关，再决定登录页长什么样。
	 * 拿不到就按「允许注册」处理——一个读不到设置的失败不该把登录页也弄坏。
	 */
	function bootstrap() {
		return api('/settings').then(function (data) {
			state.allowRegistration = data.allowRegistration !== false;
			if (!state.allowRegistration && state.authMode === 'register') {
				state.authMode = 'login';
			}
		}).catch(function () { /* 忽略 */ }).then(loadUser);
	}

	// --- 登录 / 注册 --------------------------------------------------------
	function renderAuth() {
		var usernameInput = h('input', {
			type: 'text',
			autocomplete: 'username',
			placeholder: '例如 xiaoming',
			autocapitalize: 'none',
			spellcheck: 'false'
		});
		var passwordInput = h('input', {
			type: 'password',
			autocomplete: state.authMode === 'login' ? 'current-password' : 'new-password',
			placeholder: state.authMode === 'login' ? '密码' : '至少 6 位，含大小写字母和数字'
		});
		var nameInput = h('input', { type: 'text', autocomplete: 'nickname', placeholder: '可选，例如 家里那台' });
		var confirmInput = h('input', {
			type: 'password',
			autocomplete: 'new-password',
			placeholder: '再输一次'
		});
		var errorBox = h('div', { class: 'err', text: state.error });

		/** 就地报错，不整页重绘——重绘会把用户刚填的内容清空。 */
		function showError(message) {
			state.error = message;
			errorBox.textContent = message;
		}

		function submit(event) {
			event.preventDefault();
			state.error = '';
			errorBox.textContent = '';

			if (state.authMode === 'register' && passwordInput.value !== confirmInput.value) {
				showError('两次输入的密码不一致');
				confirmInput.focus();
				return;
			}

			var payload = {
				username: usernameInput.value,
				password: passwordInput.value
			};
			if (state.authMode === 'register') payload.displayName = nameInput.value;
			var path = state.authMode === 'login' ? '/auth/login' : '/auth/register';
			api(path, { method: 'POST', body: payload }).then(function (data) {
				setUser(data.user);
				state.error = '';
				render();
				loadAll();
			}).catch(function (err) {
				showError(err && err.message ? err.message : String(err));
			});
		}

		var form = h('form', { onsubmit: submit }, [
			h('div', { class: 'field' }, [h('label', { text: '用户名' }), usernameInput]),
			h('div', { class: 'field' }, [
				h('label', { text: '密码' }),
				passwordInput,
				state.authMode === 'register'
					? h('div', { class: 'hint', text: '至少 6 位，必须同时包含小写字母、大写字母和数字。' })
					: null
			]),
			state.authMode === 'register'
				? h('div', { class: 'field' }, [h('label', { text: '确认密码' }), confirmInput])
				: null,
			state.authMode === 'register'
				? h('div', { class: 'field' }, [h('label', { text: '昵称' }), nameInput])
				: null,
			h('button', {
				class: 'btn primary',
				type: 'submit',
				style: 'width:100%;margin-top:6px',
				text: state.authMode === 'login' ? '登录' : '创建账号'
			}),
			errorBox
		]);

		var tabs = state.allowRegistration
			? h('div', { class: 'auth-tabs' }, [
				h('button', {
					class: state.authMode === 'login' ? 'active' : '',
					type: 'button',
					text: '登录',
					onclick: function () { state.authMode = 'login'; state.error = ''; render(); }
				}),
				h('button', {
					class: state.authMode === 'register' ? 'active' : '',
					type: 'button',
					text: '注册',
					onclick: function () { state.authMode = 'register'; state.error = ''; render(); }
				})
			])
			: h('div', { class: 'auth-closed', text: '管理员已关闭注册，只能使用已有账号登录。' });

		return h('div', { class: 'auth-wrap' }, [
			h('div', { class: 'auth-card' }, [
				h('h1', { text: 'RustDesk 中继控制台' }),
				h('p', { class: 'sub', text: '登录后管理地址簿、在线设备和收藏。' }),
				tabs,
				form
			])
		]);
	}

	// --- 地址簿 -------------------------------------------------------------
	function openPeerForm(peer) {
		state.peerForm = peer
			? {
				id: peer.id,
				peerId: peer.peerId,
				alias: peer.alias,
				groupName: peer.groupName,
				tags: (peer.tags || []).join(', '),
				note: peer.note,
				favorite: peer.favorite,
				/** 密码永远不回显，只记住「有没有存过」。 */
				hasPassword: peer.hasPassword === true,
				password: '',
				clearPassword: false
			}
			: {
				id: null,
				peerId: '',
				alias: '',
				groupName: '',
				tags: '',
				note: '',
				favorite: false,
				hasPassword: false,
				password: '',
				clearPassword: false
			};
		state.tab = 'peers';
		state.error = '';
		render();
	}

	function renderPeerForm() {
		var form = state.peerForm;
		if (!form) return null;

		function textField(name, label, hint, attrs) {
			var input = h('input', Object.assign({ type: 'text' }, attrs || {}));
			input.value = form[name] || '';
			if (name === 'peerId' && form.id) input.disabled = true;
			input.addEventListener('input', function () { form[name] = input.value; });
			return h('div', { class: 'field' }, [
				h('label', { text: label }),
				input,
				hint ? h('div', { class: 'hint', text: hint }) : null
			]);
		}

		var noteArea = h('textarea');
		noteArea.value = form.note || '';
		noteArea.addEventListener('input', function () { form.note = noteArea.value; });

		var favBox = h('input', { type: 'checkbox' });
		favBox.checked = !!form.favorite;
		favBox.addEventListener('change', function () { form.favorite = favBox.checked; });

		// --- 设备密码 -------------------------------------------------------
		// 明文只活在这个输入框里：提交后立刻丢，页面重绘也不会回显。
		// 后端刻意不 trim（密码可能真带空格），所以这里只提示、不偷偷改值：
		// 从别处粘贴最容易带上首尾空格/换行，存进去就连不上，还只报「密码错误」。
		var passwordInput = h('input', {
			type: 'password',
			autocomplete: 'new-password',
			placeholder: form.hasPassword ? '已保存，留空则不修改' : '可留空'
		});
		passwordInput.value = form.password || '';

		var pwdWarn = h('div', { class: 'warn', hidden: true });
		pwdWarn.textContent = '密码首尾有空格或换行，可能连不上；点这里去掉';
		pwdWarn.addEventListener('click', function () {
			var trimmed = passwordInput.value.trim();
			passwordInput.value = trimmed;
			form.password = trimmed;
			pwdWarn.hidden = true;
			passwordInput.focus();
		});

		function syncPwdWarn() {
			pwdWarn.hidden = passwordInput.value === passwordInput.value.trim();
		}

		passwordInput.addEventListener('input', function () {
			form.password = passwordInput.value;
			syncPwdWarn();
		});
		syncPwdWarn();

		var passwordFieldChildren = [
			h('label', { text: '设备密码（可选）' }),
			passwordInput,
			pwdWarn,
			h('div', { class: 'hint', text: '保存在你的账号里，从控制台点『网页连接』就不用再输密码。留空表示不改动。' })
		];

		// 只有「编辑已有设备 + 已经存过密码」才给清除入口，新建时没有东西可清。
		if (form.id && form.hasPassword) {
			var clearPwdBox = h('input', { type: 'checkbox' });
			clearPwdBox.checked = !!form.clearPassword;
			clearPwdBox.addEventListener('change', function () {
				form.clearPassword = clearPwdBox.checked;
				if (clearPwdBox.checked) {
					passwordInput.value = '';
					form.password = '';
					syncPwdWarn();
				}
				passwordInput.disabled = clearPwdBox.checked;
			});
			passwordInput.disabled = !!form.clearPassword;
			if (form.clearPassword) {
				passwordInput.value = '';
				syncPwdWarn();
			}
			passwordFieldChildren.push(h('label', { class: 'check' }, [
				clearPwdBox,
				h('span', { text: '清除已保存的密码' })
			]));
		}

		var passwordField = h('div', { class: 'field pwd-field' }, passwordFieldChildren);

		/**
		 * 给「密码那一步」失败用的错误：元数据已经落库了，措辞必须让用户知道
		 * 设备本身没丢，只有密码没写进去。也不要带 status，免得被当成 401 踢下线。
		 */
		function partialError(prefix, err) {
			var detail = err && err.message ? err.message : String(err);
			return new Error(prefix + '：' + detail);
		}

		function save() {
			var payload = {
				alias: form.alias,
				groupName: form.groupName,
				tags: form.tags,
				note: form.note,
				favorite: !!form.favorite
			};
			var request;
			if (form.id) {
				request = api('/peers/' + encodeURIComponent(form.id), { method: 'PATCH', body: payload });
			} else {
				payload.peerId = form.peerId;
				request = api('/peers', { method: 'POST', body: payload });
			}

			// 三步串行，顺序有依赖：先落元数据拿到行主键，再用主键写/清密码，
			// 最后才刷新列表并关表单。不许并发。
			var metadataSaved = false;
			var peerRowId = form.id || null;

			request.then(function (data) {
				metadataSaved = true;
				var returned = data && data.peer ? data.peer : null;
				if (returned && returned.id) peerRowId = returned.id;
				if (!peerRowId) throw new Error('设备已保存，但服务端没返回记录 ID，密码没能存上');

				var credentialUrl = '/peers/' + encodeURIComponent(peerRowId) + '/credential';
				// 密码原样提交，绝不 trim：首尾空格也是密码的一部分。
				if (form.password) {
					return api(credentialUrl, {
						method: 'PUT',
						body: { password: form.password }
					}).then(function () {
						form.hasPassword = true;
					}).catch(function (err) {
						throw partialError('设备已保存，但密码没能存上', err);
					});
				}
				if (form.clearPassword) {
					// DELETE 也要带 Content-Type 和空 body，服务端 CSRF 中间件照着 JSON 校验。
					return api(credentialUrl, {
						method: 'DELETE',
						body: {}
					}).then(function () {
						form.hasPassword = false;
						form.clearPassword = false;
					}).catch(function (err) {
						throw partialError('设备已保存，但已保存的密码没能清除', err);
					});
				}
				return null;
			}).then(function () {
				state.peerForm = null;
				state.error = '';
				state.notice = '已保存 ✓';
				state.noticeError = false;
				return loadAll();
			}).catch(function (err) {
				if (!metadataSaved && err && err.status === 401) {
					reportError(err);
					return;
				}
				// 元数据已落库：表单切成编辑态，用户再点保存就是 PATCH，不会再建一条。
				if (metadataSaved && !form.id && peerRowId) form.id = peerRowId;
				var message = err && err.message ? err.message : String(err);
				if (!metadataSaved) message = '保存失败：' + message;
				state.error = message;
				render();
			});
		}

		return h('div', { class: 'form-panel' }, [
			h('h3', { text: form.id ? '编辑设备' : '加入地址簿' }),
			h('div', { class: 'row' }, [
				textField('peerId', '设备 ID', 'RustDesk 客户端首页显示的那串数字', { placeholder: '123456789' }),
				textField('alias', '别名', '留空就显示设备 ID', { placeholder: '办公室那台' })
			]),
			h('div', { class: 'row' }, [
				textField('groupName', '分组', '例如 公司 / 家里', { placeholder: '家里' }),
				textField('tags', '标签', '逗号分隔，最多 8 个', { placeholder: '常连, win11' })
			]),
			h('div', { class: 'field' }, [h('label', { text: '备注' }), noteArea]),
			passwordField,
			h('label', { class: 'check' }, [favBox, h('span', { text: '收藏这个设备' })]),
			h('div', { class: 'form-actions' }, [
				h('button', { class: 'btn primary', text: '保存', onclick: save }),
				h('button', {
					class: 'btn ghost',
					text: '取消',
					onclick: function () { state.peerForm = null; render(); }
				})
			])
		]);
	}

	/** 公钥由 /client 按当前会话注入，不放 URL，也不复用控制台加载时的账号 Key。 */
	function webClientUrl(peerId) {
		return '/client?id=' + encodeURIComponent(peerId);
	}

	function peerMatches(peer) {
		if (state.favOnly && !peer.favorite) return false;
		var q = state.query.trim().toLowerCase();
		if (!q) return true;
		var haystack = [
			peer.peerId, peer.alias, peer.groupName, peer.note, (peer.tags || []).join(' ')
		].join(' ').toLowerCase();
		return haystack.indexOf(q) >= 0;
	}

	function peerCard(peer, options) {
		var opts = options || {};
		var title = peer.alias || peer.peerId;
		var badges = [];
		badges.push(h('span', {
			class: 'badge ' + (peer.online ? 'on' : 'off'),
			text: peer.online ? '在线' : '离线'
		}));
		if (peer.hasPassword) badges.push(h('span', { class: 'badge lock', text: '🔒 已存密码' }));
		if (peer.favorite) badges.push(h('span', { class: 'badge fav', text: '★ 收藏' }));

		var actions = [];
		// 链接只传设备 ID，网页客户端自己从当前登录会话读取账号公钥。
		actions.push(h('a', {
			class: 'btn sm primary',
			text: '网页连接',
			href: webClientUrl(peer.peerId),
			target: '_blank',
			rel: 'noopener'
		}));
		if (opts.discovered) {
			actions.push(h('button', {
				class: 'btn sm primary',
				text: '加入地址簿',
				onclick: function () {
					state.peerForm = {
						id: null,
						peerId: peer.peerId,
						alias: '',
						groupName: '',
						tags: '',
						note: '',
						favorite: false,
						hasPassword: false,
						password: '',
						clearPassword: false
					};
					state.tab = 'peers';
					state.error = '';
					render();
				}
			}));
		} else {
			actions.push(h('button', {
				class: 'btn sm ghost',
				text: peer.favorite ? '取消收藏' : '收藏',
				onclick: function () {
					api('/peers/' + encodeURIComponent(peer.id), {
						method: 'PATCH',
						body: {
							alias: peer.alias,
							groupName: peer.groupName,
							tags: (peer.tags || []).join(','),
							note: peer.note,
							favorite: !peer.favorite
						}
					}).then(loadAll).catch(reportError);
				}
			}));
			actions.push(h('button', {
				class: 'btn sm ghost',
				text: '编辑',
				onclick: function () { openPeerForm(peer); }
			}));
			actions.push(h('button', {
				class: 'btn sm danger',
				text: '删除',
				onclick: function () {
					if (!confirm('从地址簿删除「' + title + '」？')) return;
					api('/peers/' + encodeURIComponent(peer.id), { method: 'DELETE' })
						.then(loadAll).catch(reportError);
				}
			}));
		}
		actions.push(h('button', {
			class: 'btn sm ghost',
			text: '复制 ID',
			onclick: function () { copyText(peer.peerId, '设备 ID 已复制'); }
		}));

		var body = [
			h('div', { class: 'kv' }, [h('b', { text: '设备 ID' }), h('span', { class: 'mono', text: peer.peerId })])
		];
		if (peer.groupName) {
			body.push(h('div', { class: 'kv' }, [h('b', { text: '分组' }), h('span', { text: peer.groupName })]));
		}
		if (peer.tags && peer.tags.length) {
			body.push(h('div', { class: 'kv' }, [
				h('b', { text: '标签' }),
				h('span', null, peer.tags.map(function (tag) { return h('span', { class: 'tag', text: tag }); }))
			]));
		}
		if (peer.note) {
			body.push(h('div', { class: 'kv' }, [h('b', { text: '备注' }), h('span', { text: peer.note })]));
		}
		if (peer.lastSeenAt) {
			body.push(h('div', { class: 'kv' }, [h('b', { text: '上次在线' }), h('span', { text: fmtTime(peer.lastSeenAt) })]));
		}

		return h('div', { class: 'card' }, [
			h('div', { class: 'card-head' }, [
				h('span', { class: 'card-title', text: title }),
				badges,
				h('div', { class: 'card-actions' }, actions)
			]),
			h('div', { class: 'card-body' }, body)
		]);
	}

	function renderPeers() {
		var children = [];
		var formNode = renderPeerForm();
		if (formNode) children.push(formNode);

		var queryInput = h('input', { type: 'search', placeholder: '搜索 ID / 别名 / 分组 / 标签' });
		queryInput.value = state.query;
		queryInput.addEventListener('input', function () { state.query = queryInput.value; render(); });

		var favBox = h('input', { type: 'checkbox' });
		favBox.checked = state.favOnly;
		favBox.addEventListener('change', function () { state.favOnly = favBox.checked; render(); });

		var visible = state.peers.filter(peerMatches);

		children.push(h('div', { class: 'toolbar' }, [
			h('button', { class: 'btn primary', text: '+ 新增设备', onclick: function () { openPeerForm(null); } }),
			queryInput,
			h('label', { class: 'check' }, [favBox, h('span', { text: '只看收藏' })]),
			h('div', { class: 'spacer' }),
			h('span', { class: 'note-line', text: visible.length + ' / ' + state.peers.length + ' 条' })
		]));

		if (state.peers.length === 0) {
			children.push(h('div', { class: 'empty', text: '地址簿是空的。可以手动添加，也可以去「已发现」里把在线设备加进来。' }));
		} else if (visible.length === 0) {
			children.push(h('div', { class: 'empty', text: '没有匹配的设备。' }));
		} else {
			visible.forEach(function (peer) { children.push(peerCard(peer)); });
		}
		return children;
	}

	// --- 已发现 -------------------------------------------------------------
	function renderDiscovered() {
		var knownSet = {};
		state.known.forEach(function (id) { knownSet[id] = true; });
		var discovered = state.online.filter(function (item) { return !knownSet[item.id]; });

		var children = [];
		children.push(h('div', { class: 'toolbar' }, [
			h('div', { class: 'spacer' }),
			h('span', { class: 'note-line', text: '在线 ' + state.online.length + ' 台，其中 ' + discovered.length + ' 台不在地址簿' })
		]));

		if (state.online.length === 0) {
			children.push(h('div', { class: 'empty', text: '当前没有设备在线。' }));
			return children;
		}
		if (discovered.length === 0) {
			children.push(h('div', { class: 'empty', text: '在线设备都已经在地址簿里了。' }));
			return children;
		}

		discovered.forEach(function (item) {
			children.push(peerCard({
				id: null,
				peerId: item.id,
				alias: '',
				groupName: '',
				tags: [],
				note: '',
				favorite: false,
				online: true,
				lastSeenAt: item.registeredAt
			}, { discovered: true }));
		});
		return children;
	}

	// --- 可访问的设备 -------------------------------------------------------
	function renderAccessible() {
		var onlineSet = {};
		state.online.forEach(function (item) { onlineSet[item.id] = true; });
		var reachable = state.peers.filter(function (peer) { return onlineSet[peer.peerId]; });
		reachable.sort(function (a, b) {
			if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
			return (a.alias || a.peerId).localeCompare(b.alias || b.peerId);
		});

		var children = [];
		children.push(h('div', { class: 'toolbar' }, [
			h('div', { class: 'spacer' }),
			h('span', { class: 'note-line', text: reachable.length + ' 台可直接连接' })
		]));

		if (reachable.length === 0) {
			children.push(h('div', { class: 'empty', text: '地址簿里没有在线的设备。设备启动并连上中继后会出现在这里。' }));
			return children;
		}

		reachable.forEach(function (peer) { children.push(peerCard(peer)); });
		return children;
	}

	// --- 设置：所有登录账号均可查看自己的配置，注册开关仍仅管理员可见。 ---------
	function loadConnection() {
		if (!state.user) return Promise.resolve();
		var epoch = accountEpoch;
		var request = ++connectionRequest;
		state.connection = null;
		state.connectionLoading = true;
		state.connectionError = '';
		render();
		return api('/account/connection').then(function (data) {
			if (!state.user || epoch !== accountEpoch || request !== connectionRequest) return;
			var fields = ['idServer', 'relayServer', 'apiServer', 'publicKey'];
			var options = data && data.clientOptions;
			if (!data || fields.some(function (key) { return typeof data[key] !== 'string'; }) ||
				typeof data.websocket !== 'boolean' || typeof data.accountIsolation !== 'boolean' ||
				typeof data.bindingRequired !== 'boolean' || !options ||
				typeof options['allow-websocket'] !== 'string' || typeof options['enable-webrtc'] !== 'string') {
				throw new Error('服务器返回的连接配置不完整，请重试。');
			}
			// 只保存明确需要展示的公有字段，不透传返回对象里的其它属性。
			state.connection = {
				idServer: data.idServer,
				relayServer: data.relayServer,
				apiServer: data.apiServer,
				publicKey: data.publicKey,
				websocket: data.websocket,
				accountIsolation: data.accountIsolation,
				bindingRequired: data.bindingRequired,
				clientOptions: {
					'allow-websocket': options['allow-websocket'],
					'enable-webrtc': options['enable-webrtc']
				}
			};
			state.connectionLoading = false;
			render();
		}).catch(function (err) {
			if (!state.user || epoch !== accountEpoch || request !== connectionRequest) return;
			state.connectionLoading = false;
			state.connection = null;
			if (err && err.status === 401) { reportError(err); return; }
			state.connectionError = '连接配置加载失败，请重试。';
			render();
		});
	}

	function loadAdminSettings() {
		if (!state.user || !state.user.isAdmin) return Promise.resolve();
		var epoch = accountEpoch;
		return api('/admin/settings').then(function (data) {
			if (!state.user || epoch !== accountEpoch) return;
			state.allowRegistration = data.allowRegistration !== false;
			state.userCount = data.userCount || 0;
			render();
		}).catch(function (err) {
			if (state.user && epoch === accountEpoch) reportError(err);
		});
	}

	function loadSettings() {
		return Promise.all([loadConnection(), loadAdminSettings()]);
	}

	function connectionConfigText(config) {
		return [
			'ID Server: ' + config.idServer,
			'Relay Server: ' + config.relayServer,
			'API Server: ' + config.apiServer,
			'Key: ' + config.publicKey,
			'allow-websocket=' + config.clientOptions['allow-websocket'],
			'enable-webrtc=' + config.clientOptions['enable-webrtc']
		].join('\\n');
	}

	function renderConnectionSettings() {
		var config = state.connection;
		var children = [
			h('div', { class: 'card-head' }, [
				h('span', { class: 'card-title', text: '中继服务器配置（当前账号）' }),
				h('div', { class: 'card-actions' }, [
					h('button', {
						class: 'btn sm ghost', text: '重新加载', disabled: state.connectionLoading,
						onclick: function () { loadConnection(); }
					}),
					h('button', {
						class: 'btn sm primary', text: '复制整套配置', disabled: !config || !config.publicKey || state.connectionLoading,
						onclick: function () {
							if (state.connection === config && config && config.publicKey) copyText(connectionConfigText(config), '整套配置已复制');
						}
					})
				])
			]),
			h('p', { class: 'note-line', text: '在 RustDesk 客户端「设置 → 网络 → ID/中继服务器」中填写以下参数。整套复制为纯文本，按字段填写即可。' })
		];
		if (state.connectionLoading) {
			children.push(h('div', { class: 'note-line', role: 'status', text: '正在加载当前账号的连接配置…' }));
		} else if (state.connectionError) {
			children.push(h('div', { class: 'err', role: 'alert', text: state.connectionError }));
			children.push(h('button', { class: 'btn sm', text: '重试', onclick: function () { loadConnection(); } }));
		} else if (!config) {
			children.push(h('button', { class: 'btn sm', text: '加载连接配置', onclick: function () { loadConnection(); } }));
		} else {
			var configField = function (name, label, value) {
				var input = h('input', {
					id: 'connection-' + name, type: 'text', class: 'mono', readonly: true,
					autocomplete: 'off', spellcheck: 'false', placeholder: '未配置',
					onfocus: function () { input.select(); }
				});
				input.value = value;
				return h('div', { class: 'settings-field' }, [
					h('label', { for: 'connection-' + name, text: label }), input,
					h('button', {
						class: 'btn sm ghost', text: '复制', 'aria-label': '复制 ' + label, disabled: !value,
						onclick: function () { if (state.connection === config && value) copyText(value, '已复制：' + label); }
					})
				]);
			};
			children.push(h('div', { class: 'settings-fields' }, [
				configField('idServer', 'ID 服务器', config.idServer),
				configField('relayServer', '中继服务器', config.relayServer),
				configField('apiServer', 'API 服务器', config.apiServer),
				configField('publicKey', config.accountIsolation ? 'Key（账号 Ed25519 公钥）' : 'Key（部署公钥）', config.publicKey),
				configField('websocket', '允许 WebSocket', 'allow-websocket=' + config.clientOptions['allow-websocket']),
				configField('webrtc', '启用 WebRTC', 'enable-webrtc=' + config.clientOptions['enable-webrtc'])
			]));
			children.push(h('p', { class: 'hint', text: config.accountIsolation
				? 'Key 是填写到客户端 Key 栏的 Ed25519 公钥，不是私钥或密码。每个注册账号有独立 Key；两台设备必须填写同一个账号的 Key。'
				: '当前是兼容模式，Key 为部署的验签公钥，不代表独立账号隔离；请按部署要求配置客户端。' }));
			if (!config.publicKey) children.push(h('p', { class: 'err', role: 'alert', text: '当前部署未提供可展示的公钥，无法复制整套配置。请联系部署管理员确认连接 Key。' }));
			children.push(h('div', { class: 'row', style: 'margin-top:12px' }, [
				h('span', { class: 'badge ' + (config.websocket ? 'on' : 'off'), text: config.websocket ? 'WebSocket：已启用' : 'WebSocket：未启用' }),
				h('span', { class: 'badge ' + (config.accountIsolation ? 'on' : 'off'), text: config.accountIsolation ? '账号隔离：已启用' : '账号隔离：未启用（兼容模式）' }),
				h('span', { class: 'badge ' + (config.bindingRequired ? 'on' : 'off'), text: config.bindingRequired ? '设备绑定：必须绑定到当前账号' : '设备绑定：当前未强制' })
			]));
			if (config.bindingRequired) children.push(h('p', { class: 'hint', text: '被控端需先在本站登录一次完成设备绑定，再使用本账号的 Key 连接；只复制配置不会自动完成绑定。' }));
		}
		return h('section', { class: 'card', 'aria-label': '当前账号连接配置', 'aria-busy': state.connectionLoading ? 'true' : 'false' }, children);
	}

	function renderSettings() {
		var children = [
			renderConnectionSettings(),
			h('div', { class: 'card' }, [
				h('div', { class: 'card-head' }, [h('span', { class: 'card-title', text: '账号' })]),
				h('div', { class: 'card-body' }, [
					h('div', { class: 'kv' }, [h('b', { text: '用户名' }), h('span', { class: 'mono', text: state.user.username })]),
					h('div', { class: 'kv' }, [h('b', { text: '角色' }), h('span', { text: state.user.isAdmin ? '管理员' : '普通用户' })])
				])
			])
		];
		if (!state.user.isAdmin) return children;

		var box = h('input', { type: 'checkbox', 'aria-label': '允许新用户注册' });
		box.checked = state.allowRegistration;
		box.addEventListener('change', function () {
			var epoch = accountEpoch;
			var next = box.checked;
			box.disabled = true;
			api('/admin/settings', { method: 'PATCH', body: { allowRegistration: next } })
				.then(function (data) {
					if (!state.user || epoch !== accountEpoch) return;
					state.allowRegistration = data.allowRegistration !== false;
					state.error = '';
					state.notice = '已保存 ✓';
					state.noticeError = false;
					render();
				})
				.catch(function (err) {
					if (!state.user || epoch !== accountEpoch) return;
					box.checked = !next;
					box.disabled = false;
					reportError(err);
				});
		});
		children.push(h('div', { class: 'toolbar' }, [
			h('div', { class: 'spacer' }),
			h('span', { class: 'note-line', text: '已注册账号 ' + state.userCount + ' 个' })
		]));
		children.push(h('div', { class: 'card' }, [
			h('div', { class: 'card-head' }, [
				h('span', { class: 'card-title', text: '开放注册（管理员）' }),
				h('span', { class: 'badge ' + (state.allowRegistration ? 'on' : 'off'), text: state.allowRegistration ? '已开启' : '已关闭' })
			]),
			h('div', { class: 'card-body' }, [
				h('div', { class: 'note-line', text: state.allowRegistration
					? '任何人都可以自己注册账号。关掉之后登录页不再显示注册入口，接口也会拒绝新注册。'
					: '注册已关闭。新账号只能由你在 D1 里手动创建，或临时重新打开这个开关。'
				}),
				h('label', { class: 'check', style: 'margin-top:10px' }, [box, h('span', { text: '允许新用户注册' })])
			])
		]));
		children.push(h('div', { class: 'note-line', style: 'margin-top:6px', text:
			'忘了管理员密码只能改库：UPDATE users SET password_hash = ... 或把某个账号 UPDATE users SET is_admin = 1。' }));
		return children;
	}

	// --- 主渲染 -------------------------------------------------------------
	var TABS = [
		{ key: 'peers', label: '地址簿' },
		{ key: 'discovered', label: '已发现' },
		{ key: 'accessible', label: '可访问的设备' },
		{ key: 'settings', label: '设置', countable: false }
	];

	function visibleTabs() {
		return TABS.filter(function (tab) {
			return !tab.adminOnly || (state.user && state.user.isAdmin);
		});
	}

	function tabCount(key) {
		if (key === 'peers') return state.peers.length;
		if (key === 'discovered') {
			var knownSet = {};
			state.known.forEach(function (id) { knownSet[id] = true; });
			return state.online.filter(function (item) { return !knownSet[item.id]; }).length;
		}
		var onlineSet = {};
		state.online.forEach(function (item) { onlineSet[item.id] = true; });
		return state.peers.filter(function (peer) { return onlineSet[peer.peerId]; }).length;
	}

	function renderMain() {
		var content;
		if (state.tab === 'discovered') content = renderDiscovered();
		else if (state.tab === 'settings') content = renderSettings();
		else if (state.tab === 'accessible') content = renderAccessible();
		else content = renderPeers();

		var notice = state.notice
			? h('span', { class: 'copy-hint' + (state.noticeError ? ' error' : ''), role: state.noticeError ? 'alert' : 'status', text: state.notice })
			: null;

		return h('div', null, [
			h('div', { class: 'topbar' }, [
				h('div', { class: 'brand' }, ['RustDesk ', h('span', { text: '中继控制台' })]),
				notice,
				h('div', { class: 'spacer' }),
				h('span', { class: 'who', text: state.user.displayName || state.user.username }),
				state.user.isAdmin ? h('span', { class: 'badge fav', text: '管理员' }) : null,
				h('a', {
					class: 'btn sm primary',
					text: '网页客户端',
					href: '/client',
					target: '_blank',
					rel: 'noopener'
				}),
				h('button', {
					class: 'btn sm ghost',
					text: '刷新',
					onclick: function () { if (state.tab === 'settings') loadSettings(); else loadAll(); }
				}),
				h('button', {
					class: 'btn sm ghost',
					text: '退出',
					onclick: function () {
						api('/auth/logout', { method: 'POST', body: {} }).then(function () {
							setUser(null);
							render();
						}).catch(reportError);
					}
				})
			]),
			h('div', { class: 'tabs' }, visibleTabs().map(function (tab) {
				return h('button', {
					class: state.tab === tab.key ? 'active' : '',
					text: tab.label,
					onclick: function () {
						state.tab = tab.key;
						state.error = '';
						if (tab.key === 'settings') loadSettings();
						else render();
					}
				}, tab.countable === false ? null : [h('span', { class: 'count', text: String(tabCount(tab.key)) })]);
			})),
			h('main', null, [
				state.error ? h('div', { class: 'err', text: state.error }) : null,
				h('div', { class: 'panel' }, content)
			]),
			h('footer', null, [
				'数据只存在你自己的 D1 里 · ',
				h('a', { href: 'https://github.com/luopos/rustdesk-for-cloudflare-worker', target: '_blank', rel: 'noreferrer', text: '项目源码' })
			])
		]);
	}

	function render() {
		var app = document.getElementById('app');
		clear(app);
		app.appendChild(state.user ? renderMain() : renderAuth());
	}

	// 在线状态自动刷新
	setInterval(function () {
		if (!state.user) return;
		if (state.tab !== 'discovered' && state.tab !== 'accessible' && state.tab !== 'peers') return;
		var epoch = accountEpoch;
		api('/online').then(function (data) {
			if (!state.user || epoch !== accountEpoch) return;
			state.online = data.peers || [];
			state.known = data.known || [];
			render();
		}).catch(function () { /* 静默失败，下次再试 */ });
	}, 30000);

	bootstrap();
})();</script>
</body>
</html>`
}
