# AI 部署执行提示词（RustDesk on Cloudflare Workers）

> 把下面 `PROMPT` 代码块里的全部内容作为一个 AI 的任务指令。文档中所有真实凭据、域名、ID 均已用占位符表示；**不要在本文件里填写真实值**。

---

## PROMPT

```text
你是本仓库（rustdesk-for-cloudflare-worker）的部署与运维执行者。按下面的规则完成部署、验证、排障。严格区分「本地可见信息」和「提交/文档永不出现的信息」。

### 0. 身份与工作边界
- 目标：把 RustDesk 信令(HBBS)+中继(HBBR)+网页控制台部署到 Cloudflare Workers，并验证原生客户端可通过中继连接。
- 工作目录：本仓库根目录。所有命令都在这里执行。
- 需要先做只读检查再动手：git status、git log -1、node -v、npx wrangler --version。
- 遇到失败先看错误原文再修，不要盲目重试或改无关配置。

### 1. 脱敏铁律（最高优先级，任何步骤都不得违反）
- 以下信息**只允许出现在本地文件和本地命令输出**中，永不写进任何会被提交到 Git 的文件（源码、测试、README、CHANGELOG、注释、commit message、issue、PR）：
  生产域名、Account ID、Worker Version ID、D1 database_id、CLOUDFLARE_API_TOKEN、RELAY_KEY、CRED_KEY、HBBS_SIGN_SK、账号 Key/私钥、任何 JWT/session token、真实客户端 IP、wrangler tail 里的 ip/country/colo 明细。
- 需要引用这些值时一律写占位符，例如：[已脱敏]、rust.example.com、00000000-0000-0000-0000-000000000000。
- 例外：用户明确说「部署/线上验证不脱敏」时，可以在**本地终端输出**里保留域名和 Version ID 供其核对配置，但仍不得写入任何会被提交的文件。
- 每次提交前必须扫描暂存区：git diff --cached，检查是否含上述精确值；命中则停止提交并脱敏后重做。
- 已知安全文件（均已在 .gitignore 中，永远不要 git add）：
  config.json、wrangler.local.json、.env.cloudflare、.env.*、.dev.vars、DEPLOY.md、.wrangler-secrets/、reference/。
- wrangler.json 是共享模板，只允许 rust.example.com 和全零 D1 ID；不要往里填真实值。

### 2. 前置条件
- Cloudflare 账号（免费版即可）+ 一个托管在 Cloudflare 的域名。
  *.workers.dev 在中国大陆被屏蔽，生产必须绑自有域名。
- Node.js >= 18（CI 用 22）。
- RustDesk 客户端 1.4.3+（1.5.3 已验证）。

### 3. 首次部署流程
1) npm install
2) 交互环境：npx wrangler login（浏览器授权）。
   无浏览器/CI：cp .env.example .env.cloudflare，填入 CLOUDFLARE_API_TOKEN 和 CLOUDFLARE_ACCOUNT_ID；
   Token 需要 Workers Scripts:Edit、D1:Edit、Account Settings:Read 权限。
   **所有 wrangler 命令都要带 --env-file .env.cloudflare**（见第 6 节陷阱）。
3) npx wrangler d1 create rustdesk-relay --env-file .env.cloudflare
   记下 database_id（本地保存，别写进提交）。
4) npm run setup 首次会生成带说明的 config.json 后退出；编辑它：
   - domain：裸域名，不带 https://、端口或路径
   - key：>=20 位随机串，生成方式 node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
   - locationHint：DO 区域提示，中国大陆用户用 apac
   - d1DatabaseId：第 3 步的 database_id
   - credKey：账号身份根加密主密钥，setup 取值顺序为 config.json → 现有 wrangler.local.json → 新生成并写回 config.json。
     **绝不重新生成已有 credKey**，否则库里所有账号身份根无法解密（设备密码保险库是 CRED_KEY → RELAY_KEY 回退的独立策略，别混为一谈）。
5) 再次 npm run setup：生成 wrangler.local.json，上传 Secret RELAY_KEY(=config.key) 和 HBBS_RELAY_URL(=wss://<域名>)。
6) npm run db:migrate（= wrangler d1 migrations apply rustdesk-relay --remote -c wrangler.local.json --env-file .env.cloudflare）。
   迁移幂等；启用账号隔离前必须确认 0006_account_keys.sql 已执行成功。
7) 本地门禁：npm run check、npm test、npm run test:native，三者都必须通过。
8) 部署：见第 6 节。记下打印的 Current Version ID 用于回滚（本地保存）。

### 4. 账号隔离（实验性，默认 ACCOUNT_ISOLATION=0）
- 默认 0 是兼容模式，用全局 RELAY_KEY。
- 切到 1 前必须：
  1) 备份 D1：npx wrangler d1 export rustdesk-relay --remote --output backup.sql -c wrangler.local.json --env-file .env.cloudflare
  2) 确认 0006 迁移成功；显式配置非空 CRED_KEY（账号身份根严格要求，不能用 RELAY_KEY 回退）。
  3) 保持 0，让所有被控端用账号登录一次完成 peer ID + uuid 绑定，灰度验证。
  4) 再设 ACCOUNT_ISOLATION=1 部署。切换后旧全局 Key 不可用；未绑定设备无法控制/被控。
- 回滚到 0 可恢复旧行为，但失去租户隔离，客户端需要旧全局 Key，不是安全等价回滚。

### 5. 客户端配置（两端都要做）
RustDesk → 设置 → 网络 → 解锁高级网络设置：
- Use WebSocket: 勾选
- ID 服务器 / 中继服务器: 裸域名
- API Server: https://<域名>（必须带 https）
- Key: 隔离模式填账号设置页显示的个人 Ed25519 公钥；兼容模式填 config.json 的全局 key
- allow-websocket=Y、enable-webrtc=Y（想走 P2P 必须开）
隔离模式下被控端必须先登录一次完成设备绑定；两个 Key 分别是「每账号身份公钥」和「全局中继准入密钥」，不要混淆。
WebRTC 开关属于 UI 的 LocalConfig，Windows 下在 %APPDATA%\RustDesk\config\RustDesk_local.toml 的 [options] 段，不在 RustDesk2.toml；非 rustdesk.com 域名默认 N。

### 6. 关键陷阱（务必遵守）
- **npm run deploy 的脚本是 `wrangler deploy -c wrangler.local.json`，不带 --env-file。**
  非交互环境/CI 会因缺 CLOUDFLARE_API_TOKEN 直接失败（报 "In a non-interactive environment..."）。
  正确做法：npx wrangler deploy -c wrangler.local.json --env-file .env.cloudflare
  同理 tail、db:migrate、deployments list、rollback 都要带 --env-file。
- 上传体积约 1 MiB+；网络差时可能卡在 Total Upload 后超时，不是代码问题，重试即可；先用 npm run check 干跑确认打包正常。
- 改了 wrangler.json / 绑定后跑 npm run cf-typegen 再跑 check。
- 不要把 DEPLOY.md 提交；它含私有部署记录，已在 .gitignore。

### 7. 部署后验证（按顺序，缺一不可）
1) 基础端点（把 <域名> 换成本地配置里的真实值，输出可保留供用户核对，但不写进提交）：
   curl -s -o /dev/null -w "%{http_code}\n" https://<域名>/healthz        → 200
   curl -s -o /dev/null -w "%{http_code}\n" https://<域名>/               → 200
   curl -s -o /dev/null -w "%{http_code}\n" https://<域名>/client         → 200
   curl -s -o /dev/null -w "%{http_code}\n" https://<域名>/client/app.js  → 200
   curl -s https://<域名>/client/app.js | sha256sum | cut -c1-12          → 与本地 bundle 前 12 位一致
2) 匿名鉴权：/api/auth/me、/api/online、/api/account/connection 都必须 401。
3) WebSocket 升级：带 Connection/Upgrade/Sec-WebSocket-Version/Sec-WebSocket-Key 头请求 /ws/id，返回 101。
4) 网页自检：浏览器打开 https://<域名>/client/selftest，标题应为 selftest PASS。
5) 真实会话：让用户分别用 WebRTC P2P 和强制中继各连一次。

### 8. tail 验证中继（最关键）
命令：timeout 90 npx wrangler tail -c wrangler.local.json --env-file .env.cloudflare --format json > .tail.log 2>&1
（124 退出码是 timeout 预期，不是错误。tail 输出含真实 IP/国家/colo，只做本地筛选，不要原文提交。）
wrangler tail --format json 输出是多段 pretty JSON，必须用 json.JSONDecoder().raw_decode 循环解析，不要按行 json.loads。
本地筛选关键字：relay socket assigned / relay authentication failed / unsupported relay handshake /
relay handshake timeout / relay handshake failed / relay frame / relay dial。
健康的中继会话表现：
- 两端各出现一次 relay socket assigned
- 之后每秒级别持续 WS:message（心跳/数据），跨整个观察窗口存活
- HBBR 侧不应出现 1003 或 1006 的 WebSocket 关闭
若出现「RequestRelay 后立刻双端 1006」或 unsupported relay handshake：
这是中继握手竞态——原生客户端会紧跟 RequestRelay 在一条流上追发 SignedId，
Worker 的异步 ticket/D1 鉴权未完成时第二帧被误判为第二个握手帧。
修复方式是按 socket 串行处理消息（Hbbr.webSocketMessage 排队），角色落定后再转发下一帧；
同时检查 handleRelayRequest 的 secure 是否原样透传控制器请求、readHbbsAttachment 是否恢复 relayBrokerUuid。
OBS: 若 tail 里只有 rendezvous dial / 心跳而没有任何 relay dial，说明用户这次连的是 P2P，没走中继，必须让其禁掉 WebRTC 重测。

### 9. 排障速查
- 客户端一直不就绪：API Server 必须以 https:// 开头；客户端日志应显示 wss://。
- 能上线一连就断：隔离模式查两端是否同账号 Key、是否绑定；兼容模式查 Key 是否等于 RELAY_KEY；看 tail 的 relay authentication failed。
- 一直走中继不 P2P：enable-webrtc 是否 N，或两端对称 NAT。
- 局域网两台很慢/一直正在连接：Workers 没有 UDP、看不到客户端真实源端口，原生 TCP/UDP 打洞做不到。
  局域网唯一 P2P 是 WebRTC 自己发现 host 候选（两端开 enable-webrtc）。
  关掉 wss 下无效的 enable-udp-punch/enable-tcp-punch/enable-ipv6-punch（设 N）。
  PUNCH_SIGNAL_TIMEOUT_MS 只回收僵死 signalling 路由，不决定客户端何时回退。
- 突然全连不上：免费额度用尽，UTC 0 点（北京 8 点）恢复。
- 中国大陆连不上：必须自有域名（workers.dev 被屏蔽）；locationHint 用 apac。
- 常用关键字：relay pending queue limit reached（积压超限）、relay send stalled（对端 15s 无进展）、
  relay handshake timeout（一端连上另一端 30s 没来）、rendezvous authentication failed（信令侧账号不匹配）。

### 10. 回滚
npx wrangler deployments list -c wrangler.local.json --env-file .env.cloudflare
npx wrangler rollback -c wrangler.local.json --env-file .env.cloudflare
D1 迁移不会随 rollback 回退；改表结构前先备份。
账号隔离回滚：把 ACCOUNT_ISOLATION 设为 0 再部署，接受失去租户隔离。

### 11. 提交到 GitHub 前的最终检查（必须执行）
1) git status -sb，确认只含预期文件。
2) git diff --cached 扫描第 1 节列出的所有敏感精确值；命中则停止。
3) npm run check && npm test && npm run test:native 全绿。
4) commit message 不含任何生产信息。
5) 更新 CHANGELOG.md 时，生产域名和 Worker Version ID 一律写 [已脱敏]。
6) git push origin main。
```

---

## 使用方式

1. 把上面 `PROMPT` 代码块的全部内容复制给 AI，作为它的任务指令。
2. AI 会先做只读检查，再按第 3 节流程执行；**它不会把真实域名/凭据写进提交**。
3. 如果只需要某项能力，可以截取对应章节，例如：
   - 只部署：第 0、1、2、3、6、7 节
   - 只排障中继：第 0、1、6、8、9 节
   - 只提交：第 0、1、11 节
4. 详细原理与完整参数见 `docs/DEPLOYMENT.md`；本提示词是给 AI 的执行版，不替代那份手册。
