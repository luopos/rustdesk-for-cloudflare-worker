# 部署手册 / Deployment Guide

本文是完整、可照抄的部署流程。仓库里**不含任何真实域名、密钥或账号信息**，所有值都需要你自己生成。

- 只想快速跑起来：看 [README](../README.md) 的「部署」一节。
- 想搞清楚每一步在干什么、怎么调优、怎么回滚：看这里。

---

## 0. 你会得到什么

| 路径 | 作用 |
|---|---|
| `/ws/id` | hbbs 信令（设备注册、上线查询、打洞/中继协商、WebRTC 信令转发） |
| `/ws/relay` | hbbr 中继（按 uuid 配对两条 WebSocket，透传加密字节流） |
| `/client` | 自托管网页客户端（浏览器直接连设备、看画面、发键鼠） |
| `/client/selftest` | 解码自检页（判断是浏览器不支持 WebCodecs 还是实现有问题） |
| `/` | 控制台（账号、服务器、地址簿、已发现设备） |
| `/api/*` | 控制台与 RustDesk 客户端共用的 HTTP API |

---

## 1. 前置条件

1. **Cloudflare 账号**（免费版即可）。
2. **一个已托管在 Cloudflare 的域名**。
   > `*.workers.dev` 在中国大陆被屏蔽，且免费版无法保证中国大陆落地节点。生产用途请务必绑自己的域名。
3. **Node.js ≥ 18**（CI 用 22）。
4. 本机 RustDesk 客户端 1.4.3+（1.5.3 已验证）。

---

## 2. 安装依赖并登录

```bash
npm install
npx wrangler login
```

`wrangler login` 会在浏览器里开授权页，点 Allow。

> 无浏览器环境（服务器 / CI）改用 API Token：
> ```bash
> cp .env.example .env.cloudflare   # 填入 CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID
> ```
> 之后所有 `wrangler` 命令加 `--env-file .env.cloudflare`。
> Token 需要 `Workers Scripts:Edit`、`D1:Edit`、`Account Settings:Read` 权限。

---

## 3. 创建 D1 数据库（控制台功能必需）

```bash
npx wrangler d1 create rustdesk-relay
```

把输出里的 `database_id` 记下来，下一步要填。

> 不用控制台 / 网页客户端、只想要纯信令+中继的话，可以跳过 D1，但 `/api/*` 会报错。

---

## 4. 写 `config.json`

首次运行 `npm run setup` 会自动生成一份带说明的 `config.json` 然后退出。编辑它：

```json
{
	"domain": "rust.example.com",
	"key": "换成你自己生成的一串 20 位以上随机字符",
	"locationHint": "apac",
	"d1DatabaseId": "第 3 步拿到的 database_id"
}
```

| 字段 | 说明 |
|---|---|
| `domain` | 你的域名，不带 `https://`、不带端口、不带路径 |
| `key` | 旧模式下的全局 Relay 准入密钥（上传为 `RELAY_KEY`）。启用 `ACCOUNT_ISOLATION='1'` 时，客户端应使用账号设置页的个人 Key，而不是这份全局值。生成：`node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"` |
| `locationHint` | Durable Object 区域提示：`apac` / `apac-ne` / `apac-se` / `wnam` / `enam` / `weur` / `eeur` / `sam` / `oc` / `afr` / `me` |
| `d1DatabaseId` | D1 数据库 UUID（可选） |

> `locationHint` 决定中继 DO 落在哪个大区，**这是影响中继延迟的主要因素**。它不是固定 IP，也不保证精确到城市；已经创建过的 DO 不会因为改这个值自动搬家。

`config.json` 已在 `.gitignore` 里，永远不会被提交。

---

## 5. 生成部署配置并上传 Secret

```bash
npm run setup
```

这一步做三件事：

1. 用 `wrangler.json` 模板 + `config.json` 生成 `wrangler.local.json`（含你的域名、D1 ID、`CRED_KEY`）。
2. 上传 Secret `RELAY_KEY`（= `config.json` 的 `key`，仅兼容模式作为中继准入密钥）。
3. 上传 Secret `HBBS_RELAY_URL`（= `wss://<你的域名>`）。

关于 `CRED_KEY`（账号私钥加密主密钥；设备密码另有一套回退策略），`setup` 的取值顺序是：

```
config.json 的 credKey  →  现有 wrangler.local.json 的 CRED_KEY  →  新生成一个并写回 config.json
```

**它不会重复生成**：换一个值等于让库里所有账号身份根失效（设备密码是否受影响取决于它实际用的是 `CRED_KEY` 还是回退的 `RELAY_KEY`）。首次部署后请把生成的 `credKey` 当作机密保管（`config.json` 已 gitignore）。

密钥策略要分开看：

- **账号身份根**：启用 `ACCOUNT_ISOLATION='1'` 时严格要求非空 `CRED_KEY`，不能用 `RELAY_KEY` 共享字符串代替。
- **设备密码保险库**：仍沿用 `credential.ts` 的 `CRED_KEY` → `RELAY_KEY` 回退；设备密码实际用哪个密钥取决于部署配置，更换对应密钥会让已存密码失效。

上线前确认 `wrangler.local.json` 里有独立的 `CRED_KEY`，但不要把这两套策略写成同一条。

> `wrangler.local.json` 也在 `.gitignore` 里。`wrangler.json` 是给所有人的模板，里面只有 `rust.example.com` 和全零 D1 ID。

---

## 6. 应用数据库迁移

```bash
npm run db:migrate
```

等价于 `wrangler d1 migrations apply rustdesk-relay --remote -c wrangler.local.json`。
本地调试用 `npm run db:migrate:local`。

迁移是幂等的，重复执行只会跳过已应用的版本。启用账号隔离前，必须确认 `0006_account_keys.sql` 已执行成功；该迁移新增账号密钥与设备绑定表，不会导入旧全局 Key，也不会按旧设备记录推断所有权。

---

## 6.5 首个账号就是管理员，注册随后自动关闭

部署完直接打开 `https://你的域名/`，**用你想要的管理员用户名注册**。

- 第一个注册成功的账号会被自动设为管理员（并发注册时也只有一条能命中，不会出现双管理员）
- 紧接着系统会把公开注册开关置为关闭：此后陌生人再注册会被 `403 管理员已关闭注册` 挡住
- 想再拉人进来：管理员登录 → 设置 → 打开注册；用完记得再关回去

> 如果你是在**已经有关账号**的旧库上升级，这条自动关闭不会触发（因为管理员早就存在）。需要手动关一次：
> 管理员登录 → 设置 → 关闭注册，或者直接改 D1：
> ```bash
> npx wrangler d1 execute rustdesk-relay --remote -c wrangler.local.json \
>   --command "INSERT INTO settings (key, value, updated_at) VALUES ('allow_registration','N',strftime('%s','now')*1000) ON CONFLICT(key) DO UPDATE SET value='N'"
> ```

---

## 7.（可选）开启端到端加密校验（兼容模式）

不做这一步，兼容模式下原生客户端每次连接都会提示 *"Could not verify end-to-end encryption"*。做了之后客户端显示已验证。此全局 `HBBS_SIGN_SK` 只在 `ACCOUNT_ISOLATION != '1'` 的兼容路径生效；启用账号隔离后，每个账号使用自己的签名密钥，不应再让所有用户共用这一份。

```bash
node -e "const n=require('tweetnacl');const k=n.sign.keyPair();console.log('PUBLIC:',Buffer.from(k.publicKey).toString('base64'));console.log('SECRET:',Buffer.from(k.secretKey).toString('base64'))"
```

```bash
npx wrangler secret put HBBS_SIGN_SK -c wrangler.local.json
# 粘贴 SECRET 那串（88 字符）
```

旧全局模式下，把 **PUBLIC** 那串（44 字符）填进每个控制端 RustDesk 的 **Key** 字段。启用账号隔离时，Key 字段应填账号设置页显示的个人 Ed25519 公钥；`HBBS_SIGN_SK` 不再作为所有用户的统一 Key。

> ⚠️ 别把账号个人 Key、`HBBS_SIGN_SK` 对应的 PUBLIC、以及 `config.json` 的 relay `key` 搞混：第一个是每账号身份公钥，第二个是可选的全局面签名公钥，第三个是旧模式的中继准入密钥。

---

## 8. 部署

```bash
npm run deploy
```

成功后会打印 `Current Version ID: xxxxxxxx`。记下它，回滚要用。

> 上传体积约 1.7 MiB。网络差的时候可能卡在 `Total Upload` 之后超时——那不是代码问题，重试即可；也可以先 `npm run check` 做本地干跑确认打包正常。

---

## 9. 验证

```bash
# 1) WebSocket 升级：返回 101 即通
curl -s -o /dev/null -w "%{http_code}\n" --http1.1 \
  -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
  https://rust.example.com/ws/id
```

```bash
# 2) 健康检查
curl -s https://rust.example.com/healthz

# 3) 网页客户端 / 控制台 / 解码自检
#    浏览器打开 https://rust.example.com/client
#    浏览器打开 https://rust.example.com/client/selftest   → 标题应是 selftest PASS
```

自检页 `PASS` 说明 WebCodecs、codec 串、画布绘制、批量解码这条链在本机浏览器是通的。`FAIL` 时看页面里的 `notes`，能直接区分「浏览器不支持」和「实现有问题」。

---

## 10. 客户端配置（两端设备都要做）

### 账号隔离与原生客户端绑定（实验性，默认关闭）

模板默认 `ACCOUNT_ISOLATION='0'`（兼容模式）。账号隔离是实验性功能，绑定、Key 切换和原生在线状态已完成真机验证，但设备绑定是声明式的，不等于强多租户认证；必须显式设为 `'1'` 才启用，且需要完成下面的迁移。生产环境仍建议先让所有被控端绑定并灰度观察。

启用后，登录账号的「设置」页会显示并允许复制该账号的 ID、Relay、API、Key 与客户端选项；所有登录用户可见，管理员另有公开注册开关。Key 是账号独立 Ed25519 公钥，用于验签与账号命名空间选择，**不是密码或准入 secret**；对应私钥由服务端用 AES-GCM 加密存入 D1，永不返回客户端。公钥可以安全复制，真正访问控制仍靠设备密码/2FA。

原生 RustDesk 客户端必须先完成设备绑定：

1. 在 RustDesk 的高级网络设置里将 API Server 指向本部署的 `https://你的域名`，通过客户端登录入口用目标账号登录；登录请求会携带本机 peer ID 与 uuid，服务端在账号密码校验成功后建立声明式绑定。
2. 被控端也要配置同一个 API Server 并至少登录一次，否则不会绑定到账号。原生 `RegisterPk` 不带 Key，绑定不是可选项。
3. 再回到该账号设置页复制并填入个人 ID、Relay、API、Key 与选项。两端需使用同一账号对应的 Key/配置。

绑定只有在隔离模式下、且密码登录或 `currentUser` 的 Bearer 校验成功后才发生：缺 peer ID 或 uuid 仍登录成功但绝不绑定（可作控制端）；非法非空 id/uuid 返回 400；跨账号已绑定返回 403 且不签发新会话；同账号上报新 uuid 会迁移归属。合法 peer ID 为 2–64 位 `[A-Za-z0-9_-]`，uuid trim 后 1–128 字符。设备要参与 punch、被本账号 punch、获取签名或出现在控制台设备列表，还需 `account_devices` 中存在 peer_id 绑定且绑定 uuid 与本次注册一致。兼容模式完全不写 `account_devices`，旧 `client_devices` 的多账号同 ID 行为保持不变；隔离模式下 peer ID 全局独占，克隆机需换 ID。

隔离模式的真正鉴权字段：浏览器控制端在 `/ws/id`、`/ws/relay` 升级时带 `rd_console_session` cookie；原生控制端在 `PunchHoleRequest.token` / `RequestRelay.token` 带账号 access_token；服务端校验其 userId 与 `licenceKey` 所属账号一致。原生被控端 `RequestRelay` 没有 token 和设备 id，只能消费控制端鉴权通过后签发的一次性 ticket（120 秒、一次消费、绑定 account+uuid 命名空间），因此“单个公钥 + 任意 uuid”进不来。`RELAY_KEY`/`HBBS_SIGN_SK` 在隔离模式不参与：拿全局 Key 发 punch 会 `LICENSE_MISMATCH`、发 `RequestRelay` 会 4001 close；账号 signer 取不到时直接拒绝，不发 unsigned pk。

未绑定设备仍可正常 `RegisterPk`（否则登录前无法上线），但 session 账号为空：不能 punch、不能被本账号 punch、拿不到签名、也不出现在控制台设备列表。用户在这些设备上完成客户端登录后服务端写入绑定，下一次 punch 或重连注册会懒加载绑定并接管租户，无需手改配置。原生 `OnlineRequest` 在线状态同样按租户过滤；注册早于绑定的 session 会被懒归属，不需要为了显示在线状态而重连。绑定只证明账号身份，不证明设备控制权，任意已注册账号可能抢先声明未绑定 ID，设备密码仍是最终防线；本仓库不宣称已实现强多租户认证。仅登录网页控制台不算绑定；控制台展示的是每账号配置，不能据此推断旧全局 `config.json` 的 relay `key` 或 `HBBS_SIGN_SK` 被替换。

注意：原生 HTTP login 上报的 uuid 是 encode64(raw)，`RegisterPk` 的 uuid 是 raw bytes；隔离模式按 `bytesToBase64(req.uuid)` 规范化后已完成真机绑定验证。设备绑定仍是声明式的，启用 `ACCOUNT_ISOLATION='1'` 前仍建议用真实客户端完成灰度。

RustDesk → 设置 → 网络 → 解锁高级设置：

| 字段 | 值 |
|---|---|
| **Use WebSocket** | ✅ 勾选 |
| ID 服务器 | 你的域名（不带协议头、不带端口） |
| 中继服务器 | 你的域名 |
| API 服务器 | `https://你的域名`（必须带 https） |
| Key | 账号设置页的个人 Key（账号隔离）；旧模式填 `config.json` 的 `key` |

控制台设置页在隔离模式显示「Key（账号 Ed25519 公钥）」，兼容模式显示「Key（部署公钥）」；另有只读的「允许 WebSocket」(`allow-websocket=Y`) 与「启用 WebRTC」(`enable-webrtc=Y`)，并显示 WebSocket / 账号隔离 / 设备绑定状态。Key 为空时页面禁止整套复制并提示联系管理员。整体复制是 6 行纯文本：`ID Server` / `Relay Server` / `API Server` / `Key` / `allow-websocket=Y` / `enable-webrtc=Y`。两台设备必须填同一个账号的 Key；被控端需先在本站登录一次完成绑定。

### 想走 WebRTC 直连还要额外一步

自建域名下，RustDesk 的 `enable-webrtc` 默认是 **N**。被控端需要手动打开，否则永远走中继。优先用被控端**设置界面的开关**；它属于 UI 进程维护的 LocalConfig，Windows 下位于 `%APPDATA%\RustDesk\config\RustDesk_local.toml`（**不是** `RustDesk2.toml`）的 `[options]` 段：

```toml
[options]
enable-webrtc = 'Y'
```

> 同一 `[options]` 段还有 `enable-udp-punch` / `enable-tcp-punch` / `enable-ipv6-punch` 等原生打洞开关。但经过 wss 接入时，服务端（Cloudflare Workers）终结 TLS/WebSocket，看不到客户端真实 UDP/TCP 源端口，因此这几个开关打开也**无法**完成传统 UDP/TCP 打洞。P2P 只能靠 WebRTC/ICE 自己开 UDP socket，其余情况回落中继。

> WebRTC 能否真正直连，取决于两端 NAT 类型。对称 NAT / 企业防火墙下仍会回落到中继——这是正常的，不是配置错误。

### 局域网互联慢：能做什么、不能做什么

先说结论：**在当前 Cloudflare Workers 部署下，两台局域网设备之间无法做原生 TCP/UDP 打洞**。这不是配置问题，是架构边界：

- Workers 没有 UDP socket API，也拿不到客户端真实源端口（TLS/WebSocket 由 Cloudflare 终结，服务端看到的源地址是边缘节点）。原生 RustDesk 的 UDP NAT 测试、TCP 端口复用打洞都依赖服务端观察/转发这个源端口，在这里做不到。
- 客户端开着 `allow-websocket=Y` 时，`use_ws()` 为真，会跳过原生 `FetchLocalAddr`/`LocalAddr` 的局域网地址交换，直接走中继分支。
- 服务端通告的 `socket_addr` 只是路由令牌（文档地址 + 随机端口），不是可达的内网地址。

**局域网里唯一能绕开中继的 P2P 路径是 WebRTC**：两端各自用 ICE 收集候选（同一局域网下 host 候选就是 `192.168.x.x`），Worker 只转发 SDP 和 trickle candidate，媒体流不经过中继。前提是两端都开 `enable-webrtc`（自建域名默认 `N`，见上一节）。

针对「连接慢 / 一直显示正在连接」，可做的优化（按收益排序）：

1. **客户端**：在 `RustDesk_local.toml` 的 `[options]` 里把 wss 下无效的 `enable-udp-punch` / `enable-tcp-punch` / `enable-ipv6-punch` 关掉（设 `N`），减少无意义的打洞等待；**保留 `enable-webrtc = 'Y'`**，这是局域网唯一直连路径。客户端的 WebRTC / `request_relay`（4008）回退由它自己的计时决定，不由服务端 signalling 超时触发。
2. **中继延迟**：如果两端都在同一地区却绕远路，调 `DO_LOCATION_HINT` 才是正解——它决定 Worker→DO 那一跳的位置。
3. **服务端（次要）**：`PUNCH_SIGNAL_TIMEOUT_MS` 只限制 punch 信令 socket 的存活（默认 45s，下限 15s），用于回收僵死路由，**不会**让失败的 WebRTC 更早回退。调太小只会掐断仍在进行的 ICE trickle，不会让成功直连变快。

> 原生 hbbs/hbbr 部署（非 Workers）才支持 `FetchLocalAddr` 交换内网地址做同 LAN 直连。若确实需要局域网千兆直连且不经公网，只能在 LAN 内部署原生服务端并让客户端指过去，这超出了纯 Workers 部署的范围。

---

## 11. 环境变量与调优

Secret（`npx wrangler secret put <NAME> -c wrangler.local.json`）：

| 名称 | 必需 | 说明 |
|---|---|---|
| `RELAY_KEY` | ✅ | 兼容模式的中继准入密钥，`setup` 自动上传；隔离模式完全不读它：全局 Key 发 punch 会 `LICENSE_MISMATCH`、发 `RequestRelay` 会 4001 close |
| `HBBS_RELAY_URL` | ✅ | `wss://<域名>`，`setup` 自动上传 |
| `HBBS_SIGN_SK` | 可选 | 兼容模式的全局 Ed25519 签名私钥；隔离模式一律用账号自己的 signer，取不到就拒绝，不发 unsigned pk |
| `CRED_KEY` | 启用隔离时 ✅ | 账号身份根加密主密钥，启用账号隔离严格要求非空、不能依赖 `RELAY_KEY` 回退；更换会让既有账号身份根无法解密。设备密码保险库仍走 `CRED_KEY` → `RELAY_KEY` 回退，是独立策略 |

普通变量（`wrangler.local.json` 的 `vars`，或 Dashboard → Variables）：

| 名称 | 默认 | 说明 |
|---|---|---|
| `ACCOUNT_ISOLATION` | `0` | 实验性账号级中继隔离。`0` 为兼容模式；设为 `1` 前必须完成 `0006` 迁移、显式 `CRED_KEY`、全部被控端绑定与灰度验证 |
| `DO_LOCATION_HINT` | `apac` | DO 区域提示。**改这个才可能改善中继延迟** |
| `MAX_SESSIONS` | 100 | 在线设备 ID 上限（不是并发远程会话数） |
| `MAX_PENDING_CONNECTIONS` | 256 | 尚未完成注册的等待连接上限 |
| `MAX_RELAY_BUFFERED_BYTES` | 2 MiB | 单条中继 socket 的发送缓冲水位。交互优先保持默认；大屏/传文件可试 4 MiB |
| `MAX_RELAY_QUEUE_MESSAGES` | 64 | 每条中继方向积压的消息数上限 |
| `MAX_RELAY_QUEUE_BYTES` | 4 MiB | 每条中继方向积压的字节上限 |
| `RELAY_HANDSHAKE_TIMEOUT_MS` | 30000 | 中继两端配对超时，最小 5000 |
| `PUNCH_SIGNAL_TIMEOUT_MS` | 45000 | punch 信令 socket 在发起 punch 后的最长存活时间（15000–120000）。只管控服务端路由/alarm，**不决定**客户端何时放弃 WebRTC 或走 `request_relay`（4008）；调低不会加速成功直连，过小会掐断 ICE trickle |
| `PBKDF2_ITERATIONS` | 见代码默认 | 账号密码哈希迭代次数，调高更安全但更慢 |
| `RELAY_DEBUG_FRAMES` | 关 | 设 `1` 时记录每个方向前几帧的头部字节（排障用，别长期开） |
| `RDV_DEBUG` | 关 | 设 `1` 时输出更多信令日志 |

> 调参原则：一次只改一个，改完用 `scripts/relay-bench.mjs` 和真实会话各测一轮。盲目调大缓冲会让并发变差。

---

## 12. 观测与排障

```bash
npm run tail          # 实时日志
```

日志是单行 JSON，常用关键字：

| 日志 | 含义 |
|---|---|
| `relay socket assigned` | 中继两端配对成功 |
| `relay authentication failed` | 隔离模式下客户端 Key 与当前账号 Key 不一致，或设备未绑定（常见 `license mismatch`）；兼容模式下客户端 Key 与 `RELAY_KEY` 不一致 |
| `rendezvous authentication failed` | 信令侧账号 Key 未匹配或请求方已注册到另一账号；跨账号访问会被拒绝 |
| `relay pending queue limit reached` | 某条中继积压超过上限，会话会被主动关闭 |
| `relay send stalled` | 对端 15 秒毫无进展，判定链路已死 |
| `relay handshake timeout` | 一端连上后另一端 30 秒没来 |
| `webrtc punch forwarded` / `webrtc answer relayed` | WebRTC 信令转发正常 |

常用自检脚本（都可传域名参数，也可用 `RD_HOST` / `RD_ORIGIN` 环境变量）：

```bash
node scripts/relay-bench.mjs rust.example.com 20 300   # 中继延迟/吞吐基准
node scripts/do-rtt.mjs rust.example.com               # 边缘→DO 往返
node scripts/check-punch-viability.mjs                 # 四种 P2P 路径在当前部署下是否可行
node scripts/check-live-bundle.mjs rust.example.com     # 线上 bundle 是否含最新特性
```

---

## 13. 回滚

```bash
# 看历史
npx wrangler deployments list -c wrangler.local.json

# 回到上一个版本
npx wrangler rollback -c wrangler.local.json
```

D1 迁移**不会**随 rollback 回退。改表结构前先备份：`npx wrangler d1 export rustdesk-relay --remote --output backup.sql -c wrangler.local.json`。

启用账号隔离后想临时恢复旧行为，可把 `ACCOUNT_ISOLATION` 设为 `0` 再部署。这会让信令/中继回到兼容模式的全局 Key，**不再提供账号级租户隔离**；`account_keys` / `account_devices` 表可以保留不动，但不会自动重生账号身份根。回滚前请确认所有客户端仍能拿到兼容模式的全局 Key，否则它们会连不上。若之后重新开启隔离，客户端仍需按账号绑定流程登录。

### 账号隔离上线检查清单

- [ ] D1 已备份，`0006_account_keys.sql` 已成功执行（不会回填旧全局 Key / 旧设备归属）
- [ ] 已显式配置 `CRED_KEY` 供账号身份根使用（不能依赖 `RELAY_KEY` 回退）；设备密码保险库的 `CRED_KEY` → `RELAY_KEY` 回退是另一套策略
- [ ] 保持 `ACCOUNT_ISOLATION='0'` 时，所有被控端已用对应账号登录完成 peer ID + uuid 绑定
- [ ] 各账号已从设置页复制新的 ID/Relay/API/Key，并完成灰度验证
- [ ] 切换 `ACCOUNT_ISOLATION='1'` 后验证：跨账号连接被拒绝、未绑定设备不可控、同账号设备可正常中继
- [ ] 已记录回滚步骤（切回 `0`、恢复全局 Key），并接受回滚后不再有租户隔离

---

## 14. 成本与配额

免费版额度足够日常轻中度使用。粗算：

- 信令几乎不耗流量；
- 中继是主要开销，画质越高、FPS 越高、在线时长越长消耗越快；
- 全天高帧率视频流大约够 10 小时/天量级；
- 额度按 UTC 0 点（北京时间 8 点）重置。

**真的要走 P2P 才省钱**：WebRTC 直连成功后，视频帧不再经过 Worker。

---

## 15. 安全清单

- [ ] `config.json` / `wrangler.local.json` / `.env.cloudflare` 从未提交（`.gitignore` 已覆盖）
- [ ] `key` 足够长且随机，没有复用到别处（仅兼容模式使用）
- [ ] `CRED_KEY` 已显式配置并备份；账号身份根严格要求非空 `CRED_KEY`，丢失/更换会让账号私钥密文失效。设备密码按其实际使用的 `CRED_KEY` 或回退 `RELAY_KEY` 单独评估
- [ ] 启用账号隔离前已执行 `0006_account_keys.sql`，所有被控端完成账号登录与设备绑定，并做过灰度
- [ ] 已告知用户：账号 Key 是公开身份公钥，不是密码/准入 secret；声明式绑定不证明设备控制权，设备密码仍是最终防线
- [ ] 未把实验性账号隔离宣称为已完成的强多租户认证
- [ ] 被控端设置了强密码或 2FA
- [ ] 生产环境关闭 `RELAY_DEBUG_FRAMES` / `RDV_DEBUG`
- [ ] 定期 `npm audit` 与 `npm run check`
