# Doubao (豆包) — chat, the campaign balance, and the check-in state

Uses a signed-in `doubao.com` web account for three things:

- **chat** through the page's own endpoint (`/samantha/chat/completion`), so an
  agent can ask `doubao/…` like any other provider;
- the campaign panel's **balance**, today's **check-in state**, and what is still
  on the table, on magpie's 用量 board;
- the credits that are **already earned are claimed for you, automatically** —
  the daily sign-in *and* every reached milestone tier — see 签到与奖励 below.
  Driving campaign tasks to *earn new* +100 credit is a separate feature and is
  **off by default** (see [Usage boundary](#usage-boundary-and-disclaimer)).

> **Purpose and permitted use.** This is an independent, unofficial project for
> personal learning, technical discussion and research, intended for use on
> **your own accounts on your own machine**. It is **not** a tool for farming
> accounts, bulk sign-ins or running a service for other people's accounts.
> The package is distributed under the repository's [MIT license](../../LICENSE);
> a permissive code license says nothing about whether a platform permits this
> kind of automation, so check Doubao's terms of service yourself. It is not
> affiliated with or endorsed by ByteDance or Doubao.

## Sign in

The check-in campaign is **hard-locked to the Doubao desktop client's own
webview** — the web page renders only "该活动仅支持在豆包电脑版参与 / 去下载", and
the raw claim POST answers `710010702` to every non-client caller. So the plugin
reads the session cookie **straight from the local client** (over CDP) and never
round-trips a web login to mint a token. Three ways to add the account:

1. **From the local Doubao desktop client (recommended, primary).** Pick
   *“从本机豆包客户端获取凭证（推荐）”*. The plugin attaches to the client over
   CDP and reads the signed-in session cookie directly — **no manual paste, no
   browser round-trip**. If the client is not installed yet, the plugin opens
   the official download page (`doubao.com/download/desktop`), and once you click
   download it **auto-installs the .dmg from ~/Downloads** and relaunches the
   client with the debug port — fully hands-off after that one click. It
   diagnoses the client first and tells you the stage (not installed / not
   running / running without the debug port / ready); a client that is installed
   but closed is started with port **9333** for you. CDP's `Network.getCookies`
   sees the full jar including the HttpOnly session cookies that the page's own
   `document.cookie` is forbidden from reading.

2. **Open a browser and log in — automatic (fallback).** Pick
   *“自动打开浏览器登录（免粘贴）”* when adding the account. The plugin launches a
   real browser (Chrome or Edge) with remote debugging, opens `doubao.com`, and
   you sign in through Doubao's own login UI. The plugin then harvests the
   session cookie over CDP — **you never copy a string**. Useful only for
   reading the balance / check-in state on a machine where the client cannot be
   installed; it cannot claim the campaign (that needs the client).

3. **Manual cookie paste (fallback).** Pick *“手动粘贴网页 Cookie”* and paste the
   whole `doubao.com` cookie directly:

   ```
   sessionid=…; sessionid_ss=…; sid_tt=…; passport_csrf_token=…
   ```

   Get it from the browser: F12 → Network → any `doubao.com` request → the
   `Cookie` request header, the entire line.

A bare JWT is **not** enough. Doubao's web session lives in a set of cookies;
one alone is answered `710012000 Invalid User ID`, so the plugin sends a bare
value as `sessionid=` and nothing more. `passport_csrf_token` is read out of
the same string and sent as `x-tt-passport-csrf-token`, which is the header the
page itself sends beside it.

> **Why no “Doubao redirects back with a token” OAuth button?** Doubao exposes
> no developer OAuth / device-code endpoint, and magpie's `callback()` only
> receives a redirect URL's query (code/state), not arbitrary page cookies. So
> we can't capture a session the autoclaw/opendesign way. Instead we **launch a
> browser ourselves** (method 1) and read the session it produces via CDP — the
> equivalent “open a page, sign in, done” flow with no Doubao cooperation and no
> manual paste.

## 签到与奖励 (claim everything that is already earned)

The `pc/agent-explore` page pays out in three ways, and the plugin collects
**all of them that are ready**, on one pass, every day:

| 奖励 | 金额 | 条件 | 插件 |
|---|---|---|---|
| 每日签到 | +200（周一翻倍） | 每天一次 | ✅ 自动领取 |
| 累计额度里程碑 | +200 / +500 / +1300 | 累计 500 / 2000 / 5000 点 | ✅ 达档即自动领取 |
| 任务奖励 | 每项 +100 | 需真实使用对应功能 | ✅ 走活动页提示词自动完成并领取（定时任务会跑但不保证计分） |
| 团队版试用 / 邀请好友 | 专属额度 | 企业认证 / 真实好友 | ⬜ 不代做 |

`任务与奖励` also shows up on the board: `累计 900 点 · 待领 200 点 ·
4 个任务可做（各 +100） · 再积累 1100 点解锁 +500`.

**面板上的「今日已签到 +N / 今日收益」**：用量卡片按账号明确展示当天的签到奖励
与收益合计，不再把待领奖励拼成一串红色报错。`usage` 返回三个相关行：

- `今日签到`：`已签（连续 N 天 · 本次 +200 点）` —— 与卡片底部绿色徽章
  `今日已签到 +200` 同一口径（数字取签到奖励 `rewardAmount`）；
- `今日收益`（独立行）：`今日 +N 点`，附 `todayCredit` / `signinReward` /
  `taskCredit` 结构化字段，直接回答「这个账号今天一共加了多少积分」；
- 签到已完成但仍有待领里程碑时，`message` 仍是正向的
  `今天已签到 · 今日已累计 +N 点 · M 点待客户端结算后自动领取`，待领金额放软字段
  `pendingCredit`，宿主不会把成功的签到涂红。

今日收益至少包含当天的签到奖励：账本基线若恰好建立在宿主自动签到之后，插件读到的
增量会漏掉这笔，显示时用签到奖励兜底，避免出现「签到 +200、今日却 +50」这种
自相矛盾的数字。

Why the desktop client and not a request or a web page: the claim endpoint
(`POST /alice/ug/campaign/landing/checkin`) still exists and is still called by
the page's own bundle, but it answers `710010702 系统错误` to every external
caller (verified 2026-11-01 against a live account: every body / `biz_params` /
`AgwCommonParam` / UA / `Origin` / `Referer` / `s_v_web_id` / `x-requested-with`
combination, all identical). The web page itself only renders
"该活动仅支持在豆包电脑版参与 / 去下载" — a bare chromium with the real cookie
still only sees the placeholder (verified 2026-11-02). So the claim has to be
made inside the real client, exactly as a person would: open
`https://www.doubao.com/pc/agent-explore` and click the button.

### 首次安装：一次完整扫描 (what happens on install)

The first time this account is checked, `checkin()` does not just sign in — it
runs **one sweep** (`lib/sweep.mjs`), because "install it and it handles the
rewards" is the whole point:

1. **Get the client attachable.** Already fine → nothing. Closed → launched.
   Running without the debug port (the normal case after double-clicking the
   app) → restarted *once* with the port. Without this step auto check-in
   silently does nothing on most machines.
2. **Claim everything already earned** — the daily sign-in plus every milestone
   tier at 已完成待领取 — then re-read the campaign server-side to prove what
   actually landed.
3. **Look at what is left and drive the tasks** (see `--tasks` below) — one
   short turn each, stopped as soon as the campaign says 可领取, then claimed and
   the conversation ended.

The sweep is recorded in the ledger (`firstRunAt`), so steps 1–2 happen daily but
step 3 happens **once per account** — re-running the +100 tasks every day would
be a slow quota leak. The account panel gets a 首装扫描 row showing the date,
the credit collected, and how many tasks were found.

### How the built-in claim engine works

`lib/rewards.mjs` attaches over CDP (Chrome DevTools Protocol — the same
approach the proven `doubao_checkin.py` uses) and works from the page's own
**task cards**, not from page-wide text. Every card carries
`data-reward-code`, and that string is byte-identical to the campaign detail
API's `campaign_code` (verified live 2026-11-02):

```
[data-reward-code="daily_signin"]         ←→ tasks[].campaign_code  daily_signin
[data-reward-code="points_milestone_500"] ←→ milestones[].campaign_code  same
[data-reward-code="pc_task_use_skill_v2"] ←→ tasks[].campaign_code  same
```

So `checkin()` first reads the server state, then hands the engine the exact
codes that are ready (`daily_signin` when unsigned, plus every milestone at
`task_status: 2`). The engine opens **that card's own button** and dispatches a
**trusted** mouse click at its centre (not a JS `.click()`, which the page
ignores). Before clicking it also verifies with `document.elementFromPoint`
that the topmost element at those coordinates really lives inside the target
card — a toast or overlay would otherwise make the click land on something
else. After the clicks it re-reads the campaign **server-side** with your real
auth cookie (the embedded webview's JS cannot see its own HttpOnly session
cookies, so an in-page fetch always reads as anonymous) and reports exactly
what flipped.

What counts as "reward-ready" is a strict, anchored label set, checked on top
of the code match:

```
立即签到 | 签到 | 领取奖励 | 领取 N 额度 | 额外领 N 点额度
```

**It never clicks `去完成` / `立即参与` / `立即领`（团队版）/ `用豆包试试看`** as part
of a *claim* — those start a real generation or an unrelated flow. The +100 tasks
that sit at `task_status: 1` are handled by the separate first-install sweep
(「做任务 领额度」below), where each one is one short turn that stops as soon as
the task flips to 可领取 — never an open-ended generation bill.

`task_status` as observed on a live account (2026-11-02): `0` 未开放（需企业认证）,
`1` 未完成（去完成）, `2` 已完成待领取, `3` 已领取. Only `2` is money on the table.

### The 14 cards, and what the plugin does with each

A full live cut (2026-11-02, account at 900 点):

| `campaign_code` | 页面文案 | 状态 | 插件动作 |
|---|---|---|---|
| `daily_signin` | 每日签到 +200 | 1 / 3 | ✅ 点「立即签到」 |
| `points_milestone_500` | 累计 500 点 | 2 / 3 | ✅ 点「额外领 200 点额度」 |
| `points_milestone_2000` | 累计 2000 点 | 1 | 达档后自动领 |
| `points_milestone_5000` | 累计 5000 点 | 1 | 达档后自动领 |
| `pc_task_complete_computer_task_v2` | 豆包帮你整理电脑资料 | 3 | ✅ 首装驱动 → 计分 → 领取（+100） |
| `pc_task_complete_work_task_v2` | 豆包可以帮你完成复杂任务 | 3 | ✅ 首装驱动 → 计分 → 领取（+100） |
| `pc_task_use_skill_v2` | 调用技能完成一项办公任务 | 3 | ✅ 首装驱动 → 计分 → 领取（+100） |
| `pc_task_create_schedule_v2` | 重要事项设置成为定时提醒 | 1 | ⚠️ 首装会创建一次性任务并触发，但未计分 |
| `select_work_fields` | 选择工作领域 | 3 | 已领 |
| `pc_task_generate_document_v2` | 零散资料整理成一份文档 | 3 | 已领 |
| `browser_tool` | 豆包帮你完成一次网页任务 | 3 | 已领 |
| `pc_task_generate_excel_v2` | 按需求快速生成实用表格 | 3 | 已领 |
| `pc_task_generate_ppt_v2` | 给出主题即可生成 PPT | 3 | 已领 |
| `c2b_guide` | 团队版 7 天试用 | 0 | ⬜ 需企业认证，永不点「立即领」 |

`node packages/doubao/tasks.mjs` prints this list straight from the API, with
Doubao's own recommended prompt for each of the four open tasks; `--run <code>`
opens the right surface and prefills that prompt **without sending anything**.


### Evidence (live account, 2026-11-02)

```
BEFORE: checkedIn=false, total=500, milestone 500:status 2
ENGINE: clicked ["额外领 200 点额度", "立即签到"]
        requests ["/alice/ug/campaign/landing/checkin"]
AFTER : checkedIn=true,  total=900, milestone 500:status 3
```

+200 签到 + 200 里程碑 = **+400**, both confirmed by the server, not by the page.

The +100 tasks, same day, through the activity-page route:

```
去完成 → chip「制作可交互的量化分析仪表盘」→ composer 自动出现完整提示词
发送   → pc_task_complete_work_task_v2  1 → 2
领奖励（刷新后）                        → 900  → 1000, status 3   +100

去完成 → chip「专业润色学术论文」→ composer 自动出现完整提示词
发送   → pc_task_use_skill_v2           1 → 2
自动领取                                → 1000 → 1100, status 3   +100
```

Two tasks, **+200**, each one confirmed by the campaign API (`task_status` 3)
and by `progress.total_amount`, not by the page's toast.

### Prerequisite: the client must exist and be debuggable

`lib/client-status.mjs` diagnoses four stages, and every message the plugin
shows names the one you are in — "installed but closed", "running without the
debug port" and "not installed" each need a different action:

| stage | 含义 | 插件行为 |
|---|---|---|
| `not-installed` | 找不到豆包客户端（macOS `/Applications/Doubao.app`，Windows `%LOCALAPPDATA%\Doubao\Application\app\Doubao.exe`） | **打开官方下载页**；macOS 会自动挂载 .dmg 并安装，Windows 请自行安装后点重试 |
| `not-running` | 装了但没运行 | **自动以调试端口启动**，然后签到 |
| `running-no-debug` | 在运行，但没开调试端口 9333 | **自动重启一次**（优雅退出 → 强杀兜底 → 带端口重启），然后签到 |
| `ready` | 端口可达 | 直接驱动卡片领取 |

The client is launched with `--remote-debugging-port=9333` and the same
`--user-data-dir` it normally uses, so the session you are already signed into
is the one that gets used.

`running-no-debug` is the common case — double-clicking the app starts it
without the flag — so the sweep quits it politely (`osascript quit`), waits for
the profile lock to be released, and relaunches with the port. Two safeguards
keep that from being rude: it happens **at most once per 10 minutes**, and
`DOUBAO_CLIENT_AUTOLAUNCH=0` turns both the launch and the restart off entirely.

```sh
node packages/doubao/ensure-doubao.mjs            # no-op if already debuggable
node packages/doubao/ensure-doubao.mjs --force    # quit + relaunch with the port
node packages/doubao/ensure-doubao.mjs --install  # open the official page, then
                                                  # auto-install the .dmg from ~/
                                                  # Downloads and relaunch with 9333
```

Unit tests point `DOUBAO_CDP_PORT` at a dead port and set
`DOUBAO_CLIENT_AUTOLAUNCH=0`, so the suite is window-free even on a machine that
happens to run Doubao.

### About the "Doubao Browser" in your Applications

Doubao's desktop client ships a full Chromium browser as a **nested helper
app** — you did not install it separately:

```
/Applications/Doubao.app/Contents/Helpers/Doubao Browser.app   1.2 GB
  bundle id  com.bot.pc.doubao.browser     version  2.34.6  (same as the client)
  URL schemes: http, https, file, doubaobrowser
```

It is the surface the client opens web pages in (its config namespace is
`com.doubaobrowser.macosx`, and its profile lives in
`~/Library/Application Support/Doubao/Default`). The plugin does **not** drive
it: the reward cards live in the main app's webview
(`[webview] …?enter_method=fixed_entry`), which is the target the CDP session
attaches to. If you set it as your default browser, that was the client asking,
not this plugin.

### Toggle

Auto claim is **on by default**. Turn it off with the environment variable
(it is read by `checkin()`, not a UI field — magpie's plugin contract has no
per-plugin boolean toggle):

```sh
DOUBAO_AUTO_CHECKIN=0        # disable the built-in claim engine; checkin() then
                             # just reports ineligible and points you to the client
DOUBAO_CLIENT_AUTOLAUNCH=0   # attach only: never launch or restart the client
DOUBAO_CDP_PORT=9334         # if 9333 is taken by something else
DOUBAO_FIRST_RUN_TASKS=off   # install sweep: off (DEFAULT) | probe | full
DOUBAO_AUTO_SWITCH=1         # opt in: let checkin() switch the local client to
                             # the account asking for it, then restore it
MAGPIE_DOUBAO_ACCOUNTS=/path # override the multi-account vault location
```

`autoSwitchAccounts` 默认为 `false`。即便开启，切换也只发生在 `checkin()` 被
调用、且会话指纹确实不一致时；切换失败或验证失败都不会走到点击那一步。

`DOUBAO_FIRST_RUN_TASKS` only shapes the **first** sweep. Both this and the
later-check-in knob (`autoTasksDaily`) **default to `off`**, so a fresh install
claims credit that is already earned but never runs tasks to earn new credit.
`off` claims and lists, `probe` tries one task to learn whether the path credits
at all, `full` drives every drivable task (capped by `DOUBAO_MAX_TASK_TURNS`,
default 99) and each turn is cut the moment its task flips to 可领取. Turning
either one on is an explicit decision by the account owner; an unknown value
degrades to `off`, never to `full`. Claiming earned credit (`autoCheckin`) stays
on independently of these switches.

### Outcomes

| outcome | meaning |
|---|---|
| `claimed` | the plugin drove the client and the server confirmed the credit; `credit` is the sum, `message` lists each item |
| `done` | nothing left to claim today (signed + no pending milestone), or the first sweep finished; settles the Beijing day |
| `ineligible` | the claim could not run after the daily retry cap (4); the message names the stage and `client.fix` carries a copy-pasteable command |
| `failed` | the client was not reachable yet, or a click was not confirmed — retried in 30 minutes |

A `failed` answer carries **no** `until` on purpose: that is what makes the host
come back. Only after four failed tries does the day settle, so a machine whose
client stays closed does not burn 48 attempts.

### 做任务 领额度 (the four +100 tasks)

The page also lists tasks worth **+100 each**. Each is judged server-side by a
`campaign_type` — whether the matching feature was really used — not by text
matching and not by "a message was sent":

| task | campaign_type | what actually credits it | plugin |
|---|---|---|---|
| 豆包可以帮你完成复杂任务 | `WorkTaskMode` | a real artifact from the 新工作任务 flow | ✅ 已验证 +100 |
| 调用技能完成一项办公任务 | `SkillUsed` | a concrete skill invoked (`doubao-academic-polish`, …) | ✅ 已验证 +100 |
| 豆包帮你整理电脑资料 | `PCUsed` | 本地电脑 actually touched the machine | ✅ 已验证 +100 |
| 重要事项设置成为定时提醒 | `ScheduleSkill` | the job actually fired once | ⚠️ 会创建并触发，但本账号未计分 |

GenWord / GenExcel / GenPPT / `skill_use` work the same way, and on this account
all four already sit at **3 (已领取)** — proof that "just have the conversation"
does pay, as long as the turn really produces the artifact.

The 定时任务 row is the honest exception: driving it with a one-shot job
(「2 分钟后执行一次」) does create the job and it *does* fire 2 minutes later —
verified 2026-11-02, the 定时任务 panel showed 「本次请求是由「提醒补周报」定时任务
到时触发的」 — yet `task_status` stayed at 1 and no +100 landed. So the plug-in
still runs it (one cheap turn, no lasting hourly job), but it does not promise
that credit.

#### The route that works

Do what a person does on the activity page. It is three clicks, and the app does
the routing for you:

1. click the card's **去完成** → the popover 「试试这些灵感，快速上手」 opens;
2. pick one of its prompt chips (e.g. 生成完整的旅游攻略 PDF);
3. Doubao itself opens the right surface **with the full prompt already in the
   composer**; press send.

`openViaActivity()` automates exactly that: `data-reward-code` picks the card,
the chip title picks the prompt, and the composer is verified to hold text
before anything is sent. Typing the prompt by hand into a sidebar-selected
surface — the old approach — is what produced five zero-credit attempts: the
text landed, but the app never entered the flow the campaign measures.

After sending, `sendTask()` watches the campaign and **stops the turn the moment
`task_status` flips to 2** — the answer does not have to finish, the credit is
already banked. It also answers Doubao's clarifying question: the work-task flow
opens with 「正在询问用户」 and numbered choices instead of the composer, and
leaving that unanswered is how a task could sit at 未完成 forever while the
caller timed out and called it a miss.

Two of the four tasks touch the machine, so they are **pinned to the plugin's
own minimal prompt** instead of Doubao's recommendation (which is 「把桌面文件按
类别整理」 / 「每小时提醒我」):

| task | pinned prompt | why |
|---|---|---|
| 本地电脑 | 在桌面新建 `doubao-task-check.txt`，只写一行，不读改其他文件 | 最小副作用，可按键删掉 |
| 定时任务 | 2 分钟后执行**一次**，不重复、不按小时循环 | 不留持续烧额度的作业 |

The chip still routes them to the right surface; the text is then replaced, and
`prepareTask()` **refuses to send** if the replacement does not take. Both use
the same work conversation, so a sweep never leaves a half-finished job behind.

Verified live on 2026-11-02:

```
去完成 → chip「制作可交互的量化分析仪表盘」→ 自动填入完整提示词
发送   → task_status 1 → 2                              (+100 计分)
领奖励 → 「奖励领取失败，请稍后重试」                     ← 页面状态陈旧，未发出任何请求
刷新活动页 → 领奖励 → 领取成功                            → 900 → 1000 点, status 3
```

Note the last two lines: the page keeps a client-side snapshot of the campaign,
and a claim clicked against a stale snapshot fails **without issuing any
request**. The claim engine therefore reloads the activity page before clicking
(`refresh`, on by default). Miss that, and a finished task looks permanently
unclaimable.

```sh
node packages/doubao/tasks.mjs --sweep                 # install pass: claim, then drive every task
node packages/doubao/tasks.mjs --sweep --tasks off     # claim only, spend nothing
node packages/doubao/tasks.mjs --sweep --tasks probe   # one task, stop if it earns nothing
```

One task by hand — the prefill is free, nothing is sent:

```sh
node packages/doubao/tasks.mjs --run pc_task_complete_work_task_v2
node packages/doubao/tasks.mjs --run pc_task_complete_work_task_v2 --send
```

#### 一个必须知道的坑：Bun fetch 与 CDP 的 404

The DevTools HTTP endpoint answers **404 to any request that arrives on a reused
keep-alive connection** — first `GET /json` is 200, every later one is 404 with a
`null` body (verified 2026-11-02 with Bun). That single quirk makes a perfectly
healthy client look "not reachable" / "no debuggable page target", and it is why
`isCdpUp()` / `listTargets()` / `findChatTarget()` all send
`Connection: close`. If a future change starts reporting an intermittent
`cdp-not-reachable`, check that header first.

## Models

The list comes from the client's own action-bar catalog —
`POST /alice/slot/action_bar_v3/brief_list`, the same call the model dropdown
renders from. It needs only the account cookie: no window, no CDP, no menu to
open. One real read (2026-11-14) returned ten base models:

| id | name | `model_item_key` |
|---|---|---|
| `doubao-auto` | 自动 | `9` |
| `doubao-2.1-lite` | 豆包 2.1 Lite | `seed-lite-7b` |
| `doubao-2.1-pro` | 豆包 2.1 Pro | `5` |
| `deepseek-v4.1-flash` | DeepSeek V4.1 Flash | `person-deepseek-v4-1-flash-261017` |
| `deepseek-v4-pro` | DeepSeek V4 Pro | `person-deepseek-v4-pro-ga-260813` |
| `kimi-k3.1-pro` | Kimi K3.1 Pro | `person-kimi-k3-1-pro-261111` |
| `kimi-k3.1-pro-fast` | Kimi K3.1 Pro 高速 | `person-kimi-k3-1-pro-highspeed-261111` |
| `kimi-k3` | Kimi K3 | `person-kimi-k3-261111` |
| `glm-5.3` | GLM 5.3 | `person-glm-5-3-261111` |
| `glm-5.3-flash` | GLM 5.3 Flash | `person-glm-5-3-flash-261111` |

Each row also gets a `-deep` sibling (`doubao-auto-deep`, …): 深度思考 is a
property of one request (`option.need_deep_think`), not a row in the menu, so
the base id keeps the normal reply.

**Switching is real, and it is per conversation.** The client's own
`/chat/completion` body carries no model at all — captured, and it is why
writing a model into the chat payload changed nothing. The model lives on the
conversation and is written with `POST /im/conversation/modify`
(`cmd: 1114` + `model_item_key` + `mode_id` + `reasoning_effort`), which answers
`status_code 0 / modify success`; the same conversation then reads back with that
key from `/im/chain/recent_conv`. So before each turn the plugin compares the
wanted key with the one this account last bound and writes only when it changed.

Two consequences worth knowing:

* the first turn of a brand-new conversation is answered by whatever the account
  already had, because there is no conversation to bind yet; every turn after it
  follows the chosen model;
* a binding survives between turns, so a steady agent does not pay an extra
  request per message — only per model change.

`bot_id` stays constant (`7338286299411103781`) across every model; it is not
what selects one. `reasoning` is real either way: it drives
`completion_option.use_deep_think`.

**Fallbacks, so the provider is never empty**: the HTTP catalog first; then the
client's menu over CDP (cached six hours, for when no cookie is available); then
the static table, which now carries the same real keys. A models hook has 20
seconds before the host gives up. The hook reads the account cookie from the
host's second argument (`models(_provider, { auth })`); when that argument is
absent it degrades to the CDP menu and then the static table, never an empty
provider. 与旧版只读 CDP 不同，HTTP 目录会发出一次带该账号 Cookie 的出站请求，
宿主频繁列模型时请注意这一点。运行环境需要 Node ≥ 19（全局 `crypto.randomUUID`）。

## 多账号：凭证管理、本机切换、批量签到

这里有**两套账号库，别混为一谈**：

| | 位置 | 谁在用 | 作用 |
|---|---|---|---|
| **Magpie 原生账号** | `~/.config/magpie/plugin-auth.json` 里的 `doubao` / `doubao#xxxxxx` 键 | 软件 UI、`usage` / `getInfo` / 对话 | **软件里显示的账号行就是这些键**，由宿主按 `#` 前缀枚举 |
| **插件私有凭证库** | `~/.config/magpie/doubao-accounts.json` | 只有 `accounts.mjs` 和批量签到编排器 | 保存多个 Cookie jar，用于「逐个切换本机客户端 → 领取 → 恢复」 |

`usage` / `getInfo` / 对话本来就是每账号独立（各自的 Cookie）。**凭证库再大也不会
让软件多出一行账号**：宿主不读它。所以必须有 `sync-host` 把凭证库里的账号注册成
Magpie 原生键。另一件缺的能力是「签到必须在客户端里点，而客户端一次只登录一个
账号」硬约束下的**本机账号切换**。两件现在都实现了。

实测踩过的另一个坑：插件的两个自动登录方法原先返回 `{type:"success", cookie,
uid}`，而宿主 `host.js` 的 `save()` 只持久化带 `refresh` 或 `key` 的结果 —— 在软件里
点「添加另一个账号」看起来成功，实际上什么都没写进去，账号数永远是 1。现在登录
结果同时带 `refresh` / `access` / `expires` / `key` / `metadata.cookie` /
`accountId` / `uid`，宿主会正常落盘，且 `accountId` 与 `sync-host` 一致，重复登录
同一账号会被宿主的 `settle()` 合并而不是多出一行。

> **显示名不再是随机编码**：早期版本把账号显示名写成 `豆包 <8 位指纹十六进制>`，
> 用户在软件里看到的是一串随机码而不是自己取的昵称。现在登录（以及 `sync-host`）
> 会先从 `https://accounts.doubao.com/passport/account/info/v2/`（注意**不是**
> `www.doubao.com`，后者回「非法应用」）取真实昵称 `data.name`（退路 `screen_name`），
> 取不到才退回指纹标签。网络全 best-effort，失败也不影响登录。手动刷新：
> `node accounts.mjs refresh-names`，再 `sync-host` 即可让软件里显示真实昵称。
> 真机（2026-11-15）：两账号分别为「用户720321」「木长沙」，回读校验通过。

### 为什么必须切换客户端

签到活动硬锁在豆包电脑客户端的 webview 里（网页只显示「去下载」，裸 POST 返回
`710010702`）。客户端一次只登录一个账号，所以给账号 B 签到之前，必须先把客户端
切到 B，否则那一下「立即领取」会把奖励记到当前登录的 A 头上。

早期版本用 `uid` 比对来拦截这种误领，实测是**错的**：客户端的 `uid_tt` 是 32 位
十六进制，而宿主 `auth.uid` 往往是数字 passport uid，同一个人也会被判成两个账号
（2026-11-14 实测）。现在改用**会话指纹**：只锚定一个稳定的 `sessionid`
（缺失时退到 `sessionid_ss` / `uid_tt` / `sid_tt`），取 SHA-256 前 24 位。
刻意**不**哈希整组身份 Cookie —— `sid_guard` / `sid_tt` / `multi_sids` /
`msToken` / csrf 会在 reload 时轮换，而手工粘贴的 Cookie 集合又往往比 CDP 读回的
jar 少几项，哈希整组会把同一个账号误判成两个。单锚点在宿主存储、粘贴的 Cookie、
CDP 读回的 jar 三种形态之间一致，且不含明文，可以安全地写进日志。

### 凭证库 `accounts.mjs`

独立文件 `~/.config/magpie/doubao-accounts.json`（可用
`MAGPIE_DOUBAO_ACCOUNTS` 覆盖），权限 `0600`、临时文件 + rename 原子写；与宿主的
`plugin-auth.json` 分开，避免互相覆盖。每条记录是「标签 / uid / 完整 Cookie jar /
会话指纹 / 来源 / 上次结果」，重复添加同一会话会更新而不是产生第二条。所有输出
都走脱敏视图，**从不打印 Cookie 值**。

```sh
node accounts.mjs list                          # 脱敏表格：标签、id、指纹、active
node accounts.mjs import                       # 从 magpie 的 plugin-auth.json 导入全部 doubao* 条目
node accounts.mjs add --from-client --label 客户端当前账号
node accounts.mjs add --label 小号 --cookie 'sessionid=…; sid_tt=…; uid_tt=…'
node accounts.mjs remove 小号
node accounts.mjs active 小号                   # 查看 / 设置默认账号
node accounts.mjs sync-host --dry-run          # 预演：会新增/更新哪些宿主账号键
node accounts.mjs sync-host                    # 写入 plugin-auth.json，让软件列出全部账号
```

### 让软件显示两个账号：`sync-host`

```sh
node accounts.mjs sync-host --dry-run   # 只读预演，不写任何文件
node accounts.mjs sync-host             # 真正注册
```

它按**会话指纹**把凭证库里的每个账号对应到宿主的 `doubao` / `doubao#<指纹前 8 位>`
键（已存在的就复用并刷新 Cookie，不产生重复行），只改 `doubao*` 键，其它 provider
的条目逐字节保留。写入前备份 `plugin-auth.json` 到同目录（`.bak-<时间戳>`，`0600`），
用宿主同款 `plugin-auth.json.lock` 独占锁并在锁内重读，临时文件 + rename 原子写，
文件权限 `0600`，全程输出脱敏。宿主按文件 mtime 自动失效缓存并重新枚举账号，
**不需要重启软件**；`getInfo` 的「多账号凭证」行会同时显示「软件账号 N 个 ·
凭证库 M 个」，两者不等时提示运行 `sync-host`。

真机验证（2026-11-15）：`1 → 2` 个 `doubao*` 键，`logins.json` 自动出现两条
`plugin:doubao` 记录；两个账号分别用各自 Cookie 只读查到 4250 点与 600 点（后者
待领 200 点、6 个任务可做）；其它 19 个 provider 与备份完全一致。

`status` 是**纯只读**的多账号盘点：用每个账号自己的 Cookie 直接查 detail 接口，
逐个列出今日是否已签、累计额度、待领奖励（签到 / 里程碑 / 已完成待领取的任务）
和「去完成」的待做任务。不切换客户端、不点击、不消耗额度 —— 这正是「换了个
账号，还有一堆福利任务没领」时该先看的一屏。

```sh
node accounts.mjs status
```

### 互动任务：自动打开「去完成」（`lib/task-interact.mjs`、`tasks-open`）

`pc/agent-explore` 上除签到/里程碑外，还有 6 个「去完成」的互动任务（每日工作
任务、选工作领域、整理文档、生成表格、生成 PPT、定时提醒）。同样只能在客户端
webview 里点。这里踩到一个关键坑：**这些「去完成」按钮只认原生的
`element.click()`；用 `Input.dispatchMouseEvent` 在按钮中心派发鼠标事件不会打开
模板选择器**（而 `立即领取` 那种奖励按钮坐标点击是有效的，两条路径不同）。现在
用原生 `.click()` 打开任务与选择器：

```sh
node accounts.mjs tasks-open                       # 逐个打开所有互动任务的选择器
node accounts.mjs tasks-open pc_task_generate_ppt_v2   # 只开某个
```

真机（2026-11-15）已验证：`.click()` 能打开每个任务的「去完成」并弹出对应模板
（如 PPT → 一键生成趣味历史课件 / 部门团建攻略 PPT / 制作月度项目复盘汇报…；
文档 → 按评审要求整理论文格式 / 生成可直接使用的汇报模板…），`tasks-open` 报告
`opened:true` 与选中的模板名。

**补充（2026-11-16）**：选中模板并不是「跳转失败」——它会把对应提示词**灌进主对话
窗口的输入框**（例如文档模板会填入「根据我上传的评审格式要求排版这份 Word…」）。真正的
最后一跳是在主对话窗口里**发送**这条提示词，`tasks-complete` 已自动完成（见下节）。单纯
`tasks-open` 只做「打开」，不发对话、不消耗额度、不代领奖励。

**全自动完成（实测 2026-11-15 ~ 11-16）**：`tasks-complete` 把 6 个互动任务都推进到
「已完成」并领取：

- **选择工作领域**：页面内勾选 → 确定 → 领奖励，**+100 到账**。
- **文档 / 表格 / PPT / 定时提醒 / 每日工作任务**：去完成 → 选模板 → 提示词灌进主对话
  窗口 → 发送 → 任务翻成「待领取」→ 领取。

```sh
node accounts.mjs tasks-complete                     # 完成全部 6 个互动任务并顺带领取
node accounts.mjs tasks-complete --field 效率工具     # 指定勾选的领域
node accounts.mjs tasks-claim                        # 只对已「领奖励」的任务做轮询领取
node accounts.mjs tasks-claim --gap 20000 --attempts 12   # 自定义轮询间隔/次数
```

**领取有服务端结算延迟（2026-11-16 实测修正）**：卡片显示「领奖励」时，领取接口可能
仍返回 `biz_error「当前暂不符合领取条件」`；隔一段时间（数十秒到数分钟）再点，就会返回
`{"biz_error":{"code":0,"message":"领取成功"},"task_status":3}`。所以**不能把一次被拒
当成「不可领」**：`claimRewardPolling` 按 `--gap`（默认 15s）轮询 `--attempts`（默认 8）
次，`tasks-complete` 跑完还会自动做一次收尾扫描领取。实测 4 项一次性 **+350**
（2400 → 2750 点）。

`tasks-claim` 的可领任务是从页面 `[data-reward-code]` 卡片的按钮文案**动态发现**的，
不是写死的列表——官方以后新增任务无需改代码。

**关键规律（实现依据）**：「去完成 / 选模板 / 领奖励 / 发送」全部只认原生
`element.click()`；坐标派发鼠标事件一律无效（这也是现成 `claimRewards` 坐标点击
领不到这类任务奖励的原因）。



### 每日自动巡检（`tasks-daily`，动态发现 + 双账号）

活动页的任务列表**每天刷新**，官方以后还会新增任务。所以巡检不写死任务 code，而是
每天从豆包 detail 接口现读任务列表，按 `status` 与类型决定动作：

- `status=1` 且可驱动（勾选类 / 生成类 / 新出现的 `pc_task_*`）→ 自动完成并领取；
- `status=2` → 轮询领取（服务端有结算延迟，一次被拒不代表不可领）；
- `c2b_guide`（团队试用）、邀请类 → **跳过**（需真人企业认证，硬点反而有风险）；
- 里程碑若页面 `aria-disabled=true` → 记为「待结算」，不硬点，交给下次巡检重试。

两个账号**串行**处理（切换客户端 cookie jar → 执行 → 恢复原账号），带跨进程锁，
结束一定把客户端还原。默认只读预览，加 `--run` 才真正发对话、消耗额度：

```sh
node accounts.mjs tasks-daily                    # 只读：看每个账号今天要做什么
node accounts.mjs tasks-daily --run              # 真实执行（两账号切换+完成+领取+恢复）
node accounts.mjs tasks-daily --run --only 0ef2aa7e   # 只巡检某个账号
node accounts.mjs tasks-daily --run --gap 12000 --attempts 6   # 领取轮询参数
```

真机（2026-11-18）：A 账号 6400 → 6450（每日工作任务 +50）、B 账号
2750 → 3000（+50 任务 +200 签到），团队试用被正确跳过，客户端已恢复。
以后新增的 `pc_task_*` 任务只要完成方式不变，巡检会自动带上，无需改代码。

### 宿主签到自动切号（`options on`，不消耗额度）

`autoSwitchAccounts` 让宿主每 ~30 分钟触发的 `checkin()` 在「客户端当前登录的是
另一个账号」时，临时把客户端切到目标账号、领**已赚到的**签到/里程碑奖励、再恢复。
**这和做任务是两回事，不会消耗额度**：

- `autoSwitchAccounts`（`options on`）：只切号 + 点「签到/领已到账奖励」+ 恢复。
  奖励本来就已经赚到了（签到 +200、里程碑 +500），切号只是去把它领回来。
- `autoTasks` / `autoTasksDaily`（默认 `off`）：才会发对话做那 +100 的任务，
  **这个才消耗额度**。不开就永远不消耗。

Magpie UI 没有这个开关，所以用持久化配置文件（`~/.config/magpie/doubao-options.json`，
0600），宿主每次加载插件时读取。优先级：宿主显式值 > 该文件 > 内置默认 false。

```sh
node accounts.mjs options          # 查看当前开关
node accounts.mjs options on       # 开：每次宿主签到自动切号+领已赚奖励（不消耗额度）
node accounts.mjs options off      # 关：回到保守路径，只签客户端当前账号
```

真机（2026-11-21）：客户端在 A 时触发 B 的签到 → 自动切到 B、领「每日签到 +200 +
里程碑 +500」共 **+700**（3000→3700）、恢复到 A，`outcome=claimed`、
`clientRestored=true`，全程未发对话。

### 运行日志（`logs`，每次签到/巡检都留痕）

`doubao-state.json` 只保留**最后一次** sweep 摘要，无法回答「昨晚那次签到到底
干了什么、哪个任务被跳过」。所以每次执行都会往一个**追加式**日志写一行：

- 文件：`~/.config/magpie/doubao-run.log`（0600，JSONL，一行一次执行，只追加不覆盖）；
- 谁来写：宿主每 ~30 分钟触发的签到 hook、`checkin-all`、`tasks-daily`，每次执行
  每个账号各一行；
- 每行含：时间、账号、来源、`outcome`、是否已签、今日积分、累计、待领积分、
  **待完成任务清单**、message。任务没完成也照记，方便排查。

```sh
node accounts.mjs logs                      # 最近 25 条，新的在前
node accounts.mjs logs --limit 100           # 看更多
node accounts.mjs logs --account 木长沙       # 只看某个账号
node accounts.mjs logs --day                  # 按天汇总（北京时区）：执行/成功/失败/待结算/到账/未完成任务
```

**按天验证**：`logs --day` 按北京时间把每次执行聚合成一天的回馈——例如
`【2026-11-20】执行 9 次 · 成功 4 / 失败 2 / 待结算 1 · 到账 +250 点 ·
未完成 每日完成一项工作任务(8次)`。`outcome=pending` 表示页面点了领取但服务端
点数没涨（结算延迟或切号后卡片未渲染），**如实记为待结算而非误报成功**，下次巡检会重试。

日志写入失败绝不影响签到本身（best-effort）；测试会把日志重定向到临时目录，
不会污染真实日志。

### 本机账号切换

`lib/client-switch.mjs` 通过 CDP 覆写客户端的**账号相关** Cookie
（`Network.deleteCookies` → `Network.setCookie` → `Page.reload`），再读回 jar 比对
会话指纹。设备类 Cookie（`ttwid` / `s_v_web_id` / `msToken` / 主题）保持不动，
切换不会被当成一台新设备；写入时沿用原 Cookie 的 `.doubao.com` 作用域与
`secure` / `httpOnly` 标志，避免产生同名重复项。**验证不通过立即回滚**，编辑失败
也回滚；批量流程在 `finally` 里恢复你开始前的账号。

```sh
node accounts.mjs switch 小号      # 故意不恢复，供手动使用
node accounts.mjs verify           # 切换 → 指纹/服务端核验 → 恢复，全程不领取
```

`verify` 是这套机制的自证：先探测 CDP 能否写入并删除一个临时 Cookie，切到另一个
账号后用客户端新 jar 查 detail 接口（证明服务端看到的是目标账号的数据），最后
恢复并比对指纹是否回到原账号。

两个从真机逆向出来的坑（2026-11-14）：

1. **`Network.deleteCookies({name})` 单传名字删不掉带作用域的 Cookie。** 残留的
   host-only 同名项会和新写入的 `.doubao.com` 项并存，指纹读到的是旧账号的值 ——
   这正是第一次 `verify` 出现「恢复后指纹不匹配、混合会话」的原因。现在每次删除
   都同时按该 cookie 自身的 `domain`/`path`、按 `url`、再按裸 name 各删一次；
   切换与恢复共用同一个写入函数，不再各自实现。
2. **领取引擎自己会 reload 页面**，切换成功后仍可能再次漂移会话。所以两条领取
   路径都在 `claimRewards` 里加了「点击前账号守卫」：批量路径传
   `assertClientAccount`（漂移就重写 jar，仍不匹配就拒绝点击），插件 `checkin()`
   hook 传 `verifyClientAccount`（**只校验、不重写**，因为该路径默认不允许擅自
   切换你的客户端）。守卫拒绝会被 `sweepRewards` 升级成 `report.error`，
   `checkin-all` 的退出码也会反映失败账号数，绝不会静默报成「今天已签到」。

实测往返（本机双账号）：`CDP 可写 → 切到 A（指纹一致、服务端读到 A 的 4250 点）
→ 恢复到 B（指纹回到 B）`，全程不点击任何奖励。

### 批量签到

```sh
node accounts.mjs checkin-all --dry-run     # 只读：列出每个账号待领，不切换不点击
node accounts.mjs checkin-all               # 逐个切换 → 领取已赚奖励 → 恢复原账号
node accounts.mjs checkin-all --only 小号,主号   # 逗号分隔可指定多个
node accounts.mjs checkin-all --tasks probe --yes    # 显式开启「做任务赚新额度」，会花额度
```

严格串行（`maxConcurrency: 1`），并且有跨进程锁
（`doubao-accounts.json.checkin.lock`，15 分钟后自动清理）—— 每日自动化和手工
`checkin-all` 不会同时切换客户端、互相把对方切换后的账号当「原账号」恢复。流程是：
先快照当前会话，然后对每个账号用它自己的 Cookie 读状态、把客户端切过去、跑
`lib/sweep.mjs` 领取全部已赚奖励并服务端复核，最后在 `finally` 里恢复原账号并释放锁。
任一账号失败或恢复失败都会让退出码非 0，不会静默报成成功。任务模式默认 `off`
（只领已赚、不代做任务），与全局保守默认值一致；`probe` / `full` 需要额外 `--yes`。
`--no-restore` 可让客户端停在最后一个账号，但默认会恢复。

插件 hook 层面也支持同样的能力，但**默认关闭**：设置
`provider.doubao.autoSwitchAccounts = true`（或 `DOUBAO_AUTO_SWITCH=1`）后，
当 magpie 为账号 A 调用 `checkin()` 而客户端登录的是 B，插件会临时切到 A、
领取、然后恢复 B；关闭时仍然只给出明确的提示，绝不点错人的按钮。

| 场景 | 默认 | 需要显式开启 |
|---|---|---|
| 管理多个凭证、`status` 只读盘点 | ✅ | — |
| `checkin-all` 批量领取（命令触发） | ✅ | 领取本身即命令意图 |
| `checkin()` hook 自动切换客户端 | ⬜ | `autoSwitchAccounts` |
| 驱动任务赚新的 +100 额度 | ⬜ | `--tasks probe/full --yes` |

> 使用边界：以上仅适用于**本机、本人自有**的账号。账号池、代他人签到、规模化
> 养号都不在本项目的支持范围内；MIT 许可不表示平台允许这类用途，请自行遵守豆包
> 服务条款。

## 与官方 `packages/doubao-work` 的结构对齐

官方上游 `magpie-community/plugins` 的 `packages/doubao-work` 是同一宿主下的参考实现。本包按它的文件划分和入口契约对齐后，可以被官方 `scripts/check.mjs` 直接验收。

| 职责 | 官方 | 本包 |
|---|---|---|
| 插件装配 | `index.mjs`（`createPlugin` 工厂，可注入） | `index.mjs` |
| OpenCode 1.x 纯入口 | `opencode.mjs`（只 re-export default） | `opencode.mjs` |
| OpenCode 2.x 入口 | `opencode2.mjs`（default `{id, setup}`） | `opencode2.mjs`（官方 `scripts/opencode2.mjs` 的**原字节副本**） |
| CDP / 客户端驱动 | `cdp.mjs` | `lib/client-checkin.mjs`、`lib/client-switch.mjs` |
| 豆包协议 | `doubao.mjs` | `lib/im-http.mjs`、`lib/chat.mjs`、`lib/model-catalog.mjs`、`lib/conversation-model.mjs` |
| OpenAI 兼容层 | `openai.mjs` | `lib/chat.mjs` |
| 提示词折叠 | `prompt.mjs` | `lib/chat.mjs`（`foldHistory` / `textOf`） |
| 真实响应夹具 | `testdata/brief-list-2026-11-13.json` | `testdata/brief-list-2026-11-13.json` |
| 夹具回放测试 | `doubao-work.test.mjs`、`jsoncall.test.mjs` | `brief-list.test.mjs`、`model-catalog.test.mjs` |

`package.json` 同步为 `main: ./opencode.mjs` + `exports["."]: ./opencode2.mjs`，`files` 显式列出每个入口。这不是改名游戏：**OpenCode 1.x 会拒绝 main 里出现非插件导出**（原来的 `_internal` 对象就是这么被拒的），**2.x 只认 default `{id, setup}`**。对齐前官方校验明确报这两条；对齐后 `✓ doubao`。fork 的 `scripts/` 里放的是官方 `check.mjs` / `opencode2.mjs` / `registry.mjs` 的原字节（校验脚本命名为 `check-upstream.mjs`），用于单包验收；仓库原有的 `scripts/check.mjs` 保留，因为其它包尚未迁移 2.x，直接替换会让全量校验失败。

行为上也对齐了两处，都是实测发现的问题：

1. **`brief_list` 有两种响应形状**。官方响应把模型放在 `conf.mode_list` / `conf.model_list`，且行里**没有 `agent_mode` 字段**；本包原来只认 `data.entry_list[].active_switch_conf.menu_conf.item_list` 并强制 `agent_mode === 1`，拿到官方那种响应会解析出 **0 个模型**。现在两种形状都支持（`support_models` 过滤也照官方实现），并用官方真实夹具回放验证 10 个模型（自动 / 豆包 2.1 / DeepSeek / Kimi / GLM）全部拿到可绑定的 `model_item_key`。
2. **模型目录的降级语义**。官方在没能读到实时菜单时，给结果加 `Symbol.for("magpie.fellBack")`，让宿主保留账号原有模型选择；本包原来直接把静态表当权威结果返回，客户端一关就会覆盖用户已选的模型。现在 `cache-stale` / `fallback` / 无菜单都带该标记，登录结果也补上官方的 `name` 字段。

**保留的差异**（不是没对齐，是产品线不同）：官方驱动「豆包工作」桌面窗口在云端跑一个工作任务、没有私有账号库，也不做签到；本包用 Web 会话 Cookie 直连 `/samantha/chat/completion`，而且签到活动只能在豆包客户端 webview 里点击，所以必须保留 `accounts.mjs` 凭证库、客户端账号切换和 `sync-host` 宿主注册桥。官方没有这几样对应的文件。

## Platforms

macOS and Windows — the two platforms Doubao ships a desktop client for.

| | client | claim path |
|---|---|---|
| macOS | `/Applications/Doubao.app` (or `~/Applications`) | auto-install from the downloaded `.dmg`, then launch with the debug port |
| Windows | `%LOCALAPPDATA%\Doubao\Application\app\Doubao.exe` (also `Programs\Doubao`) | install it yourself; the plugin launches it with the debug port |
| Linux | none — Doubao has no Linux client | none; the cookie sign-in still gives chat and usage |

The client path, its profile directory, the relaunch command and the quit/kill
calls all come from `lib/platform.mjs`, so no macOS path is baked into the
claim code.

## What a request goes through

The agents speak Anthropic's Messages shape; this endpoint takes one turn of
text. So `lib/chat.mjs` folds the history into that turn — system prompt, then
each turn labelled, and the last user message echoed — and turns Doubao's SSE
back into Anthropic's events. Two consequences worth knowing:

- **Tool calls are not native.** A tool result reaches the model as text
  (`[tool result …]`), and a call it makes comes back as text. Agents that lean
  on structured tool use get text, not blocks.
- **Thinking is not sent as a thinking block.** An Anthropic thinking block
  needs a signature this protocol cannot give, and a made-up one is rejected
  outright. A `-deep` model's reasoning is delivered as ordinary text.

## Rate limits and bans

The endpoint is the page's, so the account is judged by the page's rules.

- `maxConcurrency: 1` is declared, so magpie queues each agent's requests
  instead of the vendor seeing several sessions at once.
- A `429` becomes a local cooldown that outlives the process; while it holds,
  the plugin sends nothing at all.
- A dead session (`401`/`403`, `710012001`, a captcha or a login wall) is
  remembered for the rest of the Beijing day, so a stale cookie costs one
  request, not ~48.

## Risks

The web protocol is undocumented and can change without notice. Using a web
account from a client that is not Doubao's own may not match its terms, and an
account can be restricted for it. Use an account you can afford to lose. If you
need Doubao models with a contract behind them, **Volcengine Ark**
(`api.volcengine.com`) is the supported route.

## Tests

```sh
HOME=$(mktemp -d) bun test      # 288 tests, no network: a local server plays Doubao
bun ../../scripts/check.mjs doubao            # fork 的插件契约校验
bun ../../scripts/check-upstream.mjs doubao   # 官方上游规范（含 1.x / 2.x 入口加载）
```

The sweep's tests inject the client, the claim engine and the task runner, so
they never launch a GUI and never spend quota; `checkin.test.mjs` additionally
pins `DOUBAO_CDP_PORT` to a dead port and sets `DOUBAO_CLIENT_AUTOLAUNCH=0`.

## Usage boundary and disclaimer

This project exists for personal learning, technical discussion and research
into how a signed-in web session is read and a conversation's model state is
written. It is not affiliated with ByteDance or Doubao, contains no credential
material, and does not bypass CAPTCHA or risk controls.

* **Permitted under the repository's MIT license**: reading, discussing,
  modifying and using the code, including on your own account.
* **Outside this project's scope**: running it for other people's accounts,
  account pools offered as a service, bulk operation, or bypassing platform
  controls. The MIT license does not imply Doubao permits such automation;
  check its terms of service.
* **Defaults**: chat / model catalog / balance and claiming already-earned
  credit are on; driving campaign tasks to earn new credit, and switching the
  live desktop client between accounts, are off. Multi-account credential
  management and read-only status scans are always available locally.
* **Risks**: account restriction, rate limiting, credit loss, breaking interface
  changes and third-party terms-of-service issues are entirely the user's.
  The software is provided "as is", without warranty.

This package is distributed under the repository's [MIT license](../../LICENSE).
Reading, forking and local use are permitted under that license; the software is
provided "as is", without warranty. A permissive code license does not override
Doubao's terms of service — read them before using automation on any account.
