// Check in EVERY account in the vault, one client, one at a time.
//
// The desktop client can be signed in to only one account, and the campaign
// can only be claimed inside it. So the batch is strictly serial:
//
//   snapshot the user's current session
//   for each account:
//       read that account's campaign with its own cookie   (no client needed)
//       switch the client's jar to that account           (CDP + fingerprint verify)
//       sweep: click every earned reward, re-read server-side to prove it
//   finally: put the user's original account back
//
// Reads never need the client, so `--dry-run` can show every account's pending
// welfare tasks without touching the GUI at all. Switching, clicking and
// restoring only happen when the caller explicitly asks for a real run.
//
// All I/O is injectable; the suite runs the whole loop against fakes without
// launching a GUI, spending quota or writing a cookie.

import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

import { claimableCredit, claimTargets, todoTasks } from "./campaign.mjs"
import { assertClientAccount, readClientIdentity, restoreClientAccount, switchClientAccount } from "./client-switch.mjs"
import { sweepRewards, summarizeSweep, TASK_MODES } from "./sweep.mjs"
import { vaultPath } from "./account-vault.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// One client, one switcher. A daily automation and a manual `checkin-all`
// running at the same time would each snapshot the other's switched account as
// "the original" and restore the wrong one. The lock is a plain 0600 file with
// a timestamp; a crashed process cannot block the next run for more than 15 min.
const LOCK_MAX_AGE_MS = 15 * 60_000

function lockPathOf() {
  return `${vaultPath()}.checkin.lock`
}

function acquireLock(p) {
  try {
    mkdirSync(dirname(p), { recursive: true })
    // Remove a stale lock (old, or from a process that is no longer alive).
    try {
      const raw = JSON.parse(readFileSync(p, "utf8"))
      const age = Date.now() - Date.parse(raw.at ?? "")
      let alive = false
      if (raw.pid) { try { process.kill(raw.pid, 0); alive = true } catch {} }
      if (!Number.isFinite(age) || age > LOCK_MAX_AGE_MS || !alive) unlinkSync(p)
    } catch { /* no lock file, or unreadable: try to create one below */ }
    const fd = openSync(p, "wx", 0o600)
    writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    closeSync(fd)
    return true
  } catch {
    return false
  }
}

function releaseLock(p) {
  try { unlinkSync(p) } catch {}
}

/** Pick the accounts a run should touch. `only` matches id/label/uid/prefix. */
export function selectAccounts(accounts, only) {
  const list = Array.isArray(accounts) ? accounts.filter((a) => a && a.cookie) : []
  if (!only) return list
  const refs = (Array.isArray(only) ? only : [only]).map((x) => String(x).trim().toLowerCase()).filter(Boolean)
  if (!refs.length) return list
  return list.filter((a) =>
    refs.some((q) =>
      [a.id, a.label, a.uid, a.fingerprint].some((x) => {
        const s = String(x ?? "").toLowerCase()
        return s === q || s.startsWith(q)
      }),
    ),
  )
}

function statusFailure(st) {
  if (!st) return "读活动状态失败"
  if (st.loginInvalid) return "会话已失效，请重新登录后重新捕获 Cookie"
  if (st.cooling) return "豆包限流中，稍后再试"
  if (st.unexpected) return `豆包接口异常（${st.code}）`
  return null
}

/**
 * @param {object} opts
 * @param {Array}  opts.accounts   vault accounts (each has .cookie)
 * @param {(a:object)=>Promise<object>} opts.readStatus  campaign read for one account
 * @param {number}  [opts.port]
 * @param {"off"|"probe"|"full"} [opts.taskMode]  default off (never spend quota)
 * @param {boolean} [opts.dryRun]  read only: no switch, no click
 * @param {string|string[]} [opts.only]
 * @param {boolean} [opts.restore] default true
 * @param {number}  [opts.gapMs]   pause between accounts (default 800)
 */
async function runCheckinAll(opts = {}) {
  const {
    accounts = [],
    port = Number(process.env.DOUBAO_CDP_PORT ?? 9333),
    taskMode = TASK_MODES.includes(opts.taskMode) ? opts.taskMode : "off",
    dryRun = false,
    only = null,
    restore = true,
    gapMs = 800,
    readStatus,
    readClient = readClientIdentity,
    switchAccount = switchClientAccount,
    restoreAccount = restoreClientAccount,
    sweep = sweepRewards,
    allowRestart,
    allowLaunch,
  } = opts

  const chosen = selectAccounts(accounts, only)
  const report = {
    at: new Date().toISOString(),
    ok: false,
    dryRun,
    taskMode,
    port,
    accountCount: chosen.length,
    accounts: [],
    totalCredit: 0,
    restored: false,
    notes: [],
    error: null,
  }
  if (typeof readStatus !== "function") {
    report.error = "缺少 readStatus(account)"
    return report
  }
  if (!chosen.length) {
    report.error = "凭证库里没有可处理的账号（先运行 accounts.mjs import / add）"
    return report
  }

  // Read-only pass: show what is waiting on every account. No client needed.
  if (dryRun) {
    for (const a of chosen) {
      const st = await readStatus(a).catch((e) => ({ unexpected: true, code: String(e?.message ?? e) }))
      const bad = statusFailure(st)
      report.accounts.push({
        id: a.id,
        label: a.label,
        uid: a.uid,
        fingerprint: a.fingerprint,
        outcome: bad ? "failed" : "dry-run",
        message: bad ?? "仅读取，未切换客户端、未点击任何奖励",
        totalAmount: Number(st?.totalAmount) || 0,
        checkedIn: Boolean(st?.checkin?.checkedIn),
        claimable: bad ? 0 : claimableCredit(st),
        pending: bad ? [] : claimTargets(st).map((t) => ({ code: t.code, label: t.label, credit: t.credit })),
        todos: bad ? [] : todoTasks(st).map((t) => ({ code: t.code, title: t.title })),
      })
      if (!bad) report.totalCredit += claimableCredit(st)
      if (gapMs) await sleep(gapMs)
    }
    report.ok = report.accounts.some((r) => r.outcome !== "failed")
    report.notes.push("dry-run：只读取状态，未切换本机账号，未领取任何奖励")
    return report
  }

  const identity = await readClient({ port }).catch((e) => ({ ok: false, error: String(e?.message ?? e) }))
  if (!identity.ok) {
    report.error = `豆包客户端不可读，无法切换账号：${identity.error ?? "unknown"}`
    return report
  }
  const snapshot = identity.cookies
  report.notes.push(`开始前客户端账号指纹 ${identity.fingerprint || "未知"}（结束后会恢复）`)

  try {
    for (const a of chosen) {
      const row = {
        id: a.id,
        label: a.label,
        uid: a.uid,
        fingerprint: a.fingerprint,
        switched: false,
        outcome: "failed",
        credit: 0,
        claimed: [],
        clicked: [],
        message: "",
      }
      const before = await readStatus(a).catch((e) => ({ unexpected: true, code: String(e?.message ?? e) }))
      const bad = statusFailure(before)
      if (bad) {
        row.message = bad
        report.accounts.push(row)
        continue
      }
      row.before = {
        totalAmount: Number(before.totalAmount) || 0,
        checkedIn: Boolean(before.checkin?.checkedIn),
        claimable: claimableCredit(before),
      }

      const sw = await switchAccount({ port, cookie: a.cookie }).catch((e) => ({ ok: false, error: String(e?.message ?? e) }))
      if (!sw.ok) {
        row.message = `切换客户端账号失败：${sw.error ?? sw.code ?? "unknown"}（未领取）`
        report.notes.push(`${a.label}：${row.message}`)
        report.accounts.push(row)
        // A switch that could not roll itself back leaves a mixed jar. Stop the
        // batch instead of letting the next account snapshot that bad state;
        // the outer finally restores the original account.
        if (sw.restored === false) {
          report.notes.push("切换回滚失败，已中止批量签到以避免把混合会话当作下一个账号的原状态")
          break
        }
        continue
      }
      row.switched = Boolean(sw.switched)
      if (sw.switched) report.notes.push(`${a.label}：已把本机客户端切换到该账号`)

      const sweepReport = await sweep({
        port,
        taskMode,
        ...(allowRestart === undefined ? {} : { allowRestart }),
        ...(allowLaunch === undefined ? {} : { allowLaunch }),
        readStatus: () => readStatus(a),
        // claimRewards reloads the page itself; re-check the jar after that
        // reload and refuse the click if the client drifted to another account.
        assertAccount: (session) => assertClientAccount(session, a.cookie),
        readTaskStatus: async (code) => {
          const s = await readStatus(a).catch(() => null)
          return (s?.tasks ?? []).find((t) => t.code === code)?.status ?? null
        },
      }).catch((e) => ({ ok: false, credit: 0, claimed: [], clicked: [], notes: [String(e?.message ?? e)] }))

      row.credit = Number(sweepReport.credit) || 0
      row.claimed = sweepReport.claimed ?? []
      row.clicked = sweepReport.clicked ?? []
      row.clientReady = Boolean(sweepReport.clientReady)
      if (row.credit > 0) {
        row.outcome = "claimed"
        row.message = `已领取 ${row.claimed.map((c) => `${c.label} +${c.credit}`).join("、")}（合计 +${row.credit}）`
      } else if (sweepReport.ok) {
        row.outcome = "done"
        row.message = `无待领奖励${row.before.checkedIn ? "（今日已签）" : ""} · ${summarizeSweep(sweepReport)}` +
          ((sweepReport.notes ?? []).length ? `（${sweepReport.notes.join("；")}）` : "")
      } else {
        row.outcome = "failed"
        row.message = `客户端未完成领取：${(sweepReport.notes ?? []).join("；") || sweepReport.error || "未知原因"}`
      }
      report.totalCredit += row.credit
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
  // Every account that failed must be visible in the exit status: a daily job
  // that restores the client but claimed nothing is NOT a success.
  report.ok = !report.error && report.failedCount === 0 && (restore ? report.restored : true)
  return report
}

/**
 * Public entry point: serialise real runs across processes. Dry-run needs no
 * lock (it never touches the client). `lock:false` is for unit tests.
 */
export async function checkinAllAccounts(opts = {}) {
  if (opts.dryRun || opts.lock === false) return runCheckinAll(opts)
  const p = opts.lockPath || lockPathOf()
  if (!acquireLock(p)) {
    return {
      at: new Date().toISOString(),
      ok: false,
      dryRun: false,
      accountCount: (opts.accounts ?? []).length,
      accounts: [],
      totalCredit: 0,
      restored: false,
      notes: [],
      error: "另一个多账号签到正在运行（或 15 分钟内有未清理的锁），本次跳过以免两个进程互相切换客户端账号",
    }
  }
  try {
    return await runCheckinAll(opts)
  } finally {
    releaseLock(p)
  }
}
