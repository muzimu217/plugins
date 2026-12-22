#!/usr/bin/env node
// Multi-account credential manager + local-client switch + batch check-in.
//
// magpie stores one auth object per account, but the Doubao desktop client is
// signed in to ONE account and the campaign can only be claimed inside it. This
// tool is the missing piece: keep several cookie jars, switch the local client
// between them, and check in each one in turn — then put the user's own account
// back.
//
// Everything that changes the GUI is an explicit command. Nothing here runs on
// install, on a host hook, or on a timer by itself.
//
// Usage:
//   node accounts.mjs list                          # redacted account table
//   node accounts.mjs import                       # seed from magpie's plugin-auth.json
//   node accounts.mjs add --label 小号 --cookie 'sessionid=…; sid_tt=…'
//   node accounts.mjs add --from-client --label 客户端当前账号
//   node accounts.mjs remove <id|label|uid>
//   node accounts.mjs active [ref]                 # show or set the active account
//   node accounts.mjs status                      # READ ONLY: pending rewards per account
//   node accounts.mjs switch <ref>                # leave the client on that account
//   node accounts.mjs verify                      # switch -> verify -> restore proof
//   node accounts.mjs checkin-all --dry-run       # read only, no switch/click
//   node accounts.mjs checkin-all                 # switch each, claim earned rewards, restore
//   node accounts.mjs checkin-all --tasks probe --only 小号
//   node accounts.mjs sync-host --dry-run         # preview registering accounts in magpie
//   node accounts.mjs sync-host                   # make the app show one row per account
//
// The vault is private to this plugin. sync-host is the bridge that writes the
// same accounts into magpie's own plugin-auth.json as `doubao` / `doubao#slot`,
// because THAT file — not the vault — is what the desktop app enumerates.
//
// Env: MAGPIE_DOUBAO_ACCOUNTS (vault path), DOUBAO_CDP_PORT (default 9333).

import {
  activeAccount,
  findAccount,
  importHostAccounts,
  listAccounts,
  publicAccounts,
  recordResult,
  refreshAccountNames,
  removeAccount,
  setActive,
  upsertAccount,
} from "./lib/account-vault.mjs"
import { sessionFingerprint } from "./lib/account-identity.mjs"
import { harvestClientCookies } from "./lib/client-checkin.mjs"
import {
  probeCookieWrite,
  readClientIdentity,
  restoreClientAccount,
  switchClientAccount,
} from "./lib/client-switch.mjs"
import { readCampaign, summarizeCampaign } from "./lib/campaign-read.mjs"
import { checkinAllAccounts } from "./lib/checkin-all.mjs"
import { hostAccountSummary, syncHostAccounts } from "./lib/host-accounts.mjs"
import { recordDailyCredit } from "./lib/daily-credit.mjs"
import { appendRunLog } from "./lib/run-log.mjs"

const argv = process.argv.slice(2)
const cmd = argv[0] || "list"
const port = Number(process.env.DOUBAO_CDP_PORT ?? 9333)

const flag = (name) => argv.includes(`--${name}`)
function valueOf(name, fallback = "") {
  const i = argv.indexOf(`--${name}`)
  if (i < 0 || i + 1 >= argv.length || argv[i + 1].startsWith("--")) return fallback
  return argv[i + 1]
}
const short = (s) => (String(s ?? "").length > 12 ? `${String(s).slice(0, 12)}…` : String(s ?? ""))

function printAccounts() {
  const rows = publicAccounts()
  if (!rows.length) {
    console.log("凭证库为空。先运行：node accounts.mjs import（从 magpie 导入），或 add --from-client（读取本机客户端）。")
    return 0
  }
  console.log(`共 ${rows.length} 个账号：`)
  for (const [i, a] of rows.entries()) {
    const last = a.lastResult ? ` · 上次 ${a.lastResult.outcome}${a.lastResult.credit ? ` +${a.lastResult.credit}` : ""}` : ""
    const nameTag = a.name && a.name !== a.label ? `「${a.name}」` : ""
    console.log(
      `  ${i + 1}. ${a.active ? "*" : " "} ${a.label.padEnd(16)} ${nameTag}id=${a.id} uid=${a.uid ? "已登记" : "-"} ` +
      `fp=${short(a.fingerprint)} cookies=${a.cookieCount} ${a.source}${last}`,
    )
  }
  return 0
}

async function cmdStatus() {
  const accounts = listAccounts()
  if (!accounts.length) { console.log("凭证库为空，先 import 或 add。"); return 1 }
  console.log(`=== 只读状态扫描（${accounts.length} 个账号，不切换客户端、不领取）===`)
  let total = 0
  for (const a of accounts) {
    const st = await readCampaign(a.cookie, { deviceSeed: a.uid || a.id })
    const line = summarizeCampaign(st)
    console.log(`\n[${a.label}] fp=${short(a.fingerprint)}`)
    console.log(`  ${line}`)
    if (st.loginInvalid || st.unexpected || st.cooling) continue
    const pending = []
    if (st.checkin && !st.checkin.checkedIn) pending.push(`每日签到 +${st.checkin.rewardAmount}`)
    for (const m of st.milestones ?? []) if (m.status === 2) pending.push(`${m.title || m.code} +${m.reward}`)
    for (const t of st.tasks ?? []) if (t.status === 2 && t.kind !== "daily_signin") pending.push(`${t.title || t.code} +${t.reward}`)
    if (pending.length) console.log(`  待领取：${pending.join("、")}`)
    const todo = (st.tasks ?? []).filter((t) => t.status === 1 && t.kind !== "daily_signin")
    if (todo.length) console.log(`  待完成：${todo.map((t) => t.title || t.code).join("、")}（需真实使用，默认不代做）`)
    total += Number(st.totalAmount) || 0
  }
  console.log(`\n合计累计额度 ${total} 点。以上均为只读查询。`)
  return 0
}

async function cmdVerify() {
  console.log("=== 本机账号切换能力验证（会切换再恢复，不领取任何奖励）===")
  const probe = await probeCookieWrite({ port })
  console.log(`CDP Cookie 可写：${probe.ok && probe.written && probe.removed ? "是" : `否（${probe.error ?? "写入/删除未成立"}）`}`)
  if (!probe.ok) return 1

  const before = await readClientIdentity({ port })
  if (!before.ok) { console.log(`读不到客户端会话：${before.error}`); return 1 }
  console.log(`切换前：fp=${short(before.fingerprint)} · ${before.count} 个 Cookie`)

  const accounts = listAccounts()
  const ref = valueOf("ref")
  const target = ref ? findAccount(ref) : accounts.find((a) => a.fingerprint && a.fingerprint !== before.fingerprint)
  if (!target) {
    console.log("凭证库里没有与当前客户端不同的账号：add --from-client 或 import 后再验证。")
    return 1
  }
  console.log(`目标账号：${target.label} fp=${short(target.fingerprint)}`)

  const sw = await switchClientAccount({ port, cookie: target.cookie })
  console.log(`切换：${sw.ok ? (sw.switched ? "成功" : "本来就是该账号") : `失败（${sw.error ?? sw.code}）`}`)
  if (!sw.ok) return 1

  const after = await readClientIdentity({ port })
  console.log(`切换后：fp=${short(after.fingerprint)} · 与目标一致=${after.fingerprint === sessionFingerprint(target.cookie)}`)
  // Server-side proof that the webview really belongs to the target account.
  const st = await readCampaign(after.header, { deviceSeed: target.uid || target.id })
  console.log(`服务端核验：${st.loginInvalid ? "会话失效" : `累计 ${st.totalAmount} 点 · ${st.checkin?.checkedIn ? "今日已签" : "今日未签"}`}`)

  const restored = await restoreClientAccount({ port, snapshot: before.cookies })
  const final = await readClientIdentity({ port })
  console.log(`恢复：${restored.ok ? "成功" : `失败（${restored.error}）`} · 最终 fp=${short(final.fingerprint)} · 与原账号一致=${final.fingerprint === before.fingerprint}`)
  // The server-side read is part of the verdict, not just a printed detail:
  // a session the API refuses must not count as a successful switch.
  return sw.ok && after.fingerprint === sessionFingerprint(target.cookie) &&
    !st.loginInvalid && !st.unexpected && !st.cooling &&
    restored.ok && final.fingerprint === before.fingerprint ? 0 : 1
}

async function cmdCheckinAll() {
  const accounts = listAccounts()
  const dryRun = flag("dry-run")
  const onlyArg = valueOf("only")
  const only = onlyArg ? onlyArg.split(",").map((s) => s.trim()).filter(Boolean) : null
  const taskMode = valueOf("tasks", "off")
  const restore = !flag("no-restore")
  if (!["off", "probe", "full"].includes(taskMode)) {
    console.error("--tasks 只能是 off | probe | full")
    return 1
  }
  if (taskMode !== "off" && !flag("yes")) {
    console.error("--tasks probe/full 会真实运行任务并消耗额度，确认请加 --yes（默认 off 只领取已赚奖励）。")
    return 1
  }
  console.log(`=== 多账号批量签到（${dryRun ? "dry-run 只读" : "真实执行"} · 任务模式 ${taskMode} · 账号 ${accounts.length} 个 · 结束恢复=${restore}）===`)
  const report = await checkinAllAccounts({
    accounts,
    port,
    dryRun,
    taskMode,
    only,
    restore,
    gapMs: flag("fast") ? 0 : 800,
    readStatus: (a) => readCampaign(a.cookie, { deviceSeed: a.uid || a.id }),
  })
  if (report.error) console.error(`错误：${report.error}`)
  for (const [i, r] of report.accounts.entries()) {
    console.log(`\n${i + 1}. [${r.label}] ${r.outcome}${r.switched ? " · 已切换本机账号" : ""}`)
    console.log(`   ${r.message || "(无)"}`)
    if (r.pending?.length) console.log(`   待领取 ${r.pending.length} 项：${r.pending.map((p) => `${p.label} +${p.credit}`).join("、")}`)
    if (r.todos?.length) console.log(`   待完成 ${r.todos.length} 项：${r.todos.map((t) => t.title || t.code).join("、")}`)
    if (!dryRun && !r.message?.includes("会话已失效")) {
      recordResult(r.id, { outcome: r.outcome, credit: r.credit, message: r.message })
    }
    // Append-only trace of this run, one line per account.
    appendRunLog({
      source: dryRun ? "checkin-all:dry" : "checkin-all",
      account: r.label || r.id, accountKey: r.id,
      outcome: r.outcome, checkedIn: r.checkedIn,
      todayCredit: r.credit, total: r.total,
      pendingTasks: (r.todos || []).map((t) => t.title || t.code),
      pendingCredit: (r.pending || []).reduce((n, p) => n + (Number(p.credit) || 0), 0),
      message: r.message,
    })
  }
  const restoredText = dryRun ? "不适用（只读）" : report.restored ? "已恢复" : "⚠️ 未恢复"
  console.log(`\n合计待领/已领 ${report.totalCredit} 点 · 失败 ${report.failedCount ?? 0} 个 · 原账号${restoredText}`)
  for (const n of report.notes) console.log(`注：${n}`)
  return report.ok ? 0 : 1
}

async function cmdSyncHost() {
  const dryRun = flag("dry-run")
  // Resolve real nicknames first when any stored account is missing one, so the
  // host shows the user's actual name instead of a fingerprint label.
  if (!dryRun && !flag("no-name")) {
    const accounts = listAccounts()
    if (accounts.some((a) => !a.name)) {
      const n = await refreshAccountNames().catch(() => ({ refreshed: 0, errors: [] }))
      if (n.refreshed) console.log(`已刷新 ${n.refreshed} 个账号的真实昵称（accounts.doubao.com）`)
      for (const e of n.errors ?? []) console.log(`  ⚠️ 昵称获取失败：${e}`)
    }
  }
  const r = syncHostAccounts({ dryRun })
  if (!r.ok) { console.error(`同步失败：${r.error}`); return 1 }
  console.log(`=== ${dryRun ? "预演（不写入）" : "同步到 Magpie 原生账号"} ===`)
  console.log(`凭证文件：${r.path}`)
  const words = { added: "新增", updated: "更新", unchanged: "已存在", skipped: "跳过" }
  for (const row of r.rows) {
    console.log(`  ${words[row.action] ?? row.action} ${row.label} → ${row.key ?? "-"} fp=${short(row.fingerprint)} ${row.reason ?? ""}`)
  }
  if (r.orphans?.length) console.log(`  宿主里已有、凭证库没有的账号（保留不动）：${r.orphans.join("、")}`)
  console.log(`宿主 doubao 账号数：${r.before.length} → ${r.after?.length ?? r.afterCount}`)
  if (r.backup) console.log(`原文件已备份：${r.backup}`)
  if (!dryRun) {
    const s = hostAccountSummary()
    console.log(`回读校验：${s.count} 个账号（${s.names.join("、")}）`)
    console.log("在 Magpie 里切一次供应商页即可看到新账号；宿主按 plugin-auth.json 的键重新枚举，无需重启。")
  }
  return 0
}

async function main() {
  switch (cmd) {
    case "list":
    case "ls":
      return printAccounts()
    case "import": {
      const r = importHostAccounts()
      console.log(`从 magpie 凭证库导入：新增 ${r.added}，更新 ${r.updated}，跳过 ${r.skipped}`)
      for (const e of r.errors) console.log(`  ⚠️ ${e}`)
      if (!flag("no-name")) {
        const n = await refreshAccountNames().catch((e) => ({ refreshed: 0, failed: 0, errors: [e?.message ?? String(e)] }))
        if (n.refreshed) console.log(`已刷新 ${n.refreshed} 个账号的真实昵称（accounts.doubao.com）`)
        for (const e of n.errors) console.log(`  ⚠️ 昵称获取失败：${e}`)
      }
      return printAccounts()
    }
    case "add": {
      let input
      if (flag("from-client")) {
        const h = await harvestClientCookies({ port })
        if (!h.ok) { console.error(`读取本机客户端失败：${h.error}`); return 1 }
        input = { cookie: h.cookie, uid: h.uid, label: valueOf("label", "客户端当前账号"), source: "doubao-desktop" }
      } else {
        const cookie = valueOf("cookie") || process.env.DOUBAO_COOKIE || ""
        if (!cookie) { console.error("需要 --cookie 'sessionid=…; sid_tt=…' 或 --from-client"); return 1 }
        input = { cookie, uid: valueOf("uid"), label: valueOf("label"), source: "manual" }
      }
      try {
        const r = upsertAccount(input)
        console.log(`${r.created ? "已添加" : "已更新"}：${r.account.label} id=${r.account.id} fp=${short(r.account.fingerprint)}（Cookie 未打印）`)
        if (!flag("no-name")) {
          const n = await refreshAccountNames().catch((e) => ({ refreshed: 0, errors: [e?.message ?? String(e)] }))
          if (n.refreshed) console.log(`已刷新真实昵称${r.account.name ? `：${r.account.name}` : ""}`)
          for (const e of n.errors) console.log(`  ⚠️ 昵称获取失败：${e}`)
        }
        return printAccounts()
      } catch (e) {
        console.error(`添加失败：${e?.message ?? e}`)
        return 1
      }
    }
    case "remove":
    case "rm": {
      const ref = argv[1]
      if (!ref) { console.error("用法：remove <id|label|uid>"); return 1 }
      const r = removeAccount(ref)
      if (!r.removed) { console.error(`找不到账号「${ref}」`); return 1 }
      console.log(`已移除：${r.account.label}`)
      return printAccounts()
    }
    case "active": {
      const ref = argv[1]
      if (!ref) {
        const a = activeAccount()
        console.log(a ? `当前 active：${a.label} id=${a.id} fp=${short(a.fingerprint)}` : "凭证库为空")
        return 0
      }
      const r = setActive(ref)
      if (!r.ok) { console.error(r.error); return 1 }
      console.log(`已设为 active：${r.account.label}`)
      return 0
    }
    case "status":
      return await cmdStatus()
    case "switch": {
      const ref = argv[1] || valueOf("ref")
      const a = findAccount(ref)
      if (!a) { console.error(`找不到账号「${ref}」，先运行 list`); return 1 }
      const before = await readClientIdentity({ port })
      const r = await switchClientAccount({ port, cookie: a.cookie })
      console.log(r.ok
        ? `已切换到 ${a.label}（${r.switched ? "写入新会话" : "本来就是该账号"}），fp=${short(r.to)}。注意：switch 命令故意不恢复原账号。`
        : `切换失败：${r.error ?? r.code}${r.restored ? "（已回滚）" : ""}`)
      if (before.ok && !r.ok) console.log(`原账号 fp=${short(before.fingerprint)}`)
      return r.ok ? 0 : 1
    }
    case "verify":
      return await cmdVerify()
    case "checkin-all":
      return await cmdCheckinAll()
    case "sync-host":
      return await cmdSyncHost()
    case "refresh-names": {
      const n = await refreshAccountNames()
      console.log(`刷新昵称：成功 ${n.refreshed}，失败 ${n.failed}，跳过 ${n.skipped}`)
      for (const e of n.errors) console.log(`  ⚠️ ${e}`)
      return n.failed ? 1 : 0
    }
    case "options": {
      // Durable plugin toggles the host UI has no switch for. `options on|off`
      // sets autoSwitchAccounts; `options` prints the current file.
      const { readOptions, writeOptions, optionsPath } = await import("./lib/plugin-options.mjs")
      const want = argv[1]
      if (want === "on" || want === "off" || want === "true" || want === "false") {
        const val = want === "on" || want === "true"
        const next = writeOptions({ autoSwitchAccounts: val })
        console.log(`已写入 ${optionsPath()}：autoSwitchAccounts=${next.autoSwitchAccounts}`)
        console.log(val
          ? "效果：宿主下次加载插件后，每次签到会临时把客户端切到该账号、领取已赚奖励、再恢复——只领奖不消耗额度（autoTasksDaily 仍 off）。"
          : "效果：宿主签到回到保守路径——只签客户端当前账号，另一账号不再自动切换。")
        return 0
      }
      console.log(`插件选项（${optionsPath()}）：`)
      console.log(JSON.stringify(readOptions(), null, 2))
      console.log("用法：node accounts.mjs options on|off  （切换 autoSwitchAccounts；默认 off）")
      return 0
    }
    case "logs": {
      // Append-only run log: every check-in / patrol, newest first. This is the
      // trace to use when asking "what did the plugin actually do last night?".
      const { readRunLog, formatRunLine, runLogPath, summarizeByDay, formatDaySummary } = await import("./lib/run-log.mjs")
      if (flag("day")) {
        // Per-day digest: the "按天回馈/验证" view.
        const all = readRunLog(0)
        const days = summarizeByDay(all)
        console.log(`按天汇总（${runLogPath()}）— 北京时区，`)
        if (!days.length) { console.log("  （暂无记录）"); return 0 }
        console.log(formatDaySummary(days))
        return 0
      }
      const limit = Math.max(1, Number(valueOf("limit", "25")) || 25)
      const rows = readRunLog(limit)
      console.log(`运行日志（${runLogPath()}）— 最近 ${rows.length} 条，新的在前：`)
      if (!rows.length) {
        console.log("  （暂无记录。宿主每次自动签到、checkin-all、tasks-daily 都会各写一行。）")
        return 0
      }
      const acct = valueOf("account")
      const shown = acct ? rows.filter((r) => `${r.account}${r.accountKey}`.includes(acct)) : rows
      for (const r of shown) console.log(formatRunLine(r))
      return 0
    }
    case "tasks-open": {
      const { openInteractiveTasks } = await import("./lib/task-interact.mjs")
      const codes = argv.slice(1).filter((a) => !a.startsWith("--"))
      const r = await openInteractiveTasks({
        port,
        codes: codes.length ? codes : undefined,
        autoLaunch: flag("launch"),
        pickOption: !flag("no-pick"),
      })
      if (r.error) { console.error(`无法执行：${r.error}`); return 1 }
      console.log(`客户端：${r.clientFound ? "已连接" : "未连接"}，处理 ${r.results.length} 个互动任务`)
      for (const x of r.results) {
        if (x.error) console.log(`  ✗ ${x.code}：${x.error}`)
        else console.log(`  ✓ ${x.code}：已打开${x.picked ? `，选中「${x.picked}」` : ""}（${x.steps.join(" → ")}）`)
      }
      console.log("说明：本命令用原生 .click() 打开「去完成」与其模板选择器；模板选中后跳到对话/生成界面这一步当前构建无法用合成事件驱动，需在客户端里手动点一下模板。")
      return 0
    }
    case "tasks-complete": {
      const { completeTasks } = await import("./lib/task-interact.mjs")
      const codes = argv.slice(1).filter((a) => !a.startsWith("--"))
      const r = await completeTasks({ port, codes: codes.length ? codes : undefined, field: valueOf("field"), autoLaunch: flag("launch") })
      if (r.error) { console.error(`无法执行：${r.error}`); return 1 }
      console.log(`客户端：${r.clientFound ? "已连接" : "未连接"}，处理 ${r.results.length} 个任务`)
      for (const x of r.results) {
        if (x.supported === false) console.log(`  ⏭ ${x.code}：${x.error}`)
        else if (x.error) console.log(`  ✗ ${x.code}：${x.error}`)
        else console.log(`  ✓ ${x.code}：${(x.steps || []).join(" → ")}${x.claimed ? `（已领取「${x.claimed}」）` : ""}`)
      }
      if (r.claimSweep) {
        const cs = r.claimSweep
        console.log(`收尾领取：发现 ${cs.found.length} 项可领，成功 ${cs.claimed.length} 项${cs.claimed.length ? `（${cs.claimed.join(", ")}）` : ""}`)
        for (const x of cs.results) if (!x.claimed) console.log(`  … ${x.code}：暂未领到（服务端结算延迟，可稍后跑 tasks-claim 轮询）`)
      }
      console.log("说明：全程用原生 .click() 驱动。select_work_fields 走勾选→确定；文档/表格/PPT/定时提醒/每日工作任务走 去完成→选模板→在主对话窗口发送→领取。领取有服务端结算延迟，收尾会自动轮询；仍失败可用 tasks-claim 多次轮询。")
      return 0
    }
    case "tasks-claim": {
      const { claimAllPending } = await import("./lib/task-interact.mjs")
      const codes = argv.slice(1).filter((a) => !a.startsWith("--"))
      const r = await claimAllPending({
        port,
        codes: codes.length ? codes : undefined,
        attempts: Math.max(1, Number(valueOf("attempts", "8")) || 8),
        gapMs: Math.max(1000, Number(valueOf("gap", "15000")) || 15000),
        autoLaunch: flag("launch"),
      })
      if (r.error) { console.error(`无法执行：${r.error}`); return 1 }
      console.log(`客户端：${r.clientFound ? "已连接" : "未连接"}；页面可领 ${r.found.length} 项`)
      for (const f of r.found) console.log(`  · ${f.code}（${f.label}）`)
      for (const x of r.results) {
        console.log(x.claimed ? `  ✓ ${x.code}：已领取「${x.claimed}」（第 ${x.attempts} 次）` : `  … ${x.code}：未领到（试了 ${x.attempts} 次）`)
      }
      console.log(r.claimed.length ? `共领取 ${r.claimed.length} 项：${r.claimed.join(", ")}` : "没有可领取项（可能已领完，或需稍后再试）")
      console.log("说明：服务端对领取有结算延迟，本命令会按 --gap（默认 15s）轮询 --attempts 次（默认 8）；只点「领奖励」，不点「去完成」、不发对话。")
      return 0
    }
    case "tasks-daily": {
      // Daily patrol: discover the day's tasks FRESH per account, drive every
      // doable one, then poll-claim. Skips team-trial/invite cards. Two accounts
      // are handled serially with a client switch + restore and a cross-process
      // lock. Default is a DRY RUN — pass --run to actually spend quota.
      const { runTaskPatrolAccounts } = await import("./lib/task-patrol.mjs")
      const { completeTasks, claimAllPending } = await import("./lib/task-interact.mjs")
      const { claimRewards } = await import("./lib/rewards.mjs")
      const dryRun = !flag("run")
      const onlyArg = valueOf("only")
      const only = onlyArg ? onlyArg.split(",").map((s) => s.trim()).filter(Boolean) : null
      const r = await runTaskPatrolAccounts({
        accounts: listAccounts(),
        port,
        dryRun,
        only,
        restore: !flag("no-restore"),
        field: valueOf("field") || undefined,
        claimAttempts: Math.max(1, Number(valueOf("attempts", "6")) || 6),
        claimGapMs: Math.max(1000, Number(valueOf("gap", "12000")) || 12000),
        readStatus: (a) => readCampaign(a.cookie, { deviceSeed: a.uid || a.id }),
        driveTasks: (o) => completeTasks(o),
        // Tell the plugin's usage/checkin hook how much THIS account actually
        // gained today, so the panel shows "今日 +N 点" instead of a stale 0.
        onDailyCredit: ({ account, gained, total }) => {
          const key = account.uid ? `uid:${account.uid}` : `doubao:${account.id}`
          return recordDailyCredit(key, total, gained)
        },
        // Two claim engines, because the activity uses two click mechanisms:
        //   - 签到/里程碑「额外领 N 点额度」→ claimRewards (coordinate click works)
        //   - 任务「领奖励」→ claimAllPending (native .click() required)
        // Both are idempotent, so a card already claimed is simply skipped.
        claimAll: async (o) => {
          const reward = await claimRewards({ port, autoLaunch: false, maxClicks: 12 })
          const tasks = await claimAllPending(o)
          const claimed = [
            ...(reward.clicked ?? []),
            ...(tasks.claimed ?? []),
          ]
          return {
            claimed,
            clicked: reward.clicked ?? [],
            error: (reward.error && tasks.error) ? `${reward.error}; ${tasks.error}` : (reward.error || tasks.error || null),
          }
        },
      })
      if (r.error) { console.error(`无法执行：${r.error}`); return 1 }
      console.log(`每日巡检：${dryRun ? "只读预览（加 --run 才会真正执行）" : "真实执行"} · ${r.accountCount} 个账号 · 客户端${r.restored ? "已恢复" : (dryRun ? "未动" : "⚠️ 未恢复")}`)
      for (const a of r.accounts) {
        const head = `${a.label}（${short(a.fingerprint)}）`
        if (a.outcome === "failed") { console.log(`  ✗ ${head}：${a.message || a.error}`); continue }
        if (a.outcome === "pending") console.log(`  ○ ${head}：${a.message || "服务端待结算"}`)
        console.log(`  · ${head}：${a.message || "无变化"} · 点数 ${a.pointsBefore ?? "?"}${a.pointsAfter ? ` → ${a.pointsAfter}` : ""}`)
        if (a.todo?.length) console.log(`      待办：${a.todo.map((t) => `${t.code}(${t.route},+${t.reward})`).join("、")}`)
        if (a.claimable?.length) console.log(`      待领：${a.claimable.map((t) => `${t.code}(+${t.reward})`).join("、")}`)
        if (a.completed?.length) for (const c of a.completed) console.log(`      ${c.sent ? "✓" : "·"} 完成 ${c.code}${c.claimed ? ` → 领「${c.claimed}」` : ""}${c.error ? `（${c.error}）` : ""}`)
        if (a.claimed?.length) console.log(`      已领取：${a.claimed.join("、")}`)
        if (a.skipped?.length) console.log(`      跳过：${a.skipped.map((s) => s.code || s.title).join("、")}`)
        // One append-only line per account so every patrol is traceable.
        appendRunLog({
          source: dryRun ? "tasks-daily:dry" : "tasks-daily",
          account: a.label || "", accountKey: a.fingerprint || "",
          outcome: dryRun ? "dry-run" : (a.outcome || "done"),
          checkedIn: a.checkedIn,
          todayCredit: (a.pointsAfter || a.pointsBefore || 0) - (a.pointsBefore || 0),
          total: a.pointsAfter || a.pointsBefore || 0,
          pendingCredit: (a.claimable || []).reduce((n, t) => n + (Number(t.reward) || 0), 0),
          pendingTasks: (a.todo || []).map((t) => t.title || t.code),
          message: a.message || a.error || "",
        })
      }
      for (const n of r.notes) console.log(`  ℹ ${n}`)
      console.log("说明：任务从豆包 detail 接口每天动态发现，新增任务只要属于可驱动类型就会被巡检；团队试用/邀请类自动跳过。--run 会真实发对话并消耗额度。")
      return r.ok ? 0 : 1
    }
    case "help":
    case "-h":
      console.log("命令：list | import | add | remove | active | status | switch | verify | checkin-all | sync-host | refresh-names | options | tasks-open | tasks-complete | tasks-claim | tasks-daily | logs")
      console.log("详见文件头注释；status / checkin-all --dry-run / tasks-open / tasks-daily（默认只读）均为只读查询。options on|off 开关 autoSwitchAccounts（宿主签到自动切号+领已赚奖励，不消耗额度）；tasks-complete 完成全部互动任务；tasks-claim 对「领奖励」轮询领取；tasks-daily 每日动态巡检并在两账号间切换+恢复，加 --run 才真正执行。refresh-names 把账号显示名更新为豆包真实昵称。logs 查看每次签到/巡检的追加式运行日志（--limit N / --account X / --day）。")
      return 0
    default:
      console.error(`未知命令：${cmd}（用 help 查看）`)
      return 1
  }
}

process.exit(await main())
