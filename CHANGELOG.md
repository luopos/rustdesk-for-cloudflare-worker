# 更新日志

## [2026-12-31] — 网页客户端修复、建连诊断与地址簿排障

### 修复

- 网页客户端在账号隔离模式下取得账号公钥后，不再误报「无法确定服务器 Key」。隔离模式忽略 URL、已保存的服务器配置和本地缓存中的旧 Key。兼容模式下，浏览器禁用本地存储也能完成初始化。
- 网页端发送 `Ctrl+Alt+Del` 时，Windows 对端仍须启用安全注意序列（SAS），其他平台使用普通组合键。收到仅含显示器信息的更新时，保留登录时的平台和 SAS 能力。

### 诊断与排障

- WebRTC 应答和 ICE 候选转发日志区分发送成功与失败，并在可用时记录 `attemptId`。候选摘要只含类型、协议和字节数，不含原始候选行或 IP。查询已过期的打洞路由时将其移除并记录存续时间。
- 中英文 FAQ 补充了地址簿设备删除后重新出现的排查方法，包括检查同一账号各端的「与最近会话同步」设置。新增回归测试覆盖同名设备按 ID 删除、再次上报和跨端刷新，未改变服务端地址簿同步规则。
- 更正 P2P 排障说明。Worker 转发信令成功或附近出现中继配对，都不足以确定最终传输路径。请核对客户端显示或连接日志。

### 验证

- 重新构建网页客户端。`npm test` 通过 542 项，`npm run test:native` 通过 139 项，`npm run check` 通过类型检查、静态检查及 Wrangler 模拟部署。

---

## [2026-12-09] — 建连链路关联日志 / P2P 现场核验

### 新增

- hbbs punch route 与 punch socket attachment 增加随机 `attemptId`，跨 Durable Object 休眠保留。
- 中转侧用 relay UUID 尾 8 位生成 `traceId`，关联 hbbs `relay allocated` / `relay response sent` 与 hbbr `relay socket assigned`，并记录 `stageMs`、`paired`、`pairingMs`。
- `webrtc punch forwarded` / `ipv6 punch forwarded` / `webrtc answer relayed` / `native relay request brokered` 等事件带上 `attemptId` 或 `traceId` 与阶段耗时；脱敏掉原始 target/UUID/account 字段，只留可关联的非敏感后缀。

### 核验结论

- 「默认走中转」不是 Worker 代码强制：WebRTC offer→answer→ICE 的直连逻辑一直在，网关测试覆盖完整；原生端 `enable-webrtc` 属 LocalConfig（自建域名默认 N），服务端无法下发覆盖。
- 现场 tail 抓到一次真实连接：`webrtc answer relayed`（answerBytes=673，stageMs=2616）+ 双向 ICE candidate（host / srflx），确认该次走 WebRTC 直连，用户体感连接明显变快。
- 同链路出现的 `unknown relay uuid` / `acceptor has no relay ticket` 是 native 端并发准备的 relay 备胎被拒，WebRTC 胜出后不影响结果。

### 验证

- `npm run check`、`npm test`（533 项）、`npm run test:native`（139 项）、`git diff --check` 全绿。

### 部署记录

- 生产域名：`[已脱敏]`
- Worker Version ID：`[已脱敏]`
- 线上 `/healthz`、`/`、`/client`、`/client/app.js` 均返回 200；匿名 `/api/auth/me` 返回 401。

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
