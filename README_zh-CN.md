<div align="right">

[English](README.md) | **中文**

</div>

# rustdesk-for-cloudflare-worker

**用 Cloudflare Workers 免费承载 RustDesk 服务端（hbbs/hbbr）——无需购买 VPS。**

RustDesk 客户端内置 "Use WebSocket" 模式，本项目在 Cloudflare Workers 上实现信令（`/ws/id`）与中继（`/ws/relay`）服务，你只需要一个 Cloudflare 免费账号和一个域名。

在此之上，还加了**自托管网页客户端 + WebRTC 直连**、**基于 D1 的账号控制台**，以及一批传输与解码侧的加固修复 —— 详见[下文](#本仓库相对上游新增了什么)。

1.5.3 客户端已验证（1.4.3+ 可用）。

---

## 上游与出处

本项目是衍生作品。如果你继续 fork，请保留署名。

| 项目 | 作用 | 许可 |
|---|---|---|
| [**lichon/hbbs-worker**](https://github.com/lichon/hbbs-worker) | **直接上游**。最初的 hbbs/hbbr Durable Object 实现、部署流程、README 结构都来自这里。 | MIT |
| [**rustdesk/rustdesk**](https://github.com/rustdesk/rustdesk) | 协议参考：`rendezvous.proto`、`message.proto`、客户端 WebSocket 模式、打洞与 WebRTC 信令语义。 | AGPL-3.0 |
| [**rustdesk/hbb_common**](https://github.com/rustdesk/hbb_common) | 协议参考：`BytesCodec`、`AddrMangle`、KX / secretbox 封包格式。 | AGPL-3.0 |

- `LICENSE` 是上游 MIT 许可，**Copyright (c) 2025 lichon**，按 MIT 要求原样保留。
- 本仓库的修改部分由其作者另行主张版权，同样以 MIT 授权。
- `reference/` 只在重新生成 protobuf 绑定时临时拉取上游 Rust 源码，已 gitignore，不在本仓库分发。本仓库没有复制 RustDesk 的 AGPL 代码 —— 协议是依据 `.proto` 定义和实测线格式重新实现的。

---

## 本仓库相对上游新增了什么

上游是一个纯信令+中继服务：原生客户端连上来，所有流量走中继，网页控制则交给 `rustdesk.com/web`。本仓库保留这条路径可用，并额外做了下面这些。

### 1. 自托管网页客户端 —— `/client`

不再依赖 `rustdesk.com/web`。浏览器打开你自己的域名，选设备，直接控制。

- WebCodecs（`VideoDecoder`）直接渲染到 canvas，不走 MSE 缓冲
- 键鼠注入，坐标按远端画面像素换算（缩放后也不会点偏）
- 快捷键按钮（Ctrl+Alt+Del、Alt+Tab、Win…）、显示器切换、分辨率/画质/FPS 控制、全屏、本地缩放
- `/client/selftest` —— 自检页，能把「浏览器不支持 WebCodecs」和「我们代码有问题」分开

### 2. WebRTC 直连，失败自动回落中继

中继不再是唯一通路。

- 复用 `/ws/id` 信令 socket 交换 offer/answer 与 trickle ICE
- **DTLS 指纹绑定到设备的 `signedId`** —— 想偷换媒体路径必然验签失败
- 可靠有序的 `bootstrap` DataChannel，60 000 字节分片与重组
- 如实上报选中的候选对：`P2P直连(IPv4/IPv6)` / `TURN中继` / `路径待确认`，并显示实测 RTT 与接收速率
- 任何失败（对端不应答、ICE 失败、通道错误）都透明回落到中继；但**密码被拒不会**偷偷换一条传输重试
- 不吹牛：对称 NAT / 企业防火墙下仍然回落中继，这是物理限制

### 3. 基于 D1 的账号控制台与客户端 API

- 注册/登录，PBKDF2 密码哈希，HttpOnly Cookie 会话
- **第一个注册的账号自动成为管理员，随后公开注册自动关闭** —— 新部署不会因为域名先被人发现就被陌生人抢注。管理员之后可以在「设置」里重新打开
- 服务器列表、地址簿、已发现设备、管理员设置
- RustDesk 原生客户端 API（`/api/ab`、`/api/peers`），桌面端地址簿能直接对接自己的域名
- 严格按用户隔离 —— 别人的设备返回 404 而不是 403

### 4. 设备密码保险库与挑战响应登录

- 设备密码以 **AES-256-GCM** 加密存储，密钥经 HKDF 从专用 secret 派生，**AAD 绑定 `userId:peerId`**：把密文搬到另一行只会解密失败，而不是泄露别人的密码
- 网页登录实现真正的 RustDesk 挑战响应：`h1 = SHA256(密码 ‖ salt)`，`proof = SHA256(h1原始32字节 ‖ challenge)` —— 不是明文
- 空密码仍然支持「被控端点击接受」流程

### 5. 不会把流冲断的中继背压

上游遇到发送缓冲满，要么当致命错误断开，要么让帧无界堆积。本仓库：

- 把发送结果分成 `ok` / `busy` / `failed`，并且**绝不打乱 FIFO** —— 中继透传的是加密字节流，乱序等于把 protobuf 流拼坏
- 每个方向维护**有界队列**（默认 64 条 / 4 MiB），用独立定时器排空，10→100 ms 退避，最后几帧不会「等下一条消息」等到天荒地老
- 预检时把「即将发送的这一帧」也算进去，但空缓冲上仍放行单个超大关键帧
- 只有**连续 15 秒毫无进展**才判定停滞并清理，慢但还活着的对端不会被误杀
- 日志里区分「队列超限」和「对端停滞」

### 6. 视频解码积压控制

- 解码器输入队列硬上限 6 帧
- 超出部分进入**有界暂存区（64 帧 / 16 MiB）**，保留完整依赖链，按 `ondequeue` 空闲续喂 —— 没有定时轮询
- 暂存区本身也溢出时，**只在关键帧边界**重同步；绝不会丢掉 delta 之后继续把后面的 delta 当有效帧喂
- 去掉了「每 3000 帧无条件 reset」这种无故打断 GOP 的行为
- 被替换掉的 decoder 迟到的 `output` / `error` / `dequeue` 回调全部隔离；断开时释放解码器

### 7. WebRTC 健壮性细节

- `end-of-candidates` 用非空 JSON 候选发出（原生端会丢弃空 wire 帧），并去重
- 单条 `addIceCandidate` 报 `OperationError`（候选不可解析、ufrag/mid 不匹配、地址不可用）不再中断整轮协商，其余 host/srflx 候选继续尝试；`InvalidStateError` 和真实的 `failed`/`closed` 仍然终止
- 分片遵循协商出来的 `sctp.maxMessageSize`，较小的 SCTP 上限不再直接把通道搞断

### 8. 浏览器侧内存有界

- 收包队列上限 256 条 / 32 MiB，超限终止通道，而不是无限吃内存
- 发送前用 `bufferedAmount` 对 4 MiB 预检，超限终止会话，而不是跳过 secretbox 序号继续发
- 传输失败会真正关闭 socket 并卸载 handler；迟到的 handler 在解密之前就退出

### 9. 诊断工具与实验

运行时不需要，但上面这些结论都是靠它们量出来的：

- `scripts/relay-bench.mjs` —— 自己配对自己的中继延迟/吞吐基准
- `scripts/do-rtt.mjs` —— 边缘 → Durable Object 往返
- `scripts/check-punch-viability.mjs` —— 在纯 WebSocket 部署下，UDP/TCP/IPv6/WebRTC 四种路径到底哪条通，附源码依据
- `scripts/make-selftest-harness.mjs` + `scripts/serve-selftest-harness.mjs` —— 在真实浏览器里对本地 bundle 跑解码自检
- `scripts/native-wire.ts`、`scripts/native-rendezvous.ts` —— 隔离的原生协议实验（BytesCodec、AddrMangle、KX v0、secretbox）。只跑回环，没有接进 Worker

---

## 限制

- **默认仍然走中继。** WebRTC 需要被控端打开 `enable-webrtc`（自建域名下默认 `N`），且 NAT 类型允许
- 不做 UDP/TCP 打洞。只要 `allow-websocket` 开着，RustDesk 原生打洞分支就被关掉，而 Worker 也没有 UDP API —— 完整论证见 `scripts/check-punch-viability.mjs`
- 免费额度：日常轻中度使用足够；全天高帧率视频流约够 10 小时/天
- 延迟比原生 hbbr 略高：中继路径通常 +50~150ms
- 控制台依赖 D1；纯信令+中继可以不用 D1

---

## 部署

完整分步说明（D1、Secret、迁移、E2E 签名密钥、调优、回滚）：**[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**

```bash
npm install
npx wrangler login
npx wrangler d1 create rustdesk-relay     # 把 id 填进 config.json
npm run setup                             # 首次运行只生成 config.json，然后退出
# 编辑 config.json：domain、key、locationHint、d1DatabaseId
npm run setup                             # 生成 wrangler.local.json 并上传 Secret
npm run db:migrate
npm run deploy
```

`config.json` 和 `wrangler.local.json` 已 gitignore，永不提交。`wrangler.json` 是共享模板，里面只有 `rust.example.com` 和全零的 D1 ID。

验证 —— 返回 `101` 说明 WebSocket 升级正常：

```bash
curl -s -o /dev/null -w "%{http_code}\n" --http1.1 \
  -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
  https://rust.example.com/ws/id
```

---

## 客户端配置（两端设备都要做）

RustDesk → 设置 → 网络 → 解锁高级网络设置：

| 配置项 | 填写内容 |
|---|---|
| **Use WebSocket** | ✅ 勾选 |
| ID 服务器 | 你的域名（不带端口和协议头） |
| 中继服务器 | 你的域名 |
| API Server | `https://你的域名`（必须带 https） |
| Key | `config.json` 里的 `key` |

想走 WebRTC，还要在被控端加 `enable-webrtc = 'Y'`（Windows 在 `%APPDATA%\RustDesk\config\RustDesk2.toml`）。非 `rustdesk.com` 域名下它默认是 `N`。

被控端显示 **"就绪"** 即注册成功。服务端日志：`npm run tail`。

---

## 多会话与性能

- 每次远程连接都会创建一个独立的 HBBR Durable Object；多个远程会话不共用视频帧缓冲。
- HBBS Durable Object 只负责上线、查询和建立中继。
- `MAX_SESSIONS` 限制的是在线设备 ID 数量，不是并发远程会话数。单个 HBBR 会话固定接收两条 WebSocket。
- 默认每条中继的发送缓冲水位 2 MiB。不压测就调大，通常只会让并发变差。

调参项见 [docs/DEPLOYMENT.md §11](docs/DEPLOYMENT.md)。

> **智能位置（Smart Placement）不是中继延迟的解法。** 它优化的是 Worker→DO 那一跳；用户体感的是客户端→DO，由 `DO_LOCATION_HINT` 决定。而且这个 Worker 还负责发控制台页面和 JS bundle，强行开智能位置反而可能让远端用户拉页面更慢。

---

## 安全

- 全程 wss（TLS）传输；Worker 只转发 WebSocket 帧
- 中继请求必须携带正确的 `key`；这里的 `key` 是本项目的 **Relay 接入密钥**，不等同于原生 hbbs 的服务器公钥
- `HBBS_SIGN_SK` 让原生客户端显示端到端加密已验证
- 设备密码按行绑定 AAD 加密存储；丢失 `CRED_KEY` 等于已存密码按设计不可恢复
- 默认最多 100 个在线 ID（防滥用），可用 `MAX_SESSIONS` 调整
- 建议被控端同时设置强密码或 2FA

---

## 常见问题

| 现象 | 解决 |
|---|---|
| 客户端一直不"就绪" | API Server 必须以 `https://` 开头；确认客户端日志显示 `wss://` |
| 能上线但一连就断 | 两端 Key 必须与 `config.json` 的 `key` 一致；看 `npm run tail` 有无 `relay authentication failed` |
| 网页说浏览器不支持 | 页面没有 WebRTC/WebCodecs —— 换 Chrome/Edge 111+，或跳出微信/QQ 内置 WebView |
| 一直走中继，从不 P2P | `enable-webrtc` 还是 `N`，或两端都是对称 NAT。界面上的路径标签会告诉你是哪种 |
| 中国大陆连不上 | 必须绑自己的域名（`workers.dev` 被屏蔽）；保持 `locationHint: "apac"` 并实测 ISP 线路 |
| 突然全部连不上 | 免费额度用尽，每天 UTC 0 点（北京 8 点）恢复 |

---

## 许可

[MIT](LICENSE) —— 保留上游版权 (c) 2025 lichon。协议兼容 [RustDesk](https://github.com/rustdesk/rustdesk) 客户端 WebSocket 模式。
