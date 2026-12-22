// Append-only run log for EVERY check-in / patrol, so a failed or skipped task
// can be traced afterwards: "what did the plugin actually do on 2026-11-20?"
//
// One JSON object per line (JSONL). Unlike doubao-state.json — which keeps only
// the LATEST sweep summary and overwrites it each run — this file is never
// overwritten: each execution appends. Safe to `tail -f` or grep by account.
//
// Layout: ~/.config/magpie/doubao-run.log (0600), override via
// MAGPIE_DOUBAO_RUNLOG. A single append of a short line is atomic under
// O_APPEND, so the CLI and the host hook can both write without locking.

import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import { homedir } from "node:os"

export function runLogPath() {
  const override = process.env.MAGPIE_DOUBAO_RUNLOG
  if (override) return override
  // When a test (or an operator) redirects the state FILE to a temp dir, keep
  // the run log beside it so hook tests never write fake rows into the real
  // ~/.config/magpie/doubao-run.log. Explicit MAGPIE_DOUBAO_RUNLOG still wins.
  const state = process.env.MAGPIE_DOUBAO_STATE
  if (state) return `${dirname(state)}/doubao-run.log`
  const dir = process.env.XDG_CONFIG_HOME ? `${process.env.XDG_CONFIG_HOME}/magpie` : `${homedir()}/.config/magpie`
  return `${dir}/doubao-run.log`
}

/**
 * Append one run record. Never throws — logging must not break a check-in.
 * @param {object} entry
 */
export function appendRunLog(entry) {
  try {
    const rec = {
      at: new Date().toISOString(),
      source: String(entry?.source ?? "hook"),
      account: String(entry?.account ?? ""),
      accountKey: String(entry?.accountKey ?? ""),
      outcome: String(entry?.outcome ?? ""),
      checkedIn: Boolean(entry?.checkedIn),
      todayCredit: Number(entry?.todayCredit) || 0,
      total: Number(entry?.total) || 0,
      pendingCredit: Number(entry?.pendingCredit) || 0,
      pendingTasks: Array.isArray(entry?.pendingTasks) ? entry.pendingTasks.map(String) : [],
      message: String(entry?.message ?? ""),
    }
    const p = runLogPath()
    mkdirSync(dirname(p), { recursive: true })
    const fd = openSync(p, "a", 0o600)
    try { appendFileSync(fd, `${JSON.stringify(rec)}\n`) } finally { closeSync(fd) }
    return rec
  } catch {
    return null
  }
}

/** Read the last `limit` records, newest first. Bad lines are skipped. */
export function readRunLog(limit = 20) {
  try {
    const raw = readFileSync(runLogPath(), "utf8")
    const out = []
    for (const line of raw.split("\n")) {
      const s = line.trim()
      if (!s) continue
      try { out.push(JSON.parse(s)) } catch { /* skip a torn line */ }
    }
    out.reverse()
    return Number.isFinite(limit) && limit > 0 ? out.slice(0, limit) : out
  } catch {
    return []
  }
}

/**
 * Aggregate run rows into a per-Beijing-day digest — the "按天回馈" view:
 * how many runs, which accounts succeeded/failed/pending, total credited, and
 * which tasks were left undone that day.
 */
export function summarizeByDay(rows) {
  const days = new Map()
  for (const r of rows) {
    // at is UTC; shift +8h to get the Beijing calendar day.
    const d = new Date(r.at || 0)
    if (Number.isNaN(d.getTime())) continue
    const day = new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10)
    let g = days.get(day)
    if (!g) {
      g = { day, runs: 0, accounts: new Set(), done: 0, failed: 0, pending: 0, credit: 0, tasks: new Map() }
      days.set(day, g)
    }
    g.runs++
    if (r.account || r.accountKey) g.accounts.add(r.account || r.accountKey)
    // claimed = 本账号刚领到了已赚的奖励，是成功的一种；早期版本只把 done /
    // success 当成功，于是「自动补领成功」的行在按天汇总里凭空消失，只剩一堆
    // failed，看起来像「每天校验但没补到」（2026-11-21 实测）。
    if (r.outcome === "done" || r.outcome === "success" || r.outcome === "claimed") g.done++
    else if (r.outcome === "failed" || r.outcome === "error") g.failed++
    else if (r.outcome === "pending") g.pending++
    g.credit += Number(r.todayCredit) || 0
    for (const t of (r.pendingTasks || [])) g.tasks.set(t, (g.tasks.get(t) || 0) + 1)
  }
  return [...days.values()]
    .sort((a, b) => b.day.localeCompare(a.day))
    .map((g) => ({
      day: g.day, runs: g.runs, accounts: [...g.accounts],
      done: g.done, failed: g.failed, pending: g.pending, credit: g.credit,
      undoneTasks: [...g.tasks.entries()].map(([task, count]) => ({ task, count })),
    }))
}

/** Render the per-day digest. */
export function formatDaySummary(days) {
  const lines = []
  for (const d of days) {
    lines.push(`【${d.day}】执行 ${d.runs} 次 · 成功 ${d.done} / 失败 ${d.failed} / 待结算 ${d.pending} · 到账 +${d.credit} 点`)
    lines.push(`    账号：${d.accounts.join("、") || "无"}`)
    if (d.undoneTasks.length) {
      lines.push(`    未完成：${d.undoneTasks.map((t) => `${t.task}(${t.count}次)`).join("、")}`)
    }
  }
  return lines.join("\n")
}

const OUTCOME_MARK = {
  done: "✓", success: "✓", ok: "✓",
  // 自动补领成功也是成功：早期缺失此键会渲染成 "• claimed"，在日志里像未知
  // 状态，进一步坐实「校验在跑但没补到」的错觉。
  claimed: "✓",
  failed: "✗", error: "✗",
  ineligible: "⏭", skipped: "⏭", "dry-run": "○", pending: "○",
}

/** Human-readable one-line-per-run rendering for the CLI. */
export function formatRunLine(r) {
  const mark = OUTCOME_MARK[r.outcome] ?? "•"
  const when = String(r.at ?? "").replace("T", " ").slice(0, 19)
  const acct = r.account || r.accountKey || "?"
  const head = `${mark} ${when}  ${acct}  ${r.outcome || "-"}`
  const stats = `今日+${r.todayCredit || 0} · 累计${r.total || 0} · 待领${r.pendingCredit || 0}`
  const sign = r.checkedIn ? "已签" : "未签"
  const todo = (r.pendingTasks || []).length ? ` · 待完成 ${r.pendingTasks.join("、")}` : ""
  const lines = [`${head}  [${r.source}]  ${sign} · ${stats}${todo}`]
  if (r.message) lines.push(`    ${r.message}`)
  return lines.join("\n")
}
