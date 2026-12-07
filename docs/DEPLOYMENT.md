# 部署手册 / Deployment Guide

本文是完整、可照抄的部署流程。仓库里**不含任何真实域名、密钥或账号信息**，所有值都需要你自己生成。

- 只想快速跑起来：看 [README](../README_zh-CN.md) 的「部署」一节。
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
| `key` | Relay 准入密钥。所有 RustDesk 客户端的 **Key** 字段都填它。生成：`node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"` |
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
2. 上传 Secret `RELAY_KEY`（= `config.json` 的 `key`）。
3. 上传 Secret `HBBS_RELAY_URL`（= `wss://<你的域名>`）。

关于 `CRED_KEY`（加密已存设备密码用的主密钥），`setup` 的取值顺序是：

```
config.json 的 credKey  →  现有 wrangler.local.json 的 CRED_KEY  →  新生成一个并写回 config.json
```

**它不会重复生成**：换一个值等于让库里所有已存设备密码失效。首次部署后请把生成的 `credKey` 当作机密保管（`config.json` 已 gitignore）。

> `wrangler.local.json` 也在 `.gitignore` 里。`wrangler.json` 是给所有人的模板，里面只有 `rust.example.com` 和全零 D1 ID。

---

## 6. 应用数据库迁移

```bash
npm run db:migrate
```

等价于 `wrangler d1 migrations apply rustdesk-relay --remote -c wrangler.local.json`。
本地调试用 `npm run db:migrate:local`。

迁移是幂等的，重复执行只会跳过已应用的版本。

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

## 7.（可选）开启端到端加密校验

不做这一步，原生客户端每次连接都会提示 *"Could not verify end-to-end encryption"*。做了之后客户端显示已验证。

```bash
node -e "const n=require('tweetnacl');const k=n.sign.keyPair();console.log('PUBLIC:',Buffer.from(k.publicKey).toString('base64'));console.log('SECRET:',Buffer.from(k.secretKey).toString('base64'))"
```

```bash
npx wrangler secret put HBBS_SIGN_SK -c wrangler.local.json
# 粘贴 SECRET 那串（88 字符）
```

然后把 **PUBLIC** 那串（44 字符）填进每个控制端 RustDesk 的 **Key** 字段。

> ⚠️ 别把 PUBLIC 和 `config.json` 的 relay `key` 搞混：前者是签名公钥，后者是中继准入密钥。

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

RustDesk → 设置 → 网络 → 解锁高级设置：

| 字段 | 值 |
|---|---|
| **Use WebSocket** | ✅ 勾选 |
| ID 服务器 | 你的域名（不带协议头、不带端口） |
| 中继服务器 | 你的域名 |
| API 服务器 | `https://你的域名`（必须带 https） |
| Key | `config.json` 里的 `key` |

### 想走 WebRTC 直连还要额外一步

自建域名下，RustDesk 的 `enable-webrtc` 默认是 **N**。被控端需要在本地配置里手动打开（手机端在 UI 里找对应开关），否则永远走中继。

配置位置（Windows）：`%APPDATA%\RustDesk\config\RustDesk2.toml`

```toml
enable-webrtc = 'Y'
```

> WebRTC 能否真正直连，取决于两端 NAT 类型。对称 NAT / 企业防火墙下仍会回落到中继——这是正常的，不是配置错误。

---

## 11. 环境变量与调优

Secret（`npx wrangler secret put <NAME> -c wrangler.local.json`）：

| 名称 | 必需 | 说明 |
|---|---|---|
| `RELAY_KEY` | ✅ | 中继准入密钥，`setup` 自动上传 |
| `HBBS_RELAY_URL` | ✅ | `wss://<域名>`，`setup` 自动上传 |
| `HBBS_SIGN_SK` | 可选 | Ed25519 私钥，开启后客户端显示已验证 |
| `CRED_KEY` | 可选 | 设备密码加密主密钥；缺省回落到 `RELAY_KEY` |

普通变量（`wrangler.local.json` 的 `vars`，或 Dashboard → Variables）：

| 名称 | 默认 | 说明 |
|---|---|---|
| `DO_LOCATION_HINT` | `apac` | DO 区域提示。**改这个才可能改善中继延迟** |
| `MAX_SESSIONS` | 100 | 在线设备 ID 上限（不是并发远程会话数） |
| `MAX_PENDING_CONNECTIONS` | 256 | 尚未完成注册的等待连接上限 |
| `MAX_RELAY_BUFFERED_BYTES` | 2 MiB | 单条中继 socket 的发送缓冲水位。交互优先保持默认；大屏/传文件可试 4 MiB |
| `MAX_RELAY_QUEUE_MESSAGES` | 64 | 每条中继方向积压的消息数上限 |
| `MAX_RELAY_QUEUE_BYTES` | 4 MiB | 每条中继方向积压的字节上限 |
| `RELAY_HANDSHAKE_TIMEOUT_MS` | 30000 | 中继两端配对超时 |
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
| `relay authentication failed` | 客户端 Key 与 `RELAY_KEY` 不一致 |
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
- [ ] `key` 足够长且随机，没有复用到别处
- [ ] `CRED_KEY` 已备份；丢失等于所有已存设备密码失效
- [ ] 被控端设置了强密码或 2FA
- [ ] 生产环境关闭 `RELAY_DEBUG_FRAMES` / `RDV_DEBUG`
- [ ] 定期 `npm audit` 与 `npm run check`
