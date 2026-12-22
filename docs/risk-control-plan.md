# 防风控（防封号）最佳实践调研 & doubao / longcat / mirasim 补丁方案

> 目标：把"多账号 + 自动签到 + 自动续期"这类动作里**真正会触发厂商风控**的东西找出来，对照我们三个插件逐条体检，给出可直接落地的补丁。
>
> 本文件只做调研与方案，**未修改 `packages/**` 下任何代码**，未读写任何凭据文件（`~/.config/magpie/plugin-auth.json`、`~/.creditdaddy/*` 全程未访问）。
>
> 编写日期：2026-11-01。基线：`bun scripts/check.mjs doubao|longcat|mirasim` 三者均 ✓。

---

## 0. 结论摘要（先看这 7 行）

1. **最大的风险不是"指纹不像"，而是"我们自己把请求量放大了 48 倍"**。doubao 的 `checkin` 返回了 `already` / `checked-in` 两个**不在 Magpie 合约里**的 outcome，宿主按文档一律记 `failed`，而 `failed` 每 30 分钟重问一次 —— 一个"今天已签到"的稳态账号，一天会被问 ~48 次（每次 1–2 个请求）；持续失败时是 ~96 个请求。
2. **第二大的风险是死 cookie 被当成可重试失败**。doubao 会话失效时返回 `{outcome:"failed"}`（`doubao/index.mjs:172`），于是失效当天同样 48 次重打，且用户看不到"请重新登录"。
3. **mirasim 的 `refresh` 吞掉了所有错误**（`mirasim/index.mjs:177-186`），包括自己刚构造好的 `authInvalid`（`44-48`，已成死代码）——RT 轮换后互踢不会报错，账号"假存活"到每一次请求 401。这是三插件里唯一**结构性**的凭据风险。
4. **三个插件都没有并发上限**（`package.json` 无 `maxConcurrency`，`auth` 钩子也没有），而 zcode 是 `maxConcurrency: 3 / maxAccounts: 2`。仓库里那条一手记录很说明问题：*同一出口 IP、三个账号同时用 → 405；两个没有*（`zcode/index.mjs:1749-1755` 引 Discord `01huadalang`）。
5. **签到没有抖动**，且不知道用 `until` 这个官方杠杆。`until` 是宿主给的合法调度旋钮（Qoder 用它对齐 10:00 日切），也是唯一能让"多账号不要同一秒醒"的正当手段。
6. **mirasim 连 User-Agent 都不设**，Bun 会替它发 `user-agent: Bun/1.4.4`（本机实测，见 §3.1）。doubao/longcat 至少写了固定的浏览器 UA。
7. 反过来说：**"伪造指纹去躲风控"是明确不该做的**——Magpie 维护者在 #2194 里已经拒绝为此开口子（"账号被封的代价落在用户身上"，见 §2.A12）；社区一手笔记也反复写"不要每请求随机 UA/设备码"（§2.B14）。

**最该补的三件事**：
- **① doubao 签到合约 + 失效熔断**（P0，改 1 个文件，~60 行，把稳态日请求量从 ~48 降到 1）；
- **② mirasim refresh 的三重加固**（不吞错 + 进程内单飞 + 跨进程锁，P0）；
- **③ 三插件统一 `maxConcurrency: 1` + 429/`Retry-After` 退避 + 状态台账**（P1，把"突发"和"冷却"这两件事补上）。

---

## 1. 方法与来源分级

调研方式：官方文档 / 官方仓库源码与 issue（一手）、同行开源项目的实测笔记（社区一手）、二手博客（仅作线索）。

| 等级 | 含义 | 本文标注 |
|---|---|---|
| **A** | 官方文档、官方仓库代码/注释、官方 issue 回复 | 【A】 |
| **B** | 可复现的社区实测笔记、开源项目源码内的一手观察 | 【B】 |
| **C** | 二手博客/公众号/SEO 站，仅作方向参考 | 【C】 |
| **实测** | 我在本机/本仓库跑出来的结果 | 【实测】 |
| **推测** | 没有来源，只有推理 | 【推测】 |

> 凡查不到的，本文写"未找到可靠来源"，不做补齐。

---

## 2. 外部实践清单

### 2.A Magpie 侧的官方契约（这决定了插件"能做什么"）

| # | 做法 / 事实 | 为什么有效 | 出处 | 我们是否已有 |
|---|---|---|---|---|
| A1 | `checkin` 的 `outcome` **只有 6 个合法值**：`claimed` / `done` / `ineligible` / `inactive` / `captcha` / `failed`；**抛异常或非法值一律记 `failed`** | 非法值不是"被忽略"，而是变成"可重试失败" | 【A】[provider-plugins.md#a-plugins-daily-check-in](https://github.com/yetone/magpie/blob/main/docs/subsystems/provider-plugins.md)、[usemagpie.ai/docs/plugins](https://usemagpie.ai/docs/plugins) | ❌ doubao 用了 `already`/`checked-in` |
| A2 | 签到循环：**启动后 2 分钟首查，之后每 30 分钟一次；`failed` 30 分钟后重问；其他结果当日结算** | 所以"错一次"= 一整天每 30 分钟一次 | 【A】同上 | ❌ doubao 稳态即在"错一次"状态 |
| A3 | 北京正午前的 `done`/`inactive`/`ineligible` 视为 **provisional**，30 分钟后再问，**最多 24 次/天**，直到出现 claim 或正午后的回答 | 早上签到成功也会被反复确认 | 【A】同上（`#3326`） | ❌ 三个插件都没处理 |
| A4 | `until`（RFC 3339 或 epoch ms）：声明厂商真实的日切时刻；结果**只结算到该时刻**，循环**到点才醒**；带 `until` 的早 `done` **不算 provisional** | 这是插件唯一合法、受支持的"调度杠杆"：既能对齐日切，也能做错峰 | 【A】同上；Qoder 用法见 `qoder/index.mjs:2242-2270` | ❌ 三个都没用 |
| A5 | `refresh`：**"Requests that find the token due wait for one renewal, so a vendor that spends a refresh token once never sees it twice"**，最多等 15 秒；失败时**保留原状态用旧 token 继续**；抛 `signIn:"expired"` 会标记账号且不再重试，其他错误 30 秒后重试 | 宿主已做**进程内**单飞；插件不该再刷一次 | 【A】[usemagpie.ai/docs/plugins](https://usemagpie.ai/docs/plugins) | ⚠️ mirasim 依赖宿主，但自身吞错 |
| A6 | `maxConcurrency`（1–1000）：每账号同时处理的请求数，`package.json` 的 `magpie.maxConcurrency` 或 `auth.maxConcurrency`；用户设置优先 | 把"多个 agent / 多个会话同时打一个账号"从厂商视角消掉 | 【A】同上；`zcode/package.json` 为 `{"maxConcurrency":3,"maxAccounts":2}` | ❌ 三个都没有 |
| A7 | `maxAccounts`：多少账号同时接请求，其余留作备用 | 同上，账号维度 | 【B】`zcode/index.mjs:1749-1755, 2306` 有明确注释与用法；**公开文档页未收录该字段**（文档只到 `maxConcurrency`） | ❌ 三个都没有 |
| A8 | 登录态标记：`X-Magpie-Sign-In: expired / kept / renewed`（答复前会被剥掉）；从 `fetch` 或 `provider.models` 抛 `signIn:"expired"` 等效；**401 只有在正文说"登录被撤销"（`token_revoked`/`invalid_grant`/`refresh_token_reused`）时才标账号**，`token_expired` 不标 | 区分"凭证死了"与"模型不可用"，避免 401 风暴 | 【A】[providers-accounts.md](https://github.com/yetone/magpie/blob/main/docs/subsystems/providers-accounts.md) | ⚠️ 只有 doubao `getInfo` 用了（`doubao/index.mjs:181`） |
| A9 | 上游 `Retry-After` **不会透传**给 agent（"magpie writes those"）；429/5xx 由网关决定换号/换模型 | 插件要自己读 `Retry-After` 并自己退避，别指望宿主 | 【A】同上 | ❌ 三个都没有 |
| A10 | **"Never solve a captcha"**；插件不允许解验证码 | 硬红线 | 【A】provider-plugins.md | ✅ 三个都没解 |
| A11 | **"none is made up or rotated (#1705)"** —— Trae 设备 ID 的官方口径：只报本机客户端真实的那个，其他账号各用自身设备，**从不伪造或轮换** | 官方立场：伪造指纹不是设计目标 | 【A】provider-plugins.md | ⚠️ doubao 是"算出来"的（见 §3.1） |
| A12 | 维护者明确拒绝"让请求看起来不像官方客户端"的扩展点：*"账号被封的代价落在用户身上，magpie 不打算开这个口子"* | 这是本项目对"防风控"的边界态度 | 【A】[yetone/magpie#2194](https://github.com/yetone/magpie/issues/2194) | ✅ 我们没做这类事 |
| A13 | 签到结果按 **sign-in key** 持久化（`provider|sign-in key`），**绝不按显示名**（`#254`：同名账号只有第一个会被签到） | 多账号同名是真实踩过的坑 | 【A】provider-plugins.md | ⚠️ 我们还没自建状态，暂时无此问题，但自己落盘时必须照做 |

### 2.B 同类网关 / 多账号项目怎么做

| # | 做法 | 为什么有效 | 出处 | 我们是否已有 |
|---|---|---|---|---|
| B1 | **LiteLLM**：`allowed_fails: 3` + `cooldown_time: 30`（秒）——一个 deployment 在窗口内失败超过 3 次就冷却 30 秒；`num_retries` 在 fallback 之前 | "失败几次 → 停一会儿"是最小可用的健康状态机 | 【A】[docs.litellm.ai/docs/proxy/reliability](https://docs.litellm.ai/docs/proxy/reliability) | ❌ |
| B2 | **new-api / one-api**：`RetryTimes` **默认 0（不重试）**；可重试状态码含 429；**429 默认不触发"自动禁用"，自动禁用只认 401 和额度/权限类关键词** | 429 = 暂时忙，别把账号关掉；401 = 凭证问题，才关 | 【B】[tendcode 分析（含源码 `common/constants.go`）](https://tendcode.com/subject/article/newapi-routing-retry-failover/)、[appblog 转述 Issue #2953](https://www.appblog.cn/index.php/2026/04/24/newapi-channel-failover-retry-setup-guide) | ❌ |
| B3 | **new-api**：渠道层 QPS / TPM 限流，"配得比上游实际限制略低，给突发留缓冲" | 本地限流比被上游限流便宜 | 【C】[txtmix](https://txtmix.com/posts/tech/new-api-llm-gateway)（对源码行为的概括，未见官方文档原文） | ❌ |
| B4 | **9Router**：多账号池 + 三级 fallback（Subscription → Cheap → Free） | 只解决"额度断供"，不解决风控 | 【C】多个 SEO 站口径一致（[opensourcealternatives](https://www.opensourcealternatives.to/item/9router)）。**未找到可靠一手来源（README/docs 原文）**，仅作方向 | — |
| B5 | **opencode 的 auth 插件体系**：`loader` 每账号一次、登录变更后重跑；`fetch` 里签名+续期 | 这就是 Magpie 沿用的模型；插件不该在 `loader` 里做重活 | 【A】[usemagpie.ai/docs/plugins](https://usemagpie.ai/docs/plugins) | ✅ 三插件都只在 `loader` 里拼头 |
| B6 | **zcode**：`maxConcurrency:3` / `maxAccounts:2`；429 且 code ∈ {3008,3009} 或文案含 "concurrency limit exceeded" 时，按 **`[250,500,900,1600,2800,4000]` ms 各 ±25% 抖动**重问，约 10 秒后放弃并回 429 | "先等再放弃"，把"瞬时并发上限"和"账号被限"分开 | 【A】本仓库 `zcode/index.mjs:1748-1824` | ❌ |
| B7 | **zcode**：`3012 / "request has been blocked due to unusual activity"` → 判定**账号被风控**，让账号 rest 并切组内其他 provider；阿里云边缘防火墙页 → 判定**IP 被墙**，提示换网络/代理 | 两类拒绝要分开：账号级 vs 出口级 | 【A】`zcode/index.mjs:1853-1884` | ❌ |
| B8 | **qoder**：设备身份按账号稳定派生、一次生成长期复用（`machineId = randomUUID()`，`qoder/index.mjs:340,437`）；`Cosy-Machine*` 六头齐全且分场景（chat 与中心 API 头集不同，`165-174`） | 设备"稳定 + 形似官方"是基础卫生 | 【A】`qoder/index.mjs:120-174` | ❌ |
| B9 | **trae**：设备 ID **登录时生成一次、之后每请求都带**；注释原文：*"a fresh one each time is what the relays saw requests dropped for"*；账号在 19 位 ID 上被拒（9074）、16 位被接受（`#194`） | 反面证明：轮换设备 = 请求被丢 | 【A】`trae/index.mjs:310-337` | ⚠️ doubao 稳定但来源不是真实值 |
| B10 | **trae**：P-256 设备密钥 + `DeviceProof`（ECDSA-SHA256）绑定 refresh token | 厂商把"设备"绑到续期上，换设备/换进程续期会被识破 | 【A】`trae/index.mjs:339-349, 528-573` | n/a |
| B11 | **workbuddy**：**从不消耗桌面端 refresh token**（"its refresh token is never spent for a refusal, which would sign the app itself out"）；并在续期失败后**重读一次 auth**，若别人已存新 token 就直接用（`newer()`） | 这是"跨进程互踢"的现成解法，不靠锁 | 【A】`workbuddy/index.mjs:2001-2055, 2017-2020` | ❌ mirasim 没有 |
| B12 | **qoder2api-hub**（社区实测笔记）：顺序是 **出口 > 身份 > 调度 > 请求整形**；"数据中心 IP 无法用协议头伪装成住宅 IP"；多账号**每账号粘一条出口**，别所有号共用一个 IP | 层级：伪装头几乎无用，出口与节奏才是主因 | 【B】[risk-control-playbook.md](https://github.com/shuishuipingan/qoder2api-hub/blob/main/docs/risk-control-playbook.md) | ❌（插件层也做不到） |
| B13 | **qoder2api-hub**：账号冷却 `cooldown_until`、**模型级**冷却 `model_cooldowns`、硬错误熔断 `breaker_until`（**连续 3 次硬失败 → 30 分钟起，封顶 6 小时**）、未知错误降权 `degrade_until`；429 只冷却该模型不拖垮整号 | 冷却要**分级 + 分粒度**，否则一个模型被限就把整号停了 | 【B】[risk-control-and-queueing.md](https://github.com/shuishuipingan/qoder2api-hub/blob/main/docs/risk-control-and-queueing.md) | ❌ |
| B14 | **qoder2api-hub**：反面清单 —— *"每请求随机 UA / 设备码 / X-Machine-ID —— 稳定设备突然变'多台设备'，风险评分上升"*；*"排队失败后秒级重试 —— 直接放大队列压力"* | 这两条正是我们最需要写进"不建议做"的 | 【B】同上 | — |

### 2.C 通用反滥用 / 可靠性工程

| # | 做法 | 为什么有效 | 出处 | 我们是否已有 |
|---|---|---|---|---|
| C1 | **指数退避 + Full Jitter**：`sleep = random(0, min(cap, base * 2^n))`；AWS 的模拟里 100 个竞争客户端，加抖动后**调用次数减少一半以上** | 去同步：让重试不要撞在同一时刻 | 【A】[AWS Architecture Blog: Exponential Backoff And Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/) | ❌ |
| C2 | **single-flight**：*"only one execution is in-flight for a given key at a time. If a duplicate comes in, the duplicate caller waits for the original to complete and receives the same results"* | 同 key 的并发调用合并成一次 | 【A】[golang.org/x/sync/singleflight](https://pkg.go.dev/golang.org/x/sync/singleflight) | ⚠️ 宿主对 `refresh` 做了（A5），插件内没有 |
| C3 | **单次有效令牌的刷新必须串行化**：多个持有者并发刷同一个"刷后即焚"的 refresh token，会触发重用告警 / 掉线 | 这是 OAuth 生态的通识（trae/workbuddy 都按此实现） | 【A】A5 + B11；【C】补充描述见 [cnblogs magpie 综述](https://www.cnblogs.com/itech/p/23463165)（提到"采用文件锁串行化单次 Refresh Token 刷新"，但**官方文档未确认跨进程文件锁**） | ❌ |
| C4 | **`Retry-After` 优先于自算退避**（有则用，无则退避） | 厂商说的等待时间最准 | 【A】A9 + C1 | ❌ |
| C5 | **抖动 cron**：批量任务随机启动、随机间隔，避免同步 | 固定间隔 = 最典型的机器特征 | 【B】[socks5ip 观察文章](https://github.com/socks5ip/socks5ip-content/blob/main/articles/basics/dailiip-huanip-vs-fenghao-xingwei-2026.md)（"同一批操作节奏整齐划一：固定间隔、固定顺序、固定时长，这是最典型的机器特征"） | ❌ |
| C6 | **账号健康状态机**：`ok → degraded → rested → expired`，恢复要"慢探测"（如 30 分钟后单次试探） | 避免"一次失败就永久停"或"失败就狂重试"两个极端 | 【B】B1 + B13 | ❌ |
| C7 | **出口 IP 一致性 > 出口多样性**（个人 2–3 个账号） | 出口频繁变 = 画像断裂；同出口多账号并发才是问题 | 【B】B12 + 仓库内一手记录（`zcode/index.mjs:1752-1754`：3 账号同 IP → 405，2 个没被拒） | n/a（插件不可见） |

### 2.D 明确"查不到"的部分

| 问题 | 结论 |
|---|---|
| 豆包 web 端 `web_id` / `tea_uuid` 的真实生成规则、位数与校验 | **未找到可靠来源**（无官方文档、无可引用的逆向分析）。因此本方案**不建议**去"改形状更像真实值" |
| MiraSim 的 refresh token 是否轮换、轮换后旧的立即失效吗 | **未找到官方文档**。代码接受并使用服务端返回的新 `refresh_token`（`mirasim/index.mjs:59`），**只能推断"很可能轮换"** |
| Magpie 插件宿主是"每进程一个"还是 GUI/CLI 共享 | **官方文档未说明**（`plugin-runtime.md` 只讲宿主何时启动）。本方案按"多进程可能同时存在"设计，这在单进程下也安全 |
| Qoder / Trae / ZCode / WorkBuddy / MiniMax 官方是否公开多账号政策 | **未找到**；能找到的多为社区实测与厂商 ToS 的笼统限制 |
| 9Router 的一手 README/docs 原文（多账号限流细节） | **未找到可靠一手来源**，只有二手介绍 |

---

## 3. 我们三个插件的逐项体检

### 3.1 设备身份 / 指纹

| 插件 | 结论 | 证据 |
|---|---|---|
| doubao | **有，但来源可疑**。`deviceIdsFor(uid)` = `sha256("doubao-dev:" + uid)` 前 8/16 字节映射成数字，`web_id = "76" + 8 位`、`tea_uuid = 16 位`；`device_id` 恒为空串。**稳定性 ✅**（同 uid 恒定，不随请求变）；**真实性 ✗**（值是算出来的，不是任何真实客户端的注册值）。**uid 缺失时所有账号共用同一组值**（seed 变成 `"anonymous"`）—— 这一点在"一台机器一个浏览器 profile"的语境下其实**不算错**，但把 `uid` 当 seed 会在 uid 存在时制造"一台机器 N 台设备"。 | `doubao/index.mjs:40-45`（派生）、`47-50`（`device_id: ""`）、`170`/`180`（读 `auth?.uid`，可能为空） |
| longcat | **没有设备头**，只有固定 UA + 固定 `m-appkey`。只读接口，风险低。 | `longcat/index.mjs:17-32` |
| mirasim | **没有设备头，而且连 UA 都没设** → Bun 代发 `user-agent: Bun/1.4.4`（本机实测）。这是三个插件里最"扎眼"的指纹：一个 Bearer 令牌的调用方自称是 Bun。 | `mirasim/index.mjs:20-32`（`jget` 只加 Authorization/Accept）、`139-147`（loader 同）、`37-42`（refresh 同）；【实测】`bun -e` 起本地 http server 打一次，收到 `user-agent: Bun/1.4.4` |

> 关于 `uid`：仓库里 `autoclaw/index.mjs:716-721` 的注释直说"**没有 uid 的旧账号**"，说明 uid 在 `api` 型登录里并不保证存在。doubao 的两处 `auth?.uid || ""` 会静默退化成共用 `"anonymous"`。

### 3.2 refresh 单飞（进程内）与跨进程互斥

| 插件 | 进程内单飞 | 跨进程互斥 | 证据 |
|---|---|---|---|
| doubao | n/a（cookie 无续期） | n/a | — |
| longcat | n/a | n/a | — |
| mirasim | **靠宿主**（A5，宿主保证"一次只跑一个"）；插件自身无任何保护 | **无**。`refresh` 直接 `fetch(AUTH_REFRESH_URL)`，两个进程（GUI+CLI）会各花一次 refresh token；服务端若轮换，后到者必 401 → 账号被判 expired | `mirasim/index.mjs:35-60`（刷新）、`177-186`（钩子） |

### 3.3 请求限速 / 并发上限 / 401-429 退避

| 插件 | 并发上限 | 限速 | 429 / Retry-After | 401/403 | 非 JSON / 5xx |
|---|---|---|---|---|---|
| doubao | ❌ 无 | ❌ 无 | ❌ 无任何分支；429 的 HTML 会在 `JSON.parse` 抛 `SyntaxError`（`113`），或以 `HTTP 429` 进 `auth:false`（`87`）→ 都变 `failed` → 30 分钟后再来 | ⚠️ 只认业务码 `710012001`（`20, 89, 115`），HTTP 401/403 当"不可解析"处理 | ❌ 见左 |
| longcat | ❌ 无 | ❌ 无 | ⚠️ 429 落到 `!res.ok` 的通用 `HTTP 429`（`77`），无 `Retry-After`、无冷却 | ✅ 401/403 → `authExpired`（`76`），业务码 401 → 同（`80`） | ✅ 有 `catch(() => null)`（`78`） |
| mirasim | ❌ 无 | ❌ 无 | ⚠️ 有专门分支但只回一句 warning（`160-162`），不记忆、不退避，下次继续打 | ✅ `/auth/me` 401 → expired（`156`）、`/v1/limits` 401 → expired（`159`） | ✅ `catch(() => null)`（`157`） |

### 3.4 签到调度的抖动

| 插件 | 抖动 | 证据 |
|---|---|---|
| doubao | ❌ 无，且**没有 `until`** → ①所有账号同一秒被唤醒；②正午前的 `done` 会被 provisional 机制再问最多 24 次 | `doubao/index.mjs:107-122` |
| longcat | n/a（恒 `ineligible`，无网络请求） | `longcat/index.mjs:124-126` |
| mirasim | n/a（恒 `ineligible`） | `mirasim/index.mjs:148-150` |

### 3.5 封禁/异常信号识别与账号 rest/冷却

| 插件 | 识别的异常信号 | 是否 rest / 冷却 | 证据 |
|---|---|---|---|
| doubao | 仅 `710012001`（登录失效）+ 任意 `code !== 0` | ❌ 不记忆、不冷却；失效当天反复打 | `20, 89, 115-116, 172` |
| longcat | 401/403、业务 `code 401`、其他 `code !== 0` | ❌ | `76-81` |
| mirasim | 401、429、`suspended`（只在 `exceeded` 里算，不告知宿主） | ❌ | `105, 155-163` |

### 3.6 出口 IP 一致性 / 代理感知

三个插件都**不感知出口，也不该感知**：插件拿不到本机出口 IP，去调第三方 echo 服务反而会把"签到"变成"外联探测"，并且与凭据同进程，属于自找麻烦。这一项**判定为"设计正确，无需补"**，只在 README/文档里提示用户"多账号尽量走同一个稳定出口"。

### 3.7 账号健康状态与恢复探测

三个插件都是**无状态**的：没有落盘、不跨调用记忆、不区分"暂时失败"与"凭证已死"。宿主的 `plugin-checkin.json` 只记签到结果（且只按合约的 6 个 outcome 理解），不能代替插件自己的冷却/健康台账。

### 3.8 汇总表（机制 × 三插件 × 证据 × 严重度）

| 机制 | doubao | longcat | mirasim | 证据（file:line） | 严重度 |
|---|---|---|---|---|---|
| 签到 outcome 合规（A1） | ❌ `already`/`checked-in` | ✅ `ineligible` | ✅ `ineligible` | `doubao:110,118,121`；`longcat:124-126`；`mirasim:148-150` | **高** |
| 失效凭证不反复重试（A2/A8） | ❌ ~48 次/天 | ✅（无签到） | ⚠️ 401 反复 | `doubao:172`；`mirasim:155-159` | **高** |
| refresh 跨进程互斥（C3） | n/a | n/a | ❌ | `mirasim:177-186` | **高** |
| refresh 不吞错（A5） | n/a | n/a | ❌（`authInvalid` 成死代码） | `mirasim:44-48, 177-186` | **高** |
| 并发上限（A6） | ❌ | ❌ | ❌ | 三个 `package.json` 的 `magpie` 块 | 中 |
| 429 / `Retry-After` 退避（A9/C1） | ❌ | ⚠️ 通用错误 | ⚠️ 仅 warning | `doubao:52-73,113`；`longcat:77`；`mirasim:160-162` | 中 |
| 签到抖动 / `until`（A3/A4） | ❌ | n/a | n/a | `doubao:107-122` | 中 |
| 设备身份一致性（A11/B9） | ⚠️ 稳定但来源自造 | ✅ 固定 UA | ❌ Bun 默认 UA | `doubao:40-45,47-50`；`longcat:17-32`；`mirasim:20-32`【实测】 | 中 |
| 异常信号识别（401/403/405/风控文案） | ⚠️ 仅登录码 | ⚠️ 仅 401/403 | ⚠️ 仅 401/429 | `doubao:20,89,115`；`longcat:76-81`；`mirasim:155-163` | 中 |
| 状态台账 / 健康状态机（C6） | ❌ | ❌ | ❌ | 三插件均无落盘 | 中 |
| 非 JSON / 5xx 容错 | ❌（`JSON.parse` 裸调） | ✅ | ✅ | `doubao:113`；`longcat:78`；`mirasim:157` | 中 |
| 出口 IP 一致性 / 代理感知（B12） | —（不该做） | — | — | 插件层不可见，正确留白 | 低 |

---

## 4. 补丁方案

> 所有片段：ESM、零依赖、只用 `node:fs` / `node:os` / `node:crypto` / `node:path` + `fetch`，风格对齐现有三插件（**无分号、双引号、2 空格**）。
> 所有状态一律落在 `~/.config/magpie/<provider>-state.json`（`$XDG_CONFIG_HOME` 优先），**绝不写 `plugin-auth.json`**。
> 标注了"行号替换"的片段是**就地改**（替换原文对应语句），其余是可直接追加的完整函数/常量。全部片段已用 `Bun.Transpiler` 校验过语法（17/17 通过）。

### 4.0 三个插件共用的两段小工具（复制进各自 `index.mjs`）

Magpie 的插件是单文件（每个导出函数都被当成插件，helper 不能跨文件导出），所以这段要在每个插件里内联一份。

**（a）状态台账：只存计数与时间戳，不存任何凭据**

```js
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname } from "node:path"

// 插件自己的台账，和 plugin-auth.json 分开：那边是凭据，这边只是计数与时间。
// 路径与 autoclaw-usage.json 一致（~/.config/magpie，$XDG_CONFIG_HOME 优先）。
function statePath(provider) {
  const override = process.env[`MAGPIE_${provider.toUpperCase()}_STATE`]
  if (override) return override
  const dir = process.env.XDG_CONFIG_HOME ? `${process.env.XDG_CONFIG_HOME}/magpie` : `${homedir()}/.config/magpie`
  return `${dir}/${provider}-state.json`
}

// 每次都读盘：GUI 与 CLI 可能是两个进程，内存缓存会互相覆盖。
function stateRead(provider) {
  try {
    const v = JSON.parse(readFileSync(statePath(provider), "utf8"))
    if (v && typeof v === "object" && typeof v.accts === "object") return v
  } catch {}
  return { accts: {} }
}

// 临时文件 + rename：并发写不会留下半份文件；mode 0600 与 magpie 其他文件一致。
function stateWrite(provider, st) {
  try {
    const p = statePath(provider)
    mkdirSync(dirname(p), { recursive: true })
    const tmp = `${p}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(st), { mode: 0o600 })
    renameSync(tmp, p)
  } catch {}
  return st
}

// 读-改-写。写入都是"一天几次"的量级，读一次盘的代价可以忽略。
function stateUpdate(provider, fn) {
  const st = stateRead(provider)
  try {
    fn(st.accts)
  } catch {
    return st
  }
  return stateWrite(provider, st)
}
```

**（b）账号键：有 uid 用 uid，没有就用凭据哈希（绝不用显示名）**

```js
// 官方文档：签到结果按 sign-in key 存、绝不按显示名（同名账号只有第一个会被签，plugins#254）。
// 我们复用自己的台账时同样按 uid，没有 uid 的旧账号退化成凭据哈希（autoclaw 同款做法）。
function accountKeyOf(provider, auth) {
  const uid = String(auth?.uid ?? "").trim()
  if (uid) return `uid:${uid}`
  const secret = String(auth?.key ?? auth?.refresh ?? "")
  return `${provider}:${createHash("sha256").update(secret).digest("hex").slice(0, 16)}`
}
```

**（c）可选的跨进程锁（只有 mirasim 需要）**

```js
import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs"
import { dirname } from "node:path"

// O_EXCL 原子创建：同一台机器上两个 magpie 进程只会有一个拿到。
// 只对本地盘有效（网络盘上 O_EXCL 不保证），但 magpie 的配置目录就是本地盘。
function lockAcquire(path, staleMs = 30_000) {
  const take = () => {
    try {
      mkdirSync(dirname(path), { recursive: true })
      closeSync(openSync(path, "wx", 0o600))
      return true
    } catch {
      return false
    }
  }
  if (take()) return true
  // 上一个持锁进程崩在续期中途：过期锁清掉再试一次
  try {
    if (Date.now() - statSync(path).mtimeMs < staleMs) return false
    unlinkSync(path)
  } catch {
    return false
  }
  return take()
}

function lockRelease(path) {
  try {
    unlinkSync(path)
  } catch {}
}
```

---

### 4.1 【P0】doubao：签到合约修正 + 抖动 + 失效当日熔断

**影响**：把"今天已签到"的稳态从 **~48 次 look（每天）/ 1–2 请求每次** 降到 **每天 1 次**；会话失效当天从 ~48 次降到 1 次（第二次起被台账拦下，0 请求）；顺手让 `credit` / `streak` 出现在用量卡片上。
**成本**：低（1 个文件，~60 行，无新依赖）。
**文件**：`packages/doubao/index.mjs`

#### (1) outcome 词表对齐 A1

| 现状 | 改成 |
|---|---|
| `{ outcome: "already" }`（`110`） | `{ outcome: "done", ...settled(key) }` |
| `{ outcome: "already" }`（`118`，幂等） | `{ outcome: "done", ...settled(key) }` |
| `{ outcome: "checked-in" }`（`121`） | `{ outcome: "claimed", credit: amount, streak: days, ...settled(key) }` |
| `{ outcome: "ineligible" }`（`111`） | 保留 `ineligible`，补 `...settled(key)`（否则正午前会被 provisional 再问 24 次，A3） |
| `{ outcome: "failed", ... }`（`116`/`172`） | 保留 `failed`，**不加 `until`**（要保留 30 分钟重试） |

#### (2) 加"下一个北京零点 + 账号级固定抖动"

```js
const DAY_MS = 86_400_000
const JITTER_MAX_MS = 15 * 60_000

// 下一个北京零点（UTC+8），毫秒。豆包的日切是北京零点（活动按自然日发），
// 用 until 明确告诉 magpie：今天到此为止，X 点后再来。
function nextBeijingMidnight(now = Date.now()) {
  const dayStart = Math.floor((now + 8 * 3600_000) / DAY_MS) * DAY_MS
  return dayStart + DAY_MS - 8 * 3600_000
}

// 账号级固定抖动：同一账号每次算出的偏移相同，进程重启不重排（≠ 随机）。
// 15 分钟内错峰，多账号不会在同一秒醒来；晚 15 分钟签到对体验无影响。
function jitterOf(accountKey) {
  return createHash("sha256").update(`doubao-jitter:${accountKey}`).digest().readUInt32BE(0) % JITTER_MAX_MS
}

// 结算到下一个北京零点（+抖动）。只给 claimed / done / ineligible / inactive 用；
// failed 必须不带给，否则丢掉"30 分钟后重试"。
function settled(accountKey) {
  return { until: new Date(nextBeijingMidnight() + jitterOf(accountKey)).toISOString() }
}

function beijingDay(now = Date.now()) {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10)
}
```

#### (3) 让 `fetchDoubaoStatus` 把 HTTP 说清楚

现在的 `87` 行把"非 JSON"和"HTTP 错误"混成了 `auth:false`，`113` 行还会在 429 的 HTML 上抛 `SyntaxError`。改成：

```js
async function readJson(res) {
  const text = await res.text()
  try {
    const v = JSON.parse(text)
    return v && typeof v === "object" ? v : null
  } catch {
    return null
  }
}

async function fetchDoubaoStatus(cookie, accountKey, deviceSeed) {
  const res = await postJson(apiUrl(DETAIL_URL, deviceSeed), cookie, { campaign_group_code: CAMPAIGN_GROUP })
  const body = await readJson(res)
  const http = res.status
  if (body && Number(body.code) === LOGIN_INVALID) return { http, auth: false, loginInvalid: true }
  if (http === 401 || http === 403) return { http, auth: false, loginInvalid: true }
  if (!body) return { http, auth: false, unexpected: true, code: `HTTP ${http}` }
  const task = findCheckinTask(body)
  const c = task?.daily_checkin || {}
  return {
    http,
    auth: Number(body.code) === 0,
    code: Number(body.code),
    checkin: task
      ? {
          checkedIn: c.checked_in_today === true,
          continuousDays: Number(c.continuous_days) || 0,
          lastDate: typeof c.last_checkin_date === "string" ? c.last_checkin_date : null,
          rewardAmount: Number(c.reward?.reward_amount) || 0,
        }
      : null,
    totalAmount: Number(body.data?.progress?.total_amount) || 0,
  }
}
```

> `getInfo` 也要跟着改：`!st.auth` 时按 `st.loginInvalid` 决定回 `signIn: "expired"`（现在是所有异常都回 expired，会把 429 也当成掉登录）。

#### (4) `checkinDoubao` 重写（含当日熔断）

```js
async function checkinDoubao(cookie, accountKey, deviceSeed) {
  const seen = stateRead("doubao").accts[accountKey] ?? {}

  // 同一会话今天已被判失效：不再打接口。
  // 否则宿主会每 30 分钟拿同一个死 cookie 再问一次，一天约 48 次。
  // cookie 一换 accountKey 就变，用户重新捕获后立刻恢复正常。
  if (seen.authExpiredOn === beijingDay()) {
    return { outcome: "failed", message: "豆包会话已失效（今日不再重试），请重新捕获 Cookie" }
  }

  const st = await fetchDoubaoStatus(cookie, accountKey, deviceSeed)
  if (st.loginInvalid) {
    stateUpdate("doubao", (accts) => {
      accts[accountKey] = { ...(accts[accountKey] ?? {}), authExpiredOn: beijingDay(), seenAt: new Date().toISOString() }
    })
    return { outcome: "failed", message: "豆包会话已失效，请重新捕获 Cookie" }
  }
  if (st.unexpected) return { outcome: "failed", message: `豆包接口异常（${st.code}）` }
  if (!st.checkin) return { outcome: "ineligible", message: "当前账号无签到任务（活动未开放或企业账号不支持）", ...settled(accountKey) }
  if (st.checkin.checkedIn) return { outcome: "done", streak: st.checkin.continuousDays, ...settled(accountKey) }

  const res = await postJson(apiUrl(CHECKIN_URL, deviceSeed), cookie, { scene: CAMPAIGN_GROUP })
  const body = await readJson(res)
  if (!body) return { outcome: "failed", message: `签到接口未按预期答复（HTTP ${res.status}）` }
  const code = Number(body.code)
  if (code === LOGIN_INVALID) {
    stateUpdate("doubao", (accts) => {
      accts[accountKey] = { ...(accts[accountKey] ?? {}), authExpiredOn: beijingDay(), seenAt: new Date().toISOString() }
    })
    return { outcome: "failed", message: "豆包会话已失效，请重新捕获 Cookie" }
  }
  if (code !== 0) return { outcome: "failed", message: `${body.msg || body.message || "签到失败"}（code ${code}）` }
  const d = body.data || {}
  if (d.idempotent === true) return { outcome: "done", ...settled(accountKey) }
  const credit = Number(d.reward_amount) || st.checkin.rewardAmount || 200
  const streak = Number(d.continuous_days) || st.checkin.continuousDays + 1
  return { outcome: "claimed", credit, streak, message: `签到成功，+${credit} 额度（连续 ${streak} 天）`, ...settled(accountKey) }
}
```

对应地把 `auth.checkin` 改成按账号键调用（这里写成独立函数，便于单测；`auth` 钩子里一行 `checkin: doubaoCheckinHook` 即可）：

```js
async function doubaoCheckinHook(getAuth) {
  const auth = await getAuth()
  if (!auth?.key) return { outcome: "failed", message: "未提供豆包会话 Cookie" }
  const accountKey = accountKeyOf("doubao", auth)
  // deviceSeed 与"台账键"是两件事：设备 ID 必须长期稳定（换 cookie 也不能换设备），
  // 目前仍是 auth.uid（没有就退化成 ""，所有账号共用一组值 —— 见 §3.1/§4.6）。
  const deviceSeed = String(auth.uid ?? "")
  try {
    return await checkinDoubao(String(auth.key), accountKey, deviceSeed)
  } catch (e) {
    // 网络异常/超时：保持 failed（30 分钟后再试是合理的），但说清楚不是凭证问题
    return { outcome: "failed", message: `签到请求失败：${e?.message ?? e}` }
  }
}
```

> 关键约束：**`accountKey` 不能当 `deviceSeed` 用**。`accountKey` 在 cookie 重新捕获时会变，而设备 ID 一旦跟着变，就等于"每换一次 cookie 换一台设备"（trae 的注释里正是这句话：*a fresh one each time is what the relays saw requests dropped for*）。设备 ID 只在 §4.6 单独改。
> `getInfo` 里的 `fetchDoubaoStatus` 调用同样补第三个参数。

#### (5) 验证

```sh
cd /Users/blackevil/Documents/Projects/magpie-community-plugins
bun scripts/check.mjs doubao                       # 必须仍然 ✓

# 用假 fetch 跑一遍词表（不联网，不碰凭据）
cat > /tmp/doubao-checkin.test.mjs <<'EOF'
import { expect, test } from "bun:test"
const mod = await import("/Users/blackevil/Documents/Projects/magpie-community-plugins/packages/doubao/index.mjs")
const plugin = await mod.DoubaoAuthPlugin()
const run = (responses) => {
  let i = 0
  globalThis.fetch = async () => new Response(JSON.stringify(responses[Math.min(i++, responses.length - 1)]), {
    headers: { "content-type": "application/json" },
  })
  return plugin.auth.checkin(async () => ({ type: "api", key: "synthetic-cookie" }))
}
test("已签到 = done，并带 until", async () => {
  const r = await run([{ code: 0, data: { tasks: [{ task_kind: "daily_signin", daily_checkin: { checked_in_today: true } }] } }])
  expect(r.outcome).toBe("done")
  expect(Date.parse(r.until)).toBeGreaterThan(Date.now())
})
test("签到成功 = claimed + credit", async () => {
  const r = await run([
    { code: 0, data: { tasks: [{ task_kind: "daily_signin", daily_checkin: { checked_in_today: false, reward_amount: 200 } }] } },
    { code: 0, data: { reward_amount: 200, continuous_days: 3 } },
  ])
  expect(r).toMatchObject({ outcome: "claimed", credit: 200, streak: 3 })
})
test("登录失效只打一次接口", async () => {
  let calls = 0
  globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ code: 710012001 })) }
  const getAuth = async () => ({ type: "api", key: "synthetic-cookie-2" })
  const a = await plugin.auth.checkin(getAuth)
  const b = await plugin.auth.checkin(getAuth)
  expect(a.outcome).toBe("failed")
  expect(b.outcome).toBe("failed")
  expect(calls).toBe(1)                 // 第二次直接被台账拦住
  expect(await Bun.file(`${process.env.XDG_CONFIG_HOME}/magpie/doubao-state.json`).exists()).toBe(true)
})
EOF
XDG_CONFIG_HOME=$(mktemp -d) bun test /tmp/doubao-checkin.test.mjs
```

> 用不同的 `key`（`synthetic-cookie-2`）是为了不和前面两个用例共用台账条目。第二个用例的 `until` 只断言"在未来"；不要断言具体分钟数（抖动是账号相关的）。
> **这三条断言已在补丁原型上实跑通过（3/3）**。

---

### 4.2 【P0】mirasim：refresh 不吞错 + 单飞 + 跨进程锁

**影响**：①死掉的 RT 会明确报"请重新登录"，而不是让账号假存活；②GUI 与 CLI 同时续期时，只有一个进程花掉（可能被轮换的）refresh token。
**成本**：中（~40 行）。
**文件**：`packages/mirasim/index.mjs`

```js
// 进程内单飞：同一时刻只刷一次（宿主也做，但 fork 出来的第二份插件实例管不到）。
let refreshing = null

const LOCK_STALE_MS = 30_000
// 别的进程刚刷完的窗口期：这段时间内不再花一次 refresh token
const JUST_REFRESHED_MS = 120_000

async function refreshOnce(auth, accountKey) {
  const lock = `${statePath("mirasim")}.${accountKey.replace(/[^A-Za-z0-9._-]/g, "_")}.lock`
  if (!lockAcquire(lock, LOCK_STALE_MS)) return auth // 另一个进程正在刷：本次不刷，别把 RT 花两遍
  try {
    const since = Date.parse(stateRead("mirasim").accts[accountKey]?.refreshedAt ?? "")
    if (Number.isFinite(since) && Date.now() - since < JUST_REFRESHED_MS) return auth
    const creds = await refreshMirasimToken(auth.refresh)
    stateUpdate("mirasim", (accts) => {
      accts[accountKey] = { refreshedAt: new Date().toISOString(), seenAt: new Date().toISOString() }
    })
    return { ...auth, key: creds.token, refresh: creds.refreshToken, expiresAt: creds.expiresAt }
  } catch (e) {
    // 宿主文档：抛出带 signIn:"expired" 的错误会标记账号且不再重试。
    // 这里以前把 authInvalid 一起吞掉了，于是"RT 已死"永远不显示，账号一路 401 下去。
    if (e?.authInvalid) throw Object.assign(new Error(e.message), { signIn: "expired" })
    return auth // 其他错误保留原状态，下次再试（宿主 30 秒后重试）
  } finally {
    lockRelease(lock)
  }
}

// auth 钩子里一行 `refresh: mirasimRefreshHook`；独立函数是为了能单测
async function mirasimRefreshHook(auth) {
  if (!auth?.refresh) return auth
  const accountKey = accountKeyOf("mirasim", auth)
  if (refreshing) return refreshing
  refreshing = refreshOnce(auth, accountKey)
  try {
    return await refreshing
  } finally {
    refreshing = null
  }
}
```

另外两处小改：

1. `refreshMirasimToken` 里 `e.authInvalid = true` 之外，再带上 `signIn: "expired"` 更稳妥（有些宿主路径先看 `signIn`）：

```js
if (res.status === 401 || res.status === 403) {
  const e = new Error("refreshToken 已失效，请重新登录后重新导入")
  e.authInvalid = true
  e.signIn = "expired"
  throw e
}
```

2. `getInfo` 里 429 那段（`160-162`）记一次冷却，别每次刷新页面都再打一次：

```js
if (lres.status === 429) {
  const wait = retryAfterMs(lres) || 5 * 60_000
  stateUpdate("mirasim", (accts) => {
    accts[accountKey] = { ...(accts[accountKey] ?? {}), cooldownUntil: new Date(Date.now() + wait).toISOString(), seenAt: new Date().toISOString() }
  })
  return { plan: profile?.plan || "Plus", windows: [], warning: "云端限流（已进入本地冷却），稍后再查", signIn: "kept" }
}
```

**验证**：

```sh
bun scripts/check.mjs mirasim

cat > /tmp/mirasim-refresh.test.mjs <<'EOF'
import { expect, test } from "bun:test"
const mod = await import("/Users/blackevil/Documents/Projects/magpie-community-plugins/packages/mirasim/index.mjs")
const plugin = await mod.MiraSimAuthPlugin()
const auth = { type: "api", key: "old-token", refresh: "synthetic-refresh" }

test("RT 被拒 → 抛 signIn:expired（不再静默）", async () => {
  globalThis.fetch = async () => new Response("{}", { status: 401 })
  await expect(plugin.auth.refresh(auth)).rejects.toMatchObject({ signIn: "expired" })
})

test("网络错误 → 原样返回旧 auth（保留可重试）", async () => {
  globalThis.fetch = async () => { throw new Error("ECONNRESET") }
  expect(await plugin.auth.refresh(auth)).toEqual(auth)
})

test("两个并发 refresh 只花一次 RT", async () => {
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return Response.json({ access_token: "new-token", refresh_token: "new-refresh" })
  }
  const [a, b] = await Promise.all([plugin.auth.refresh(auth), plugin.auth.refresh(auth)])
  expect(calls).toBe(1)
  expect(a.key).toBe("new-token")
  expect(b).toBe(a)                    // 单飞：同一份结果
})
EOF
XDG_CONFIG_HOME=$(mktemp -d) bun test /tmp/mirasim-refresh.test.mjs
```

> 跨进程那条无法用单进程测试覆盖；用 §6.3 的"三进程各跑一次 refresh"手动验收（已在补丁原型上实测：3 进程只刷 1 次）。
> **上面三条断言也已在补丁原型上实跑通过（3/3）**。

---

### 4.3 【P1】三插件：`maxConcurrency` + 429/`Retry-After` + 全抖动退避

**影响**：把"多个 agent / 多个会话同时打一个账号"从厂商视角消掉；429 之后不再秒回重试。
**成本**：中（每插件 ~25 行 + 一行配置）。
**文件**：`packages/{doubao,longcat,mirasim}/package.json`、`packages/*/index.mjs`

**(1) `package.json`**

```json
"magpie": {
  "maxConcurrency": 1,
  "icon": "data:image/svg+xml;base64,..."
}
```

> 三个都是"一天几次"的轻量接口（签到 / 读余额 / 读窗口），`1` 足够，也最不像爬虫。
> `longcat` / `mirasim` 的 `package.json` 里**已经有 `magpie` 块**（图标），把 `maxConcurrency` 并进去即可，别整个替换。
> `maxAccounts` 可选（`zcode` 用 `2`），但**公开文档没有收录这个字段**（只有 `maxConcurrency`），列在这里只作"宿主当前支持"的参考，不建议当契约。

**(2) 统一的 429 / 退避工具**

```js
const RETRY_AFTER_CAP_MS = 10 * 60_000

// 上游的 Retry-After 不会透传给 agent（magpie 自己写这个头），所以要自己读。
function retryAfterMs(res) {
  const h = res.headers.get("retry-after")
  if (!h) return 0
  const n = Number(h)
  if (Number.isFinite(n) && n >= 0) return Math.min(n * 1000, RETRY_AFTER_CAP_MS)
  const t = Date.parse(h)
  return Number.isFinite(t) ? Math.min(Math.max(0, t - Date.now()), RETRY_AFTER_CAP_MS) : 0
}

// 全抖动（AWS 的 Full Jitter）：0..min(cap, base*2^n)。
// 不抖动的指数退避只是把"同时重试"变成"每隔一阵同时重试"。
function backoffMs(attempt, base = 800, cap = 8000) {
  return Math.round(Math.random() * Math.min(cap, base * 2 ** attempt))
}
```

**(3) 每个插件加一个"发请求前看冷却"的薄封装**

```js
// tries=3、单次最多等 2 秒：厂商说"2 分钟后再来"时**不要**把 hook 挂住 2 分钟，
// 直接记冷却返回，让界面/用户下次再触发。
async function fetchWithCooldown(provider, accountKey, doFetch, { tries = 3, maxWaitMs = 2000 } = {}) {
  const until = Date.parse(stateRead(provider).accts[accountKey]?.cooldownUntil ?? "")
  if (Number.isFinite(until) && Date.now() < until) {
    return { skipped: true, retryAt: new Date(until).toISOString() }
  }
  let res
  for (let attempt = 0; attempt < tries; attempt++) {
    res = await doFetch()
    if (res.status !== 429 && res.status < 500) return { res }
    const wait = retryAfterMs(res) || backoffMs(attempt)
    if (attempt === tries - 1 || wait > maxWaitMs) {
      stateUpdate(provider, (accts) => {
        accts[accountKey] = { ...(accts[accountKey] ?? {}), cooldownUntil: new Date(Date.now() + wait).toISOString(), seenAt: new Date().toISOString() }
      })
      return { res, cooled: true }
    }
    await new Promise((r) => setTimeout(r, wait))
  }
  return { res }
}
```

用法（longcat 为例）：

```js
async function fetchLongcatPacks(cookie, accountKey) {
  const r = await fetchWithCooldown("longcat", accountKey, () =>
    fetch(LC_PACKS_SUMMARY_URL, {
      method: "POST",
      headers: lcHeaders(cookie),
      body: "{}",
      signal: AbortSignal.timeout(20_000),
    }),
  )
  if (r.skipped) return { ok: false, cooling: true, retryAt: r.retryAt }
  const res = r.res
  if (res.status === 401 || res.status === 403) return { ok: false, status: res.status, authExpired: true }
  if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}`, cooling: r.cooled }
  // …以下同现状
}
```

`getInfo` 里把冷却翻译成用户能看懂的话（不要显示 `HTTP undefined`）：

```js
// getInfo 里这样收尾（三行改两行）：
//   const r = await fetchLongcatPacks(cookie, accountKey)
//   const done = longcatAfterPacks(r)
//   if (done) return done
// 把 fetchLongcatPacks 的结果翻成用量卡片能显示的形态：
function longcatAfterPacks(r) {
  if (r.cooling) {
    return { plan: "Token 资源包", windows: [], warning: `longcat 暂时限流，${r.retryAt?.slice(11, 16) ?? "稍后"} 后再查`, signIn: "kept" }
  }
  if (!r.ok) return r.authExpired ? { error: "会话已失效", signIn: "expired" } : { error: r.error || `HTTP ${r.status}`, signIn: "kept" }
  return null // 正常：继续走原来的 windows 拼装
}
```

**验证**：

```sh
bun scripts/check.mjs longcat && bun scripts/check.mjs doubao && bun scripts/check.mjs mirasim

# 断言"429 之后不会立刻再打"（假 fetch）
cat > /tmp/cooldown.test.mjs <<'EOF'
import { expect, test } from "bun:test"
const mod = await import("/Users/blackevil/Documents/Projects/magpie-community-plugins/packages/longcat/index.mjs")
const plugin = await mod.LongCatAuthPlugin()
test("429 + 长 Retry-After：立刻进冷却，第二次不再发请求", async () => {
  let calls = 0
  globalThis.fetch = async () => { calls++; return new Response("{}", { status: 429, headers: { "retry-after": "120" } }) }
  const a = await plugin.auth.getInfo({ type: "api", key: "synthetic-cookie" })
  const b = await plugin.auth.getInfo({ type: "api", key: "synthetic-cookie" })
  expect(calls).toBe(1)                     // 120s > maxWaitMs，不当场等，直接记冷却
  expect(a.warning || b.warning).toBeTruthy()
  expect(b.windows).toEqual([])
})
test("429 + 短 Retry-After：当场重试两次后放弃", async () => {
  let calls = 0
  globalThis.fetch = async () => { calls++; return new Response("{}", { status: 429, headers: { "retry-after": "0" } }) }
  await plugin.auth.getInfo({ type: "api", key: "synthetic-cookie-2" })
  expect(calls).toBe(3)                     // tries=3
})
EOF
XDG_CONFIG_HOME=$(mktemp -d) bun test /tmp/cooldown.test.mjs
```

> **两条断言已在补丁原型上实跑通过（2/2）**；第二个用例耗时约 0.4s（两次 `backoffMs(0)` 的等待）。

---

### 4.4 【P1】mirasim / longcat：固定 User-Agent

**影响**：消掉"Bun/1.4.4"这个最廉价也最刺眼的识别点。
**成本**：极低（2 行）。
**文件**：`packages/mirasim/index.mjs:20-32`、`packages/longcat/index.mjs`（已有 UA，无需改）

```js
// 一个稳定的客户端 UA：Bun 的 fetch 默认会发 user-agent: Bun/<version>（本机实测 1.4.4），
// 对一个 Bearer 令牌的调用方来说这是零成本的暴露。
// 用哪个 UA 要以实测为准（见验证），不要凭猜。
const RELAY_UA = "mirasim-cli/1.0"

function authHeaders(token) {
  return { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": RELAY_UA }
}
```

**验证**（用你自己的令牌，两种 UA 各打一次，只看状态码，不要打印响应体）：

```sh
# 期望：两者行为一致（都 200 或都 401）。若默认 UA 被单独拒/被降级，才说明这里有风控点。
curl -s -o /dev/null -w '%{http_code}\n' -A 'Bun/1.4.4'        -H "Authorization: Bearer $MIRASIM_TOKEN" https://auth.mirasim.ai/auth/me
curl -s -o /dev/null -w '%{http_code}\n' -A 'mirasim-cli/1.0'  -H "Authorization: Bearer $MIRASIM_TOKEN" https://auth.mirasim.ai/auth/me
```

> 若两者一致 → **这条不是风险点**，改 UA 只是卫生，别当成风控措施宣传。

---

### 4.5 【P2】状态台账统一 schema

三个插件共用一个形状，便于以后写一个 `magpie quota` 之外的诊断脚本：

```json
{
  "accts": {
    "uid:123456": {
      "authExpiredOn": "2026-11-01",
      "cooldownUntil": "2026-11-01T07:12:00.000Z",
      "refreshedAt": "2026-11-01T06:00:00.000Z",
      "seenAt": "2026-11-01T06:00:00.000Z"
    }
  }
}
```

规则：
- **只有时间戳和枚举**，永远不写 token / cookie / 它们的哈希前缀（`accountKey` 里的哈希已经是不可逆的 16 位摘要，且只在键里，不在值里）。
- `seenAt` 用于 TTL 清理（30 天，与 `autoclaw` 一致）。
- 文件名固定 `<provider>-state.json`，**不要**起名 `plugin-auth.json` / `plugin-checkin.json`（那是宿主的）。

**验证**：

```sh
export XDG_CONFIG_HOME=$(mktemp -d)
bun test /tmp/doubao-checkin.test.mjs
python3 -m json.tool "$XDG_CONFIG_HOME/magpie/doubao-state.json"     # 只应出现时间戳与枚举
grep -c '"key"\|"cookie"\|"token"' "$XDG_CONFIG_HOME/magpie/doubao-state.json" || echo "0（期望）"
```

---

### 4.6 【P2】doubao 设备身份：优先"真实值"，其次"持久 install ID"

**影响**：把"算出来的设备 ID"换成"确实存在的值"。这是 §3.1 里唯一值得动的地方。
**成本**：低（~25 行）。
**风险**：中（需要实测；豆包的 `web_id` 真实生成规则**未找到可靠来源**）。

策略（按优先级）：

1. **cookie 里已经有设备标识就用它**（真实客户端注册过的值，最可信）。豆包/字节系常见的 `s_v_web_id` / `ttwebid` 之类字段，从捕获到的 Cookie 字符串里读；没有就跳过 —— 不要猜形状。
2. **否则用一个持久化的 install ID**：首次生成、写进台账、永不变。
3. **绝不每请求随机**（A11、B9、B14 三条独立来源都指向这一条）。

```js
import { randomBytes } from "node:crypto"

// 一台机器一个"设备"：真实浏览器 profile 也是这样 —— 同一个人两个账号，web_id 相同。
// 这也是"按账号派生"的反面：一台机器掏出 N 个设备 ID，本身就是个信号。
function installDevice(provider, cookie) {
  // 1) cookie 里自带的真实设备标识最可信（客户端注册过的值，不是我们编的）
  const m = /(?:^|;\s*)(?:s_v_web_id|ttwebid|web_id)=([^;]+)/.exec(String(cookie || ""))
  if (m) return { id: m[1], source: "cookie" }
  // 2) 持久 install ID：首见生成，写盘后不再变（进程重启、插件升级都不变）
  const st = stateRead(provider)
  if (st.device?.id) return { id: st.device.id, source: "install" }
  const id = randomBytes(8).toString("hex")
  st.device = { id, createdAt: new Date().toISOString() }
  stateWrite(provider, st)
  return { id, source: "install" }
}
```

> 注意 `tea_uuid`：它是另一套 ID，别把它和 `web_id` 混用。要么从 cookie 里读，要么由 `installDevice().id` 再散列一次得到固定值 —— 但**两个都必须固定**。
> 这一步是**唯一**可能让设备值"变一次"的改动。上线前请用真机对照：同账号连续 3 天签到，`web_id` 不能变。若实测发现当前 uid 派生值更稳，**保留现状**（稳定 > 像）。

**验证**：连打 3 次，`web_id` 必须完全相同；删掉台账后重新生成一次（这是**唯一**允许变一次的时刻）。

```sh
XDG_CONFIG_HOME=$(mktemp -d) bun test /tmp/doubao-checkin.test.mjs
# 抓一次实际发出的 URL（改一行临时日志或看服务端回包），确认 3 次请求的 web_id/tea_uuid 一致
```

> 若实测发现"install ID 反而不如现在的 uid 派生值稳定通过"，**保留现状**也别改成随机 —— 稳定 > 像。见 §5。

---

### 4.7 【P3】账号健康状态机 + 慢探测

把上面零散的 `authExpiredOn` / `cooldownUntil` 收敛成一个小状态机（`ok / cooling / expired`），恢复探测"只降不升快"：

```js
// 状态：ok（正常）→ cooling（限流/5xx，到点自动回 ok）→ expired（凭证死，等人）
// 恢复探测：冷却结束后的第一次调用就算探测；失败一次再进冷却，间隔翻倍（上限 1 小时）。
function healthOf(provider, accountKey, now = Date.now()) {
  const a = stateRead(provider).accts[accountKey] ?? {}
  if (a.authExpiredOn === beijingDay()) return { state: "expired" }
  const until = Date.parse(a.cooldownUntil ?? "")
  if (Number.isFinite(until) && now < until) return { state: "cooling", until: new Date(until).toISOString() }
  return { state: "ok", fails: Number(a.fails) || 0 }
}
```

**成本**：高（要改三个插件的所有调用点）。
**建议**：先把 4.1–4.5 落地、跑一周真实数据，再决定要不要抽象成状态机。**不要一上来就写状态机**（YAGNI，而且会把三处简单逻辑复杂化）。

---

### 4.8 优先级总表

| 优先级 | 补丁 | 影响 | 成本 | 涉及文件 |
|---|---|---|---|---|
| **P0** | doubao 签到合约 + `until` 抖动 + 失效熔断 | 稳态日请求 ~48 → 1；词表合规 | 低 | `packages/doubao/index.mjs` |
| **P0** | mirasim refresh 不吞错 + 单飞 + 跨进程锁 | 防 RT 轮换互踢；账号不再假存活 | 中 | `packages/mirasim/index.mjs` |
| **P1** | 三插件 `maxConcurrency: 1` | 消掉"多 agent 同打一个账号" | 极低 | `packages/*/package.json` |
| **P1** | 429 + `Retry-After` + 全抖动退避 + 冷却台账 | 429 之后不再秒重试 | 中 | `packages/*/index.mjs` |
| **P1** | mirasim 固定 UA（longcat 已有） | 消掉 `Bun/1.4.4` | 极低 | `packages/mirasim/index.mjs` |
| **P2** | 台账 schema 统一 + TTL 清理 | 可诊断、可迁移 | 低 | `packages/*/index.mjs` |
| **P2** | doubao 设备身份改"cookie 真值 → install ID" | 设备值更可信 | 低 | `packages/doubao/index.mjs` |
| **P3** | 健康状态机 + 慢探测 | 长期可运维 | 高 | `packages/*/index.mjs` |

---

## 5. 不建议做的（"防风控"的负收益清单）

| # | 不做 | 理由 | 来源 |
|---|---|---|---|
| 1 | **每请求随机 UA / 设备码 / 请求 ID** | 稳定设备突然变"多台设备"，风险评分上升；trae 的注释直接写"a fresh one each time is what the relays saw requests dropped for" | 【B】[qoder2api playbook 反面清单](https://github.com/shuishuipingan/qoder2api-hub/blob/main/docs/risk-control-playbook.md)、【A】`trae/index.mjs:310-318` |
| 2 | **逆向"更真"的指纹去绕过风控** | Magpie 维护者已明确拒绝这类扩展点（"账号被封的代价落在用户身上"）；`#1705` 的口径是"只报真实设备，不伪造不轮换" | 【A】[yetone/magpie#2194](https://github.com/yetone/magpie/issues/2194)、provider-plugins.md |
| 3 | **给 cookie/令牌型账号套住宅代理池** | 把长期凭据交给第三方代理；个人 2–3 个账号的收益远低于风险。且插件层看不到出口，"代理感知"会变成"外联探测" | 【推测】+【A12】 |
| 4 | **过度限速 / 把签到做成分钟级探测** | 豆包服务端幂等（`idempotent:true`），多打一次没有任何收益；真正的风险来自"重试风暴"，不是"没有限速" | 【A】合约 + 本文 §4.1 |
| 5 | **对 401 做重试** | 401 重试不会让凭证复活，只会把"一次异常"变成"一整天异常"；new-api 的做法是 401 才禁用、429 不禁用，方向恰好相反 | 【B】[new-api 分析](https://tendcode.com/subject/article/newapi-routing-retry-failover/) |
| 6 | **自己再刷一次 refresh token（绕开宿主/锁）** | OAuth 的"单次有效"令牌被并发花两次 = 必然互踢 | 【A】A5、`workbuddy/index.mjs:2017-2020` |
| 7 | **把 token 写进自己的 state 文件** | 台账只放时间戳；凭据归 `plugin-auth.json`（宿主管理，0600）。自己复制一份 = 多一个泄漏面、多一个不同步源 | 【A】A13 + 仓库惯例 |
| 8 | **按显示名做账号键** | 同名账号会互相顶掉（`#254` 真踩过） | 【A】provider-plugins.md |
| 9 | **解验证码** | 官方硬红线；命中 `captcha` 就该让用户去 App 签 | 【A】A10 |
| 10 | **用 `ineligible` / `inactive` 去"骗"宿主不要重试** | 语义污染：卡片会说"无签到活动"，用户会真以为活动没了。要"别重试"应该用 `until`（合法杠杆），或者干脆 `failed`（本来就该 30 分钟后再试） | 【A】A1/A4 + 本文 §4.1 |
| 11 | **给 `failed` 加 `until`** | 会把"30 分钟后重试"整个吃掉；`failed` 保持不带给 | 【A】A2 + provider-plugins.md 的 `until` 语义 |
| 12 | **一上来就写完整健康状态机** | 三个插件的调用点极少，先把 P0/P1 做完有真实数据再抽象 | 【推测】 |

---

## 6. 附录

### 6.1 本次体检的证据索引（file:line）

| 事实 | 位置 |
|---|---|
| doubao 只用 4 个 outcome，其中 2 个非法 | `packages/doubao/index.mjs:110, 111, 116, 118, 121` |
| doubao 会话失效 → `failed`（会被 30 分钟重试） | `packages/doubao/index.mjs:172` |
| doubao 登录失效只认业务码 710012001 | `packages/doubao/index.mjs:20, 89, 115` |
| doubao 非 JSON 被当 `auth:false` | `packages/doubao/index.mjs:87` |
| doubao 签到响应无保护 `JSON.parse` | `packages/doubao/index.mjs:113` |
| doubao 设备 ID 由 `sha256("doubao-dev:"+uid)` 派生 | `packages/doubao/index.mjs:40-45` |
| doubao `device_id` 恒空，UA 固定 | `packages/doubao/index.mjs:22-23, 47-50` |
| longcat 只做 401/403 分类，429 走通用错误 | `packages/longcat/index.mjs:76-81` |
| longcat 恒 `ineligible` 签到 | `packages/longcat/index.mjs:124-126` |
| mirasim refresh 吞掉全部错误（含 authInvalid） | `packages/mirasim/index.mjs:177-186` |
| mirasim `authInvalid` 只在 `getInfo` 的 catch 里被读（死代码） | `packages/mirasim/index.mjs:44-48, 172-175` |
| mirasim 接受服务端返回的新 refresh token（暗示轮换） | `packages/mirasim/index.mjs:59` |
| mirasim 不设 UA（Bun 代发 `Bun/1.4.4`） | `packages/mirasim/index.mjs:20-32, 139-147`；本机实测 |
| mirasim 429 只回 warning，无冷却 | `packages/mirasim/index.mjs:160-162` |
| 三插件 `magpie` 块里都没有 `maxConcurrency`（doubao 只有 icon；longcat/mirasim 当前工作区已有 icon，未提交） | `packages/{doubao,longcat,mirasim}/package.json` |
| 对照：zcode 有并发/账号上限与 3012 识别 | `packages/zcode/package.json`、`zcode/index.mjs:1748-1760, 2303-2306` |
| 对照：zcode 记录"3 账号同 IP → 405" | `packages/zcode/index.mjs:1749-1755` |
| 对照：trae 设备"每次新生成会被丢包" | `packages/trae/index.mjs:310-318` |
| 对照：workbuddy 不花桌面端 RT + 续期后重读 | `packages/workbuddy/index.mjs:2001-2055` |
| 对照：autoclaw 的台账写法（原子写 0600） | `packages/autoclaw/index.mjs:541-579` |

### 6.2 参考链接

**官方 / 一手**
- Magpie 插件文档：https://usemagpie.ai/docs/plugins
- 每日签到合约：https://github.com/yetone/magpie/blob/main/docs/subsystems/provider-plugins.md
- 账号与键（rest / Retry-After / 登录撤销）：https://github.com/yetone/magpie/blob/main/docs/subsystems/providers-accounts.md
- 维护者拒绝"改指纹"类钩子：https://github.com/yetone/magpie/issues/2194
- LiteLLM reliability（allowed_fails / cooldown_time）：https://docs.litellm.ai/docs/proxy/reliability
- singleflight：https://pkg.go.dev/golang.org/x/sync/singleflight
- AWS Full Jitter：https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/

**社区一手 / 实测笔记**
- Qoder 风控作战手册：https://github.com/shuishuipingan/qoder2api-hub/blob/main/docs/risk-control-playbook.md
- Qoder 风控与排队观察：https://github.com/shuishuipingan/qoder2api-hub/blob/main/docs/risk-control-and-queueing.md
- new-api 重试/禁用行为分析：https://tendcode.com/subject/article/newapi-routing-retry-failover/
- new-api Issue #2953 转述：https://www.appblog.cn/index.php/2026/04/24/newapi-channel-failover-retry-setup-guide

**二手（仅作线索，别当结论引用）**
- https://www.cnblogs.com/itech/p/23463165（magpie 综述；"跨进程文件锁"说法官方文档未确认）
- https://www.opensourcealternatives.to/item/9router（9Router；未取到一手 README）
- https://aishare.jizhiku.net/archives/62363（泛泛的封号建议，无一手证据）
- https://blog.csdn.net/Novproxy_Z/article/details/165752005（矩阵养号视角，场景不同）

### 6.3 复现与回归命令

```sh
cd /Users/blackevil/Documents/Projects/magpie-community-plugins

# 1) 形状检查（每次改完都要绿）
for p in doubao longcat mirasim; do bun scripts/check.mjs $p; done

# 2) 单测（不联网、不碰凭据；状态写进临时 XDG 目录）
XDG_CONFIG_HOME=$(mktemp -d) bun test /tmp/doubao-checkin.test.mjs
XDG_CONFIG_HOME=$(mktemp -d) bun test /tmp/mirasim-refresh.test.mjs
XDG_CONFIG_HOME=$(mktemp -d) bun test /tmp/cooldown.test.mjs

# 3) 跨进程单飞验收（三个进程同时续期，只应花一次 RT；全程离线，用假 fetch 计数）
export XDG_CONFIG_HOME=$(mktemp -d) COUNTER=$(mktemp)
for i in 1 2 3; do
  bun -e '
    const { appendFileSync } = await import("node:fs")
    globalThis.fetch = async () => {
      appendFileSync(process.env.COUNTER, "x")
      return Response.json({ access_token: "t-" + process.pid, refresh_token: "r2" })
    }
    const m = await import("./packages/mirasim/index.mjs")
    const p = await m.MiraSimAuthPlugin()
    const out = await p.auth.refresh({ type: "api", key: "old-token", refresh: "synthetic" })
    console.log(process.pid, out.key)          // 只有一个进程的 key 变成 t-<pid>
  ' &
done
wait
echo "refresh 实际次数: $(wc -c < $COUNTER)"    # 期望 1；实测（补丁原型）为 1/3
```

> 这三段我都**在临时副本上跑过**（`/tmp/rcproto/*.mjs`，未改动 `packages/**`）：doubao 3/3 通过、mirasim 3/3 通过、longcat 冷却 2/2 通过、跨进程 3 进程只刷 1 次。把补丁落到真实文件后，把 import 路径换回 `packages/...` 即可。
