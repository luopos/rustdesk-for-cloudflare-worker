<div align="right">

[English](README.en.md) | **中文** | [AI 部署提示词](docs/AI_DEPLOY_PROMPT.md)

</div>

# rustdesk-for-cloudflare-worker

**用 Cloudflare Workers 免费承载 RustDesk 服务端（hbbs/hbbr）——无需购买 VPS。**

RustDesk 客户端内置 "Use WebSocket" 模式，本项目在 Cloudflare Workers 上实现信令（`/ws/id`）与中继（`/ws/relay`）服务，你只需要一个 Cloudflare 免费账号和一个域名。

在此之上，还加了**自托管网页客户端 + WebRTC 直连**、**基于 D1 的账号控制台**，以及一批传输与解码侧的加固修复 —— 详见[下文](#本仓库相对上游新增了什么)。

基础信令/中继路径用 1.5.3 客户端验证过（1.4.3+ 可用）；账号隔离的绑定、Key 切换与原生在线状态已完成真机验证，其他跨账号场景仍建议灰度观察。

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
- `reference/` 仅在本地重新生成 protobuf 绑定时拉取上游 Rust 源码，已 gitignore，不作为本仓库内容分发。本项目将 RustDesk 的公开协议定义与实测线格式作为技术参考。以上是对仓库与工作流程的说明，不构成对是否属于衍生作品或适用许可义务的法律结论。

---

## 本仓库相对上游新增了什么

上游是一个纯信令+中继服务：原生客户端连上来，所有流量走中继，网页控制则交给 `rustdesk.com/web`。本仓库保留这条路径可用，并额外做了下面这些。

### 1. 自托管网页客户端 —— `/client`

不再依赖 `rustdesk.com/web`。浏览器打开你自己的域名，选设备，直接控制。

- WebCodecs（`VideoDecoder`）直接渲染到 canvas，不走 MSE 缓冲
- 键鼠注入，坐标按远端画面像素换算（缩放后也不会点偏）
- 快捷键按钮（Ctrl+Alt+Del、Alt+Tab、Win…）、显示器切换、分辨率/画质/FPS 控制、全屏、本地缩放
- 连接成功后自动收起左侧设备栏和顶部控制条，把空间全留给画面；页脚按钮可手动展开/收起，断开后自动恢复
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
- 可选（实验性）账号级中继隔离：显式设置 `ACCOUNT_ISOLATION='1'` 才启用，模板默认 `0`（兼容模式）。启用后每个账号有独立 Ed25519 公钥作为客户端 Key；私钥以 AES-GCM 加密保存，永不返回给客户端。公钥是公开验签/命名空间身份，不是密码或准入 secret，真正访问控制仍靠设备密码/2FA
- 登录用户可在「设置」查看并复制自己的 ID、Relay、API、Key 和客户端选项；管理员另有公开注册开关
- 启用隔离时，原生 RustDesk 客户端须先把 API Server 指向本服务并用账号登录，由登录请求声明本机 peer ID + 非空 uuid 完成绑定，再把该账号 Key 填入客户端；原生 `RegisterPk` 不带 Key，所以绑定是必需步骤，仅登录网页控制台不算绑定
- 设备绑定是声明式的（只证明账号身份，不证明设备控制权）：任意已注册账号可能抢先占用未绑定的设备 ID，设备密码仍是最终防线；本仓库不宣称已实现强多租户认证。隔离模式下 peer ID 全局独占，已被其他账号绑定的 ID 会返回 403（克隆机需换 ID）；同账号上报新 uuid 会更新归属。缺 peer ID 或 uuid 时可以登录控制端，但不会被当作被控设备绑定
- 原生 `OnlineRequest` 在线状态按账号租户范围返回；注册早于绑定的 session 会懒加载绑定并接管租户，不需要为了显示在线状态而重连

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
- **P2P 不是"连上就锁定"，而是一次竞速，可能回落到中继。** 原生客户端把 WebRTC（ICE 收集 + DTLS 握手）和中继放在同一场比赛里，只留一个优先窗口给 WebRTC，默认是 **2.5 秒**（`relay-fallback-delay`，单位秒）。跨境链路、STUN 服务器在境外、NAT 复杂时，ICE 往往来不及在窗口内完成，中继先握手成功就赢了——这是**客户端本地行为，服务端改不了**。窗口内 WebRTC 成功的那次会直连，超时的那次就走中继，所以同一对设备可能"时快时慢"
- 不做 UDP/TCP 打洞。只要 `allow-websocket` 开着，RustDesk 原生打洞分支就被关掉，而 Worker 也没有 UDP API —— 完整论证见 `scripts/check-punch-viability.mjs`
- 免费额度：日常轻中度使用足够；全天高帧率视频流约够 10 小时/天
- 延迟比原生 hbbr 略高：中继路径通常 +50~150ms
- 控制台依赖 D1；纯信令+中继可以不用 D1
- 账号级中继隔离是实验性功能，默认关闭；绑定、Key 切换和原生在线状态已完成真机验证，但声明式设备绑定不提供硬件证明，不构成强多租户认证。需完成 `0006` 迁移、显式 `CRED_KEY` 和全部被控端绑定后再灰度开启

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
npm run db:migrate                        # 包含 0006_account_keys.sql
npm run deploy
```

账号隔离默认关闭（`ACCOUNT_ISOLATION='0'`，兼容模式）。想启用（实验性）必须显式迁移：

1. 备份 D1，执行全部迁移，确认 `0006_account_keys.sql` 成功（不会把旧全局 Key 或旧设备记录回填成账号归属）。
2. 显式配置 `CRED_KEY`：账号身份根严格要求非空 `CRED_KEY`，不能依赖 `RELAY_KEY` 回退；更换它会让既有账号身份根无法解密。设备密码保险库仍沿用 `CRED_KEY` → `RELAY_KEY` 回退，两种密钥策略不要混为一谈。
3. 保持 `ACCOUNT_ISOLATION='0'`，让所有被控端先用账号登录一次完成绑定，并灰度验证。
4. 再把 `ACCOUNT_ISOLATION` 设为 `'1'` 并部署。切换后旧全局 Key 不再可用；未绑定客户端无法控制/被控制，需登录完成绑定后才能恢复。

`ACCOUNT_ISOLATION='0'` 可回滚，但回到兼容模式后不再有租户级中继隔离，且客户端需要旧全局 Key；这不是安全等价的回滚。不要把实验性隔离描述成已经完成的强多租户方案。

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
| Key | 账号「设置」页显示的个人 Key（启用账号隔离时）；旧模式填服务端全局 Key |

控制台设置页在隔离模式显示「Key（账号 Ed25519 公钥）」，兼容模式显示「Key（部署公钥）」；另有只读的「允许 WebSocket」(`allow-websocket=Y`) 与「启用 WebRTC」(`enable-webrtc=Y`)，并显示 WebSocket / 账号隔离 / 设备绑定状态。Key 为空时页面禁止整套复制并提示联系管理员。整体复制是 6 行纯文本：`ID Server` / `Relay Server` / `API Server` / `Key` / `allow-websocket=Y` / `enable-webrtc=Y`。两台设备必须填同一个账号的 Key；被控端需先在本站登录一次完成绑定。

**启用账号隔离时的原生客户端绑定顺序：**先在 RustDesk 网络设置中填入本服务的 API Server，并用目标账号登录，让登录请求声明本机 peer ID + 非空 uuid 完成绑定；被控端也必须配置同一个 API Server 并至少登录一次，否则不会绑定到账号。然后再从该账号的「设置」页复制个人 Key 和服务器配置。ID、Relay、API、Key 与选项可由所有已登录用户查看/复制；只有管理员能管理公开注册开关。

账号 Key 是公开的 Ed25519 公钥，用于租户选择与验签，**不是密码、不是凭据**；公开或泄露不构成越权。私钥只以 AES-GCM 密文保存在服务端，永不返回客户端。隔离模式真正的鉴权字段：浏览器控制端在 `/ws/id`、`/ws/relay` 升级时带 `rd_console_session` cookie；原生控制端在 `PunchHoleRequest.token` / `RequestRelay.token` 带账号 access_token；服务端校验 token/cookie 对应 userId 与 `licenceKey` 所属账号一致。原生被控端 `RequestRelay` 没有 token/设备 id，只能消费控制端鉴权通过后签发的一次性 ticket（120 秒、一次消费、绑定 account+uuid 命名空间），所以“单个公钥 + 任意 uuid”进不来。绑定仍是声明式的，只证明账号身份，不证明设备控制权；未绑定 ID 可能被其他已注册账号抢先声明，设备密码仍是最终访问控制。

注意：原生 HTTP login 上报的 uuid 是 encode64(raw)，`RegisterPk` 的 uuid 是 raw bytes；隔离模式按 `bytesToBase64(req.uuid)` 规范化后已完成真机绑定验证。原生 `OnlineRequest` 在线状态也按账号租户范围返回，注册早于绑定的 session 会懒归属，不需要为了显示在线状态而重连。

原生 `RegisterPk` 不带 Key 字段，所以“先登录绑定”不是可选项。启用隔离后，未绑定设备仍可正常 `RegisterPk`（否则登录前无法上线），但 session 账号为空：不能 punch、不能被本账号 punch、拿不到签名、也不出现在控制台设备列表；在这些设备上完成客户端登录后会写入绑定，下一次 punch 或重连注册会懒加载绑定并接管租户，无需手改配置。不要把账号个人 Key、`config.json` 的全局 `key` / `RELAY_KEY`、以及可选的 `HBBS_SIGN_SK` 签名密钥混为一谈；隔离模式完全不读 `RELAY_KEY`，拿全局 Key 发 punch 会 `LICENSE_MISMATCH`、发 `RequestRelay` 会 4001 close，`HBBS_SIGN_SK` 也只在兼容模式/无账号场景使用，隔离模式取不到账号 signer 就拒绝而不是发 unsigned pk。

隔离模式只在密码登录或 `currentUser` 的 Bearer 校验成功后写入设备归属：缺 peer ID 或 uuid 仍可登录（控制端可用）但绝不绑定；非法非空 id/uuid 返回 400；跨账号已绑定返回 403 且不签发新会话；同账号上报新 uuid 会迁移归属。合法 peer ID 为 2–64 位 `[A-Za-z0-9_-]`，uuid trim 后 1–128 字符。设备要参与 punch/被 punch/拿签名/出现在列表，还需 `account_devices` 里存在 peer_id 绑定且绑定 uuid 与本次注册一致。兼容模式完全不写 `account_devices`，旧 `client_devices` 的多账号同 ID 行为保持不变。

想走 WebRTC，还要在被控端打开 `enable-webrtc`（优先用设置界面的开关）。它属于 UI 进程维护的 LocalConfig，Windows 下写在 `%APPDATA%\RustDesk\config\RustDesk_local.toml` 的 `[options]` 段（`enable-webrtc = 'Y'`），**不在** `RustDesk2.toml`。非 `rustdesk.com` 域名下它默认是 `N`。

同一个 `[options]` 段还支持 `relay-fallback-delay = '10'`（单位秒，默认 `2.5`）——这是原生客户端在 WebRTC 与中继之间竞速时留给 WebRTC 的优先窗口。跨境、STUN 在境外或 NAT 复杂时，把窗口调大能给 ICE + DTLS 更多时间，提高 P2P 胜率，代价是回落那次要多等几秒。**这是 LocalConfig，服务端下发不了**；PC 端能改本地文件，手机 App 没有对应 UI/配置项，改不了。想用长窗口直连，可在手机上改用本项目的浏览器客户端 `/client`（直连超时写死在客户端包里，为 25 秒）。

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
- 账号隔离（实验性）需显式 `ACCOUNT_ISOLATION='1'`；客户端 Key 填账号个人 Ed25519 公钥，用于验签/命名空间身份，不是密码或准入 secret
- 账号私钥以 AES-GCM 加密落库，AAD 绑定账号与公钥；接口不返回私钥或密文。账号身份根严格要求非空 `CRED_KEY`，不能回退 `RELAY_KEY`；更换 `CRED_KEY` 会使既有账号身份根无法解密。设备密码保险库仍走 `CRED_KEY` → `RELAY_KEY` 回退，是另一套策略
- 控制端鉴权：浏览器带 `rd_console_session` cookie，原生带账号 access_token（`PunchHoleRequest.token` / `RequestRelay.token`），对应 userId 必须与 Key 所属账号一致；原生被控端靠控制端鉴权后签发的一次性 ticket（120 秒、一次消费、account+uuid 命名空间）放行
- 设备绑定是声明式的（peer ID + 非空 uuid），不证明设备控制权；设备密码/2FA 仍是最终访问控制，不宣称强多租户认证
- 兼容模式仍以 `key` / `RELAY_KEY` 作为 Relay 准入密钥；它不是原生 hbbs 的服务器公钥
- `HBBS_SIGN_SK` 是可选的全局签名密钥，只在兼容模式/未启用账号隔离时使用
- 设备密码按行绑定 AAD 加密存储；丢失其实际加密密钥（`CRED_KEY` 或回退的 `RELAY_KEY`）等于已存密码按设计不可恢复
- 默认最多 100 个在线 ID（防滥用），可用 `MAX_SESSIONS` 调整
- 建议被控端同时设置强密码或 2FA

---

## 常见问题

| 现象 | 解决 |
|---|---|
| 客户端一直不"就绪" | API Server 必须以 `https://` 开头；确认客户端日志显示 `wss://` |
| 能上线但一连就断 | 隔离模式：两端是否都用同一账号的个人 Key、该账号是否已绑定本机？跨账号会得到 `license mismatch` / `relay authentication failed`。兼容模式：两端 Key 必须与 `config.json` 的 `key` 一致。看 `npm run tail` |
| 网页说浏览器不支持 | 页面没有 WebRTC/WebCodecs —— 换 Chrome/Edge 111+，或跳出微信/QQ 内置 WebView |
| 地址簿里的设备删除后，刷新又出现 | 检查登录同一账号的各台原生客户端。开启「与最近会话同步」时，客户端可能把仍在最近会话里的设备重新加入地址簿并上传。先在各端关闭该选项，再按设备 ID 删除并刷新验证。Windows 如需手动设置，请先退出客户端，在 `%APPDATA%\RustDesk\config\RustDesk_local.toml` 的 `[options]` 下设置 `sync-ab-with-recent-sessions = 'N'`，然后重新打开。关闭后仍可手动添加和跨端同步地址簿，无需清空历史记录。 |
| 一直走中继，从不 P2P | 检查两端是否启用 `enable-webrtc`，以及 VPN、防火墙或访客网络隔离是否影响 UDP 互通。 |
| 有时 P2P、有时回落中继，同一对设备时快时慢 | ICE 连通性、建连重试和客户端竞速都可能影响结果。`relay-fallback-delay` 控制 WebRTC 的优先窗口，不限制从点击到出画面的总耗时。桌面与手机端的设置差异见上文「客户端配置」。用 `npm run tail` 按 `attemptId` 对照 `webrtc answer relayed` 和 `ice candidate forwarded`，这些事件只说明 Worker 已转发信令。同一时段的中继配对也可能属于另一条连接。请用客户端的路径标签或连接日志确认最终走的是 P2P 还是中继。 |
| 局域网两台设备互联很慢、一直「正在连接」 | Workers 没有 UDP、也拿不到客户端真实源端口，**原生 TCP/UDP 打洞在这里做不到**；局域网唯一 P2P 路径是 WebRTC（两端开 `enable-webrtc`，ICE 会自己发现 `192.168.x.x`）。优先在 `RustDesk_local.toml` 里关掉 wss 下无效的 `enable-udp-punch`/`enable-tcp-punch`/`enable-ipv6-punch`（设 N），保留 `enable-webrtc='Y'`；服务端 `PUNCH_SIGNAL_TIMEOUT_MS` 只回收僵死的 signalling 路由，不会提前触发客户端回退。要真正的 LAN 千兆直连只能在局域网内部署原生 hbbs/hbbr，详见 [docs/DEPLOYMENT.md §10](docs/DEPLOYMENT.md) |
| 中国大陆连不上 | 必须绑自己的域名（`workers.dev` 被屏蔽）；保持 `locationHint: "apac"` 并实测 ISP 线路 |
| 突然全部连不上 | 免费额度用尽，每天 UTC 0 点（北京 8 点）恢复 |

---

## 许可

[MIT](LICENSE) —— 保留上游版权 (c) 2025 lichon。协议兼容 [RustDesk](https://github.com/rustdesk/rustdesk) 客户端 WebSocket 模式。
