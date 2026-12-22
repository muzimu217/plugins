// The whole multi-account loop against fakes: no GUI, no network, no quota.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkinAllAccounts, selectAccounts } from "./lib/checkin-all.mjs"

const jar = (tag) => `sessionid=${tag}; sessionid_ss=${tag}; sid_tt=${tag}; uid_tt=${tag}`

function accounts(n = 2) {
  return Array.from({ length: n }, (_, i) => ({
    id: `acct:${String.fromCharCode(97 + i)}`,
    label: `账号${i + 1}`,
    uid: `uid-${i + 1}`,
    fingerprint: `fp-${i + 1}`,
    cookie: jar(`sess-${i + 1}`),
  }))
}

function status({ credit = 200, checkedIn = false } = {}) {
  return {
    auth: true,
    totalAmount: 900,
    checkin: { checkedIn, continuousDays: 3, totalDays: 10, rewardAmount: 200 },
    milestones: credit > 200 ? [{ code: "points_milestone_500", status: 2, reward: 200, title: "累计 500 点", threshold: 500 }] : [],
    tasks: [{ code: "pc_task_use_skill_v2", kind: "chat_activity", status: 1, title: "技能", reward: 100 }],
  }
}

function harness({ accts = accounts(), st, sweepResult } = {}) {
  const calls = { switches: [], sweeps: 0, restores: 0 }
  return {
    calls,
    opts: {
      accounts: accts,
      port: 9,
      gapMs: 0,
      lock: false, // no cross-process lock file in unit tests
      readStatus: async (a) => (typeof st === "function" ? st(a) : (st ?? status())),
      readClient: async () => ({ ok: true, cookies: [{ name: "sessionid", value: "original" }], fingerprint: "client-fp" }),
      switchAccount: async ({ cookie }) => { calls.switches.push(cookie); return { ok: true, switched: true } },
      restoreAccount: async () => { calls.restores++; return { ok: true, restored: true } },
      sweep: async () => {
        calls.sweeps++
        return sweepResult ?? { ok: true, clientReady: true, credit: 200, claimed: [{ label: "每日签到", credit: 200 }], clicked: ["立即签到"], notes: [], tasks: [] }
      },
    },
  }
}

describe("checkinAllAccounts", () => {
  test("selectAccounts filters by id, label, uid and prefix", () => {
    const a = accounts(3)
    expect(selectAccounts(a, "账号2")).toHaveLength(1)
    expect(selectAccounts(a, "uid-3")[0].id).toBe("acct:c")
    expect(selectAccounts(a, ["acct:a", "账号3"])).toHaveLength(2)
    expect(selectAccounts(a, null)).toHaveLength(3)
  })

  test("a dry run reads every account without switching or clicking once", async () => {
    const { opts, calls } = harness()
    const r = await checkinAllAccounts({ ...opts, dryRun: true })
    expect(r.ok).toBe(true)
    expect(r.accounts).toHaveLength(2)
    expect(r.accounts[0].outcome).toBe("dry-run")
    expect(r.accounts[0].pending.map((p) => p.code)).toContain("daily_signin")
    expect(r.accounts[0].todos).toHaveLength(1)
    expect(r.totalCredit).toBe(400)
    expect(calls.switches).toHaveLength(0)
    expect(calls.sweeps).toBe(0)
    expect(calls.restores).toBe(0)
    expect(r.notes.join(" ")).toContain("未切换")
  })

  test("a real run switches for each account, claims, and restores at the end", async () => {
    const { opts, calls } = harness()
    const r = await checkinAllAccounts(opts)
    expect(r.ok).toBe(true)
    expect(r.restored).toBe(true)
    expect(calls.switches).toHaveLength(2)
    expect(calls.sweeps).toBe(2)
    expect(calls.restores).toBe(1)
    expect(r.totalCredit).toBe(400)
    expect(r.accounts.every((x) => x.outcome === "claimed")).toBe(true)
    expect(r.accounts[0].switched).toBe(true)
  })

  test("the original account is restored even when a sweep throws", async () => {
    const { opts, calls } = harness()
    let i = 0
    const r = await checkinAllAccounts({
      ...opts,
      sweep: async () => {
        i++
        if (i === 2) throw new Error("client vanished")
        return { ok: true, credit: 200, claimed: [{ label: "每日签到", credit: 200 }], clicked: [], notes: [] }
      },
    })
    expect(calls.restores).toBe(1)
    expect(r.restored).toBe(true)
    expect(r.accounts[1].outcome).toBe("failed")
  })

  test("a failed switch never leads to a click for that account", async () => {
    const { opts, calls } = harness()
    const r = await checkinAllAccounts({
      ...opts,
      switchAccount: async () => ({ ok: false, code: "switch-verify-failed", error: "回滚了" }),
    })
    expect(r.accounts.every((x) => x.outcome === "failed")).toBe(true)
    expect(calls.sweeps).toBe(0)
    expect(r.accounts[0].message).toContain("切换客户端账号失败")
  })

  test("an unrolled-back switch stops the batch instead of snapshotting a mixed jar", async () => {
    const { opts, calls } = harness()
    const r = await checkinAllAccounts({
      ...opts,
      switchAccount: async () => ({ ok: false, restored: false, error: "回滚失败" }),
    })
    expect(r.accounts).toHaveLength(1)
    expect(calls.sweeps).toBe(0)
    expect(r.notes.join(" ")).toContain("中止批量签到")
  })

  test("an unreadable client aborts the whole run instead of clicking blind", async () => {
    const { opts, calls } = harness()
    const r = await checkinAllAccounts({ ...opts, readClient: async () => ({ ok: false, error: "端口不可达" }) })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("端口不可达")
    expect(calls.switches).toHaveLength(0)
    expect(calls.sweeps).toBe(0)
  })

  test("an empty vault and a missing reader are explicit errors", async () => {
    expect((await checkinAllAccounts({ ...harness().opts, accounts: [] })).error).toContain("凭证库")
    expect((await checkinAllAccounts({ accounts: accounts(1), lock: false })).error).toContain("readStatus")
  })

  test("--only limits the run to one account", async () => {
    const { opts, calls } = harness()
    const r = await checkinAllAccounts({ ...opts, only: "账号2" })
    expect(r.accounts).toHaveLength(1)
    expect(calls.switches).toHaveLength(1)
  })

  test("an account whose session died is reported, not switched", async () => {
    const { opts, calls } = harness({
      st: (a) => a.id === "acct:a" ? { loginInvalid: true, checkin: null, totalAmount: 0 } : status(),
    })
    const r = await checkinAllAccounts(opts)
    expect(r.accounts[0].outcome).toBe("failed")
    expect(r.accounts[0].message).toContain("会话已失效")
    expect(calls.switches).toHaveLength(1)
  })

  test("restore:false keeps the client on the last account and says so", async () => {
    const { opts, calls } = harness()
    const r = await checkinAllAccounts({ ...opts, restore: false })
    expect(calls.restores).toBe(0)
    expect(r.restored).toBe(false)
    expect(r.ok).toBe(true)
    expect(r.notes.join(" ")).toContain("停留在最后一个账号")
  })

  test("a real run passes a per-click account guard down to the sweep", async () => {
    const { opts } = harness()
    let seen
    await checkinAllAccounts({
      ...opts,
      sweep: async (o) => {
        seen = o
        return { ok: true, credit: 0, claimed: [], clicked: [], notes: [] }
      },
    })
    expect(typeof seen.assertAccount).toBe("function")
  })

  test("a refused account guard is a failure, never 'nothing left to claim'", async () => {
    const { opts } = harness()
    const r = await checkinAllAccounts({
      ...opts,
      sweep: async () => ({
        ok: false,
        error: "account-guard",
        credit: 0,
        claimed: [],
        clicked: [],
        notes: ["已拒绝领取：领取前账号指纹校验失败，已拒绝点击（避免把奖励领到另一个账号）"],
      }),
    })
    expect(r.accounts[0].outcome).toBe("failed")
    expect(r.accounts[0].message).toContain("拒绝")
    expect(r.failedCount).toBeGreaterThan(0)
    expect(r.ok).toBe(false)
  })

  test("all accounts failing is never reported as a successful run", async () => {
    const { opts } = harness()
    const r = await checkinAllAccounts({
      ...opts,
      switchAccount: async () => ({ ok: false, error: "切换失败" }),
    })
    expect(r.restored).toBe(true)
    expect(r.failedCount).toBe(2)
    expect(r.ok).toBe(false)
  })

  test("a concurrent real run is refused, and a stale lock is reclaimed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doubao-lock-"))
    const lockPath = join(dir, "checkin.lock")
    try {
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { mode: 0o600 })
      const { opts } = harness()
      const busy = await checkinAllAccounts({ ...opts, lock: true, lockPath })
      expect(busy.ok).toBe(false)
      expect(busy.error).toContain("另一个多账号签到")

      writeFileSync(lockPath, JSON.stringify({ pid: 99999999, at: new Date(Date.now() - 20 * 60_000).toISOString() }))
      const ok = await checkinAllAccounts({ ...opts, lock: true, lockPath })
      expect(ok.ok).toBe(true)
      expect(existsSync(lockPath)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a failed restore makes the whole report not ok", async () => {
    const { opts } = harness()
    const r = await checkinAllAccounts({ ...opts, restoreAccount: async () => ({ ok: false, error: "指纹不一致" }) })
    expect(r.ok).toBe(false)
    expect(r.notes.join(" ")).toContain("恢复原账号失败")
  })
})
