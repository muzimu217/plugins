// Today's earned credit, shared between the CLI (which does the claiming and
// therefore KNOWS the before/after totals) and the plugin's usage/checkin hook
// (which only sees a lifetime total). One file format, one writer, so the
// account panel shows the real "今日 +N 点" instead of a stale 0.
//
// Layout in doubao-state.json accts[accountKey]:
//   creditDay    Beijing day the baseline belongs to
//   creditBase   lifetime total at the START of that day
//   creditTotal  last seen lifetime total
//   dailyCredit  creditTotal - creditBase (display only)
//
// All writes use a 0600 atomic rename; a partial write can never corrupt the
// ledger the host also reads.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { homedir } from "node:os"

function statePath(provider = "doubao") {
  const override = process.env[`MAGPIE_${provider.toUpperCase()}_STATE`]
  if (override) return override
  const dir = process.env.XDG_CONFIG_HOME ? `${process.env.XDG_CONFIG_HOME}/magpie` : `${homedir()}/.config/magpie`
  return `${dir}/${provider}-state.json`
}

export function beijingDay(now = Date.now()) {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10)
}

function readAll(p) {
  try {
    const v = JSON.parse(readFileSync(p, "utf8"))
    if (v && typeof v === "object" && typeof v.accts === "object") return v
  } catch {}
  return { v: 1, accts: {} }
}

/**
 * Seed or update the day's baseline from a lifetime total. If the state was
 * written later in the day (baseline === total), `credit` lets the caller —
 * who actually earned it — backfill the true "today" gain.
 *
 * @param {string} accountKey  host account key, e.g. `uid:<passport uid>`
 * @param {number} total       current lifetime total from the detail API
 * @param {number} [credit]    known credit gained today (from a patrol run)
 * @returns {number} the resulting dailyCredit
 */
export function recordDailyCredit(accountKey, total, credit) {
  if (!accountKey) return 0
  const p = statePath("doubao")
  const st = readAll(p)
  const prev = st.accts[accountKey] ?? {}
  const day = beijingDay()
  const totalNow = Number(total) || 0
  const sameDay = prev.creditDay === day
  const baseline = sameDay && Number.isFinite(prev.creditBase) ? prev.creditBase : totalNow
  const delta = Math.max(0, totalNow - baseline)
  // When the caller has no explicit credit and the lifetime total did not move,
  // KEEP an already-backfilled value. Overwriting it with 0 is what made a
  // patrol that claimed +250 in another process display "今日 +0 点".
  const prior = Number(prev.dailyCredit) || 0
  const gained = Number.isFinite(credit)
    ? Math.max(0, Number(credit))
    : (delta > 0 ? delta : prior)
  st.accts[accountKey] = {
    ...prev,
    creditDay: day,
    creditBase: baseline,
    creditTotal: totalNow,
    dailyCredit: gained,
    seenAt: new Date().toISOString(),
  }
  try {
    mkdirSync(dirname(p), { recursive: true })
    const tmp = `${p}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(st), { mode: 0o600 })
    renameSync(tmp, p)
  } catch {}
  return gained
}

/** Read today's credit without writing (used by the plugin hook). */
export function readDailyCredit(accountKey, total) {
  const p = statePath("doubao")
  const st = readAll(p)
  const prev = st.accts[accountKey] ?? {}
  const day = beijingDay()
  const totalNow = Number(total) || 0
  if (prev.creditDay !== day) return 0
  const baseline = Number.isFinite(prev.creditBase) ? prev.creditBase : totalNow
  return Math.max(0, (Number.isFinite(prev.dailyCredit) ? prev.dailyCredit : 0) || totalNow - baseline)
}
