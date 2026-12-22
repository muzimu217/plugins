// Daily task patrol: discover the day's tasks FRESH from the campaign detail
// response, then drive every doable one to completion + claim, for EVERY vault
// account (one client, switched one at a time).
//
// Why dynamic discovery matters (2026-11-18, user request): the activity's task
// list is refreshed daily and new tasks get added. Hardcoding a code set would
// silently miss them. So the *server* is the source of truth:
//
//   - a task is doable iff status===1 (未完成) and its type is one we know how
//     to drive (or a pc_task_* generic), and it is NOT the team-trial card;
//   - status===2 (待领取) is collected with polling;
//   - the c2b_guide / 团队试用 card is status 0 and its button reads 立即领 —
//     it is excluded by STATUS and by code, never by button text (clicking a
//     "立即领" that happens to be a different card is a real risk).
//
// Classification mirrors task-interact's two proven paths:
//   - select_work_fields → in-page checkbox panel
//   - everything else (Generators / WorkTaskMode / ScheduleSkill / new tasks)
//     → 去完成 → template or default prompt → SEND in the main chat → claim.
//
// The whole thing is opt-in: `autoTasksDaily` default OFF at the caller, and
// dry-run reads status only. It never touches the team-trial card and never
// claims a reward the server has not released.

import { selectAccounts } from "./checkin-all.mjs"
import {
  readClientIdentity, restoreClientAccount, switchClientAccount,
} from "./client-switch.mjs"
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { vaultPath } from "./account-vault.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Team / C2B / invite cards that need enterprise verification or a real person.
// Matched by code AND title so a future rename does not slip through.
const EXCLUDE_CODE_RE = /^(?:c2b_guide|.*team.*|.*invite.*|.*group.*trial.*)$/i
const EXCLUDE_TITLE_RE = /团队|企业认证|试用|邀请|拉上|解锁\s*\d+\s*天/

// Types we can drive end to end. select_work_fields is special; the rest all
// use the generate/chat path. Unknown pc_task_* still go through the generic
// path (that is how future tasks get picked up without a code change).
const FIELDS_TYPE = /^select_work_fields$/i
const GENERIC_CODE_RE = /^pc_task_/i

/**
 * Pure classifier. Given one campaign snapshot from campaign-read.mjs, return
 * the doable/claimable/skipped tasks. No I/O — fully unit-testable.
 *
 * @param {object} campaign
 * @returns {{todo:Array, claimable:Array, skipped:Array, points:number}}
 */
export function planPatrol(campaign) {
  const out = { todo: [], claimable: [], skipped: [], points: Number(campaign?.totalAmount) || 0 }

  // Daily sign-in: an un-checked account has a claimable +credit card. It is
  // collected by the reward engine's coordinate click (not the task click path).
  if (campaign?.checkin && !campaign.checkin.checkedIn) {
    out.claimable.push({
      code: "daily_signin", title: "每日签到", reward: Number(campaign.checkin.rewardAmount) || 0, route: "reward",
    })
  }

  // Milestone tiers already reached (status 2) — extra credit cards, also the
  // reward engine's path. status 1 milestones are not yet unlocked.
  for (const m of (Array.isArray(campaign?.milestones) ? campaign.milestones : [])) {
    if (Number(m.status) !== 2 || !m.code) continue
    out.claimable.push({ code: String(m.code), title: m.title || `累计 ${m.threshold} 点`, reward: Number(m.reward) || 0, route: "reward" })
  }

  for (const t of (Array.isArray(campaign?.tasks) ? campaign.tasks : [])) {
    const code = String(t.code ?? "")
    const title = String(t.title ?? "")
    const status = Number(t.status)
    const excluded = EXCLUDE_CODE_RE.test(code) || EXCLUDE_TITLE_RE.test(title) || t.kind === "c2b_guide"
    if (excluded) {
      out.skipped.push({ code, title, status, reason: "团队/试用/邀请类，需真人认证，自动跳过" })
      continue
    }
    if (t.kind === "daily_signin") continue // already covered by campaign.checkin above
    if (status === 2) {
      out.claimable.push({ code, title, reward: Number(t.reward) || 0, route: "task" })
      continue
    }
    if (status !== 1) continue // 0 未开放 / 3 已领取
    if (!code) { out.skipped.push({ code, title, status, reason: "缺少 campaign_code" }); continue }
    const route = FIELDS_TYPE.test(String(t.type ?? "")) || code === "select_work_fields"
      ? "fields"
      : (GENERIC_CODE_RE.test(code) || t.kind === "chat_activity" ? "generate" : null)
    if (!route) {
      out.skipped.push({ code, title, status, reason: `未知类型 ${t.type || t.kind || "?"}，默认不代做` })
      continue
    }
    out.todo.push({ code, title, route, reward: Number(t.reward) || 0, type: String(t.type ?? "") })
  }
  return out
}

// 0600 cross-process lock, same rationale as checkin-all: two patrols must not
// each snapshot the other's switched account as "original".
const LOCK_MAX_AGE_MS = 15 * 60_000
const lockPathOf = (p) => p || `${vaultPath()}.task-patrol.lock`
function acquireLock(p) {
  try {
    mkdirSync(dirname(p), { recursive: true })
    try {
      const raw = JSON.parse(readFileSync(p, "utf8"))
      const age = Date.now() - Date.parse(raw.at ?? "")
      let alive = false
      if (raw.pid) { try { process.kill(raw.pid, 0); alive = true } catch {} }
      if (!Number.isFinite(age) || age > LOCK_MAX_AGE_MS || !alive) unlinkSync(p)
    } catch {}
    const fd = openSync(p, "wx", 0o600)
    writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    closeSync(fd)
    return true
  } catch { return false }
}
function releaseLock(p) { try { unlinkSync(p) } catch {} }

function statusFailure(st) {
  if (!st) return "读活动状态失败"
  if (st.loginInvalid) return "会话已失效，请重新登录并重新捕获 Cookie"
  if (st.cooling) return "豆包限流中，稍后再试"
  if (st.unexpected) return `活动接口异常（${st.code}）`
  return null
}

/**
 * Run the patrol across all (or selected) accounts, serially.
 *
 * All side effects are injectable so the suite runs against fakes without
 * launching a GUI, spending quota or writing cookies.
 *
 * @param {object} opts
 * @param {Array}  opts.accounts          vault accounts (each .cookie)
 * @param {(a)=>Promise<object>} opts.readStatus
 * @param {(o)=>Promise<object>} opts.driveTasks   task-interact.completeTasks
 * @param {(o)=>Promise<object>} opts.claimAll     task-interact.claimAllPending
 * @param {number} [opts.port]
 * @param {boolean}[opts.dryRun]      read-only: no switch, no task, no claim
 * @param {string|string[]} [opts.only]
 * @param {boolean}[opts.restore]     restore the original client account (default true)
 * @param {number} [opts.gapMs]
 * @param {number} [opts.claimAttempts]
 * @param {number} [opts.claimGapMs]
 * @param {boolean}[opts.lock=false]  unit tests disable the process lock
 */
async function runTaskPatrol(opts = {}) {
  const {
    accounts = [], port = Number(process.env.DOUBAO_CDP_PORT ?? 9333),
    dryRun = false, only = null, restore = true, gapMs = 800,
    readStatus, driveTasks, claimAll,
    readClient = readClientIdentity,
    switchAccount = switchClientAccount,
    restoreAccount = restoreClientAccount,
  } = opts
  const chosen = selectAccounts(accounts, only)
  const report = {
    at: new Date().toISOString(), ok: false, dryRun, port,
    accountCount: chosen.length, accounts: [], restored: false,
    notes: [], error: null,
  }
  if (typeof readStatus !== "function" || typeof driveTasks !== "function" || typeof claimAll !== "function") {
    report.error = "缺少 readStatus / driveTasks / claimAll 注入"
    return report
  }
  if (!chosen.length) { report.error = "凭证库里没有可处理的账号"; return report }

  // Dry run: pure reads, no client, no switch. Show what WOULD be done.
  if (dryRun) {
    for (const a of chosen) {
      const st = await readStatus(a).catch((e) => ({ unexpected: true, code: String(e?.message ?? e) }))
      const bad = statusFailure(st)
      const plan = bad ? { todo: [], claimable: [], skipped: [], points: 0 } : planPatrol(st)
      report.accounts.push({
        id: a.id, label: a.label, fingerprint: a.fingerprint,
        outcome: bad ? "failed" : "dry-run",
        message: bad ?? "仅读取，未切换、未执行任务、未领取",
        pointsBefore: plan.points,
        todo: plan.todo, claimable: plan.claimable, skipped: plan.skipped,
      })
      if (gapMs) await sleep(gapMs)
    }
    report.ok = report.accounts.some((r) => r.outcome !== "failed")
    report.notes.push("dry-run：只读取状态，未切换客户端、未完成任务、未领取任何奖励")
    return report
  }

  const identity = await readClient({ port }).catch((e) => ({ ok: false, error: String(e?.message ?? e) }))
  if (!identity.ok) {
    report.error = `豆包客户端不可读，无法切换账号：${identity.error ?? "unknown"}`
    return report
  }
  const snapshot = identity.cookies
  report.notes.push(`开始前客户端账号指纹 ${identity.fingerprint || "未知"}（结束后恢复）`)

  try {
    for (const a of chosen) {
      const row = {
        id: a.id, label: a.label, fingerprint: a.fingerprint,
        switched: false, outcome: "failed", pointsBefore: 0, pointsAfter: 0,
        todo: [], claimable: [], skipped: [], completed: [], claimed: [],
        message: "", error: null,
      }
      const before = await readStatus(a).catch((e) => ({ unexpected: true, code: String(e?.message ?? e) }))
      const bad = statusFailure(before)
      if (bad) { row.message = bad; row.error = bad; report.accounts.push(row); continue }
      const plan = planPatrol(before)
      row.pointsBefore = plan.points
      row.checkedIn = Boolean(before.checkin?.checkedIn)
      row.todo = plan.todo
      row.claimable = plan.claimable
      row.skipped = plan.skipped

      // Already all done and claimed: no need to disturb the client at all.
      if (!plan.todo.length && !plan.claimable.length) {
        row.outcome = "done"
        row.message = "无待办任务、无待领奖励"
        report.accounts.push(row)
        if (gapMs) await sleep(gapMs)
        continue
      }

      const sw = await switchAccount({ port, cookie: a.cookie }).catch((e) => ({ ok: false, error: String(e?.message ?? e) }))
      if (!sw.ok) {
        row.message = `切换客户端账号失败：${sw.error ?? sw.code ?? "unknown"}`
        row.error = row.message
        report.accounts.push(row)
        if (sw.restored === false) { report.notes.push("切换回滚失败，已中止巡检以避免混合会话"); break }
        continue
      }
      row.switched = Boolean(sw.switched)

      try {
        if (plan.todo.length) {
          const drv = await driveTasks({
            port, codes: plan.todo.map((t) => t.code), cookie: a.cookie,
            field: plan.todo.find((t) => t.route === "fields") ? opts.field : undefined,
            autoLaunch: false, claimSweep: false,
          }).catch((e) => ({ error: String(e?.message ?? e), results: [] }))
          row.completed = (drv.results ?? []).map((r) => ({
            code: r.code, sent: Boolean(r.sent), claimed: r.claimed ?? null, error: r.error ?? null,
          }))
          if (drv.error) row.error = drv.error
        }
        // Poll-claim anything still at 领奖励 after the tasks settle (server lag).
        const cl = await claimAll({
          port, attempts: opts.claimAttempts, gapMs: opts.claimGapMs, autoLaunch: false,
        }).catch((e) => ({ error: String(e?.message ?? e), claimed: [] }))
        row.claimed = cl.claimed ?? []
        if (cl.error && !row.error) row.error = cl.error
      } catch (e) {
        row.error = String(e?.message ?? e)
      }

      const after = await readStatus(a).catch(() => null)
      if (after) {
        row.pointsAfter = Number(after.totalAmount) || 0
        row.checkedIn = Boolean(after.checkin?.checkedIn)
      }
      // Backfill today's credit for the host's account panel. The CLI is the
      // one that actually claimed, so it knows the real before/after delta —
      // the plugin's later read would otherwise see a stale baseline of 0.
      if (typeof opts.onDailyCredit === "function" && Number.isFinite(row.pointsAfter)) {
        const gained = Math.max(0, row.pointsAfter - row.pointsBefore)
        try {
          row.todayCredit = await opts.onDailyCredit({ account: a, gained, total: row.pointsAfter })
          if (gained > 0) row.message += ` · 今日 +${gained} 点`
        } catch {}
      }
      // Judge by the SERVER, not by the click result. `row.claimed` is what the
      // page buttons reported; with settlement lag (or a stale card after a
      // switch) a "claimed" click may not have credited. If there was work to
      // do but the lifetime total did not move and the server still shows the
      // sign-in/rewards pending, report `pending` — never a false green "done".
      const hadWork = row.todo.length > 0 || row.claimable.length > 0
      const gained = Number.isFinite(row.pointsAfter) && Number.isFinite(row.pointsBefore)
        ? row.pointsAfter - row.pointsBefore : 0
      const stillPending = after && (
        (after.checkin && !after.checkin.checkedIn) ||
        (Array.isArray(after.tasks) && after.tasks.some((t) => Number(t.status) === 2)) ||
        (Array.isArray(after.milestones) && after.milestones.some((m) => Number(m.status) === 2))
      )
      if (row.error && !row.claimed.length && !row.completed.some((c) => c.sent)) row.outcome = "failed"
      else if (hadWork && gained <= 0 && stillPending) row.outcome = "pending"
      else row.outcome = "done"
      row.message = `待办 ${row.todo.length} 项（已发出 ${row.completed.filter((c) => c.sent).length}）· 领取 ${row.claimed.length} 项` +
        (row.skipped.length ? ` · 跳过 ${row.skipped.length} 项（团队/试用）` : "") +
        (gained > 0 ? ` · 到账 +${gained}` : "") +
        (row.outcome === "pending" ? " · 服务端尚未结算，待下次巡检重试" : "") +
        (row.error ? ` · ⚠️ ${row.error}` : "")
      report.accounts.push(row)
      if (gapMs) await sleep(gapMs)
    }
  } finally {
    if (restore) {
      const r = await restoreAccount({ port, snapshot }).catch((e) => ({ ok: false, error: String(e?.message ?? e) }))
      report.restored = Boolean(r.ok)
      if (!r.ok) report.notes.push(`⚠️ 恢复原账号失败：${r.error ?? "指纹不一致"}，请在客户端手动重新登录原账号`)
      else report.notes.push("已恢复开始前的本机账号")
    } else {
      report.notes.push("按 --no-restore 要求，客户端停留在最后一个账号")
    }
  }
  report.failedCount = report.accounts.filter((r) => r.outcome === "failed").length
  report.ok = !report.error && report.failedCount === 0 && (restore ? report.restored : true)
  return report
}

/** Public entry: serialise real runs across processes. */
export async function runTaskPatrolAccounts(opts = {}) {
  if (opts.dryRun || opts.lock === false) return runTaskPatrol(opts)
  const p = lockPathOf(opts.lockPath)
  if (!acquireLock(p)) {
    return {
      at: new Date().toISOString(), ok: false, dryRun: false,
      accountCount: (opts.accounts ?? []).length, accounts: [], restored: false,
      notes: [], error: "另一个任务巡检正在运行（或 15 分钟内有未清理的锁），本次跳过",
    }
  }
  try { return await runTaskPatrol(opts) } finally { releaseLock(p) }
}
