# 更新日志

## [2026-12-08] — 中继握手竞态修复（非 P2P 中继断连）

### 修复

- 原生客户端在 `RequestRelay` 之后立刻于同一条流追发 `SignedId` 身份帧。HBBR 的 ticket/D1 鉴权是异步的，第二帧到达时 socket 仍是 `pending`，被当成第二个 Rendezvous 握手解析并以 `1003 unsupported relay handshake` 关闭，客户端表现为「连接被对方关闭」。改为按 socket 串行处理消息，角色落定后再转发身份帧。
- `handleRelayRequest` 不再把 `secure` 硬编码为 `true`，改为透传控制器的原始值。原生 hbbs 的 `relay_request_for_peer` 是原样透传；强制 true 会让没有 signed id 的一端等一个永不到达的 PublicKey。
- `readHbbsAttachment` 补读 `relayBrokerUuid`，休眠恢复后同一 punch route 不再重复 broker。
- 修正两条测试盲点：所谓「原生 relay request 路径」实际发的是 `PunchHoleRequest`，改为真发 `RequestRelay`；rebroker 测试的 target ack 改为原生 `create_relay(initiate=false)` 的真实形态。

### 验证

- 新增回归：`RequestRelay` 后立刻追发身份帧不关闭，且双向帧都能转发。
- `npm run check`：通过。
- `npm test`：21 个测试文件 / 533 项通过。
- `npm run test:native`：3 个测试文件 / 139 项通过。
- 部署后 `wrangler tail`：HBBR 会话持续收发帧，无 1003、无 1006；对比修复前「两帧后立即双端 1006」，中继会话已能稳定存活。

### 部署记录

- 生产域名：`[已脱敏]`
- Worker Version ID：`[已脱敏]`
- Web client bundle：`0a98cd3044be`（未改动）
- 线上 `/healthz`、`/`、`/client`、`/client/app.js` 均返回 200；匿名 `/api/auth/me`、`/api/online`、`/api/account/connection` 均返回 401。

## [2026-12-08] — 原生中继回退修复与网页客户端刷新

对应提交：`c830e125c72a11a393e7622e30e222f612468248`

### 新增

- 账号隔离下的 HBBR 双角色 relay ticket：控制端与被控端各自独立消费 `initiator` / `acceptor` 角色。
- WebRTC 无 answer 回退重撮合：服务端生成新 uuid、先注册 ticket，再让被控端重新 `RequestRelay`；后续确认包只透传，避免无限重撮合。
- ticket 与设备绑定复核：设备重绑、跨账号、错误 target 或显式无效 token 都不能继续使用旧票。
- WebRTC / 原生中继回归：tokenless 原生两端配对、角色重放、acceptor 先到、设备重绑、server-issued uuid 在 hbbr 无 token 配对。
- 手机网页虚拟鼠标 UI 探针和触摸状态机测试。

### 变更

- 手机网页虚拟鼠标改为 RustDesk 原生客户端风格：实体鼠标本体、左右键、中央滚轮纹理、弧形移动区、蓝色按压反馈、SVG 白色指针。
- `registerRelayAllocation` 改为返回 boolean 而不是抛错，避免 Durable Object RPC 异常变成 unhandled rejection。
- 账号签名器热缓存改成有界 LRU + TTL + D1 行指纹 + `CRED_KEY` 摘要，轮换密钥或行被篡改时 fail closed。
- punch signalling 默认寿命收紧为 45s；该值只回收僵死 signalling 路由，不决定客户端何时放弃 WebRTC 或触发中继。
- 文档补充 WebRTC 与局域网连接边界：Workers 无 UDP/TCP 打洞能力，局域网直连依赖两端 ICE 自行发现 host 候选。

### 修复

- 原生 `create_relay()` 不带 token 时被 hbbr 4001 拒绝的问题。
- 现场日志中的 `relay authentication failed: acceptor has no relay ticket`。
- 被控端在 WebRTC answer 加密握手失败后自产 uuid 抢跑、服务端无法提前发票的问题。
- 设备重新绑定后旧 relay ticket 仍可授权 acceptor 的问题。
- 图形按钮使用 `textContent` 更新状态导致 SVG 图标被清空的问题。
- 键盘按钮内部 SVG 子节点点击导致软键盘焦点丢失的问题。
- UI 冒烟脚本固定端口占用问题，新增 `UI_SMOKE_PORT`。

### 验证

- `npm run check`：通过，含 TypeScript、webclient 类型检查、控制台冒烟、打洞可行性核查和 wrangler dry-run。
- `npm test`：21 个测试文件 / 530 项通过。
- `npm run test:native`：3 个测试文件 / 139 项通过。
- `git diff --check`：通过，仅有既有 CRLF 警告。

### 部署记录

- 生产域名：`[已脱敏]`
- Worker Version ID：`[已脱敏]`
- Web client bundle：`0a98cd3044be`
- `ACCOUNT_ISOLATION=1` 保持不变。
- 线上 `/healthz`、`/`、`/client`、`/client/app.js` 均返回 200；本地与线上 app.js SHA-256 前 12 位一致。

### 已知边界

- Cloudflare Workers 没有 UDP API，也无法看到客户端真实源端口，因此原生 UDP/TCP 打洞不可用。
- 局域网 P2P 依赖 WebRTC；自建域名下 `enable-webrtc` 默认可能是 `N`，需要两端显式开启。
- 本版本未做手机真机和真实局域网原生客户端端到端复验；现场排障继续以 `wrangler tail` 中的 4001 / ticket / relay 回退日志为准。
