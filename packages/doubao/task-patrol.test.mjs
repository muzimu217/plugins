// Unit tests for the daily patrol: dynamic task discovery + per-account drive
// with client switch/restore. All I/O injected — no GUI, no quota, no claims.
import { describe, it, expect } from "bun:test"
import { planPatrol, runTaskPatrolAccounts } from "./lib/task-patrol.mjs"

const task = (code, status, type = "chat_activity", extra = {}) => ({
  code, status, type, kind: "chat_activity", title: code, reward: 100, ...extra,
})

describe("planPatrol — dynamic discovery", () => {
  it("routes status=1 tasks by type and excludes team/signin/done", () => {
    const campaign = {
      totalAmount: 6400,
      tasks: [
        task("c2b_guide", 0, "", { kind: "c2b_guide", title: "拉上团队一起用：解锁 7 天团队版试用" }),
        task("daily_signin", 1, "", { kind: "daily_signin", title: "每日签到" }),
        task("select_work_fields", 1, "select_work_fields", { title: "选择工作领域" }),
        task("pc_task_generate_document_v2", 1, "GenWord", { title: "整理文档" }),
        task("pc_task_complete_work_task_daily", 1, "WorkTaskMode", { title: "每日工作任务" }),
        task("pc_task_generate_ppt_v2", 2, "GenPPT", { title: "生成 PPT" }),
        task("pc_task_generate_excel_v2", 3, "GenExcel", { title: "生成表格" }),
      ],
    }
    const p = planPatrol(campaign)
    expect(p.points).toBe(6400)
    expect(p.todo.map((t) => t.code)).toEqual([
      "select_work_fields", "pc_task_generate_document_v2", "pc_task_complete_work_task_daily",
    ])
    expect(p.todo.find((t) => t.code === "select_work_fields").route).toBe("fields")
    expect(p.todo.find((t) => t.code === "pc_task_generate_document_v2").route).toBe("generate")
    expect(p.claimable.map((t) => t.code)).toEqual(["pc_task_generate_ppt_v2"])
    expect(p.skipped.map((t) => t.code)).toContain("c2b_guide")
    expect(p.skipped[0].reason).toContain("团队")
  })

  it("picks up a brand-new task type that has never been seen before", () => {
    const campaign = { totalAmount: 100, tasks: [task("pc_task_brand_new_2026", 1, "SomeNewType", { title: "全新任务" })] }
    const p = planPatrol(campaign)
    expect(p.todo).toHaveLength(1)
    expect(p.todo[0].code).toBe("pc_task_brand_new_2026")
    expect(p.todo[0].route).toBe("generate")
    expect(p.skipped).toHaveLength(0)
  })

  it("skips unknown non-pc tasks and team-trial by title even if code changes", () => {
    const campaign = { totalAmount: 0, tasks: [
      { code: "mystery_task", status: 1, type: "Unknown", kind: "other", title: "神秘任务" },
      { code: "some_new_team_thing", status: 1, type: "chat_activity", kind: "chat_activity", title: "邀好友解锁团队试用" },
    ] }
    const p = planPatrol(campaign)
    expect(p.todo).toHaveLength(0)
    expect(p.skipped).toHaveLength(2)
  })

  it("ignores status 0 (not open) without trying it", () => {
    const p = planPatrol({ tasks: [task("pc_task_generate_ppt_v2", 0, "GenPPT")] })
    expect(p.todo).toHaveLength(0)
    expect(p.claimable).toHaveLength(0)
    expect(p.skipped).toHaveLength(0)
  })
})

// --- Fake per-account I/O -------------------------------------------------
function makeDeps(overrides = {}) {
  const accounts = overrides.accounts ?? [
    { id: "a1", label: "A", cookie: "sid=aaa", fingerprint: "aaaaaaaa", uid: "1" },
    { id: "b1", label: "B", cookie: "sid=bbb", fingerprint: "bbbbbbbb", uid: "2" },
  ]
  const states = overrides.states ?? {
    a1: { totalAmount: 6400, tasks: [task("pc_task_complete_work_task_daily", 1, "WorkTaskMode")] },
    b1: { totalAmount: 2750, tasks: [
      task("daily_signin", 1, "", { kind: "daily_signin" }),
      task("pc_task_generate_excel_v2", 2, "GenExcel"),
    ] },
  }
  const calls = { switched: [], restored: 0, driven: [], claimed: 0 }
  const deps = {
    accounts, lock: false, gapMs: 0,
    readStatus: async (a) => states[a.id],
    switchAccount: async (o) => { calls.switched.push(o.cookie); return { ok: true, switched: true } },
    restoreAccount: async () => { calls.restored++; return { ok: true } },
    readClient: async () => ({ ok: true, fingerprint: "aaaaaaaa", cookies: [{ name: "sessionid", value: "orig" }] }),
    driveTasks: async (o) => { calls.driven.push(o); return { results: (o.codes || []).map((code) => ({ code, sent: true, claimed: null })) } },
    claimAll: async () => { calls.claimed++; return { claimed: ["pc_task_generate_excel_v2"] } },
    ...overrides,
  }
  return { deps, calls }
}

describe("runTaskPatrolAccounts — multi-account orchestration", () => {
  it("dry-run reads both accounts without switching or spending", async () => {
    const { deps, calls } = makeDeps({ dryRun: true })
    const r = await runTaskPatrolAccounts(deps)
    expect(r.ok).toBe(true)
    expect(r.accounts).toHaveLength(2)
    expect(calls.switched).toHaveLength(0)
    expect(calls.driven).toHaveLength(0)
    expect(calls.claimed).toBe(0)
    expect(r.accounts[0].todo[0].code).toBe("pc_task_complete_work_task_daily")
  }, 10000)

  it("real run drives each account's doable tasks, claims, and restores once", async () => {
    const { deps, calls } = makeDeps()
    const r = await runTaskPatrolAccounts(deps)
    expect(r.ok).toBe(true)
    expect(calls.switched).toEqual(["sid=aaa", "sid=bbb"])
    expect(calls.driven).toHaveLength(1) // only A has a todo; B's signin is excluded and its excel is status 2
    expect(calls.driven[0].cookie).toBe("sid=aaa")
    expect(calls.driven[0].codes).toEqual(["pc_task_complete_work_task_daily"])
    expect(calls.claimed).toBe(2)
    expect(calls.restored).toBe(1)
    expect(r.restored).toBe(true)
  }, 10000)

  it("skips an account with nothing to do (no switch for it)", async () => {
    const { deps, calls } = makeDeps({
      states: {
        a1: { totalAmount: 100, tasks: [] },
        b1: { totalAmount: 2750, tasks: [task("pc_task_generate_excel_v2", 2, "GenExcel")] },
      },
    })
    const r = await runTaskPatrolAccounts(deps)
    expect(r.accounts[0].outcome).toBe("done")
    expect(r.accounts[0].message).toContain("无待办")
    expect(calls.switched).toEqual(["sid=bbb"]) // only B got switched
    expect(calls.restored).toBe(1)
  }, 10000)

  it("restores even when one account's drive fails, and reports it", async () => {
    const { deps, calls } = makeDeps({
      driveTasks: async () => { throw new Error("client exploded") },
    })
    const r = await runTaskPatrolAccounts(deps)
    expect(calls.restored).toBe(1)
    expect(r.restored).toBe(true)
    expect(r.accounts.some((a) => (a.error || "").includes("client exploded"))).toBe(true)
  }, 10000)

  it("never reports a false green done: a click with no server credit is pending", async () => {
    // The page click says "claimed", but the server total does NOT move and the
    // daily sign-in is still unchecked. Must be `pending`, not `done`.
    const before = {
      totalAmount: 3000, checkin: { checkedIn: false, rewardAmount: 200 },
      tasks: [task("daily_signin", 1, "", { kind: "daily_signin" })],
    }
    const { deps } = makeDeps({
      accounts: [{ id: "b1", label: "B", cookie: "sid=bbb", fingerprint: "bbbbbbbb", uid: "2" }],
      states: { b1: before },
      claimAll: async () => ({ claimed: ["立即签到"] }),
    })
    const r = await runTaskPatrolAccounts(deps)
    const row = r.accounts[0]
    expect(row.outcome).toBe("pending")
    expect(row.checkedIn).toBe(false)
    expect(row.message).toContain("尚未结算")
  }, 10000)

  it("records the server's real checkin state after a successful run", async () => {
    let n = 0
    const { deps } = makeDeps({
      accounts: [{ id: "a1", label: "A", cookie: "sid=aaa", fingerprint: "aaaaaaaa", uid: "1" }],
      states: { a1: { totalAmount: 6900, checkin: { checkedIn: true, rewardAmount: 200 }, tasks: [] } },
      readStatus: async () => ({ totalAmount: 6950, checkin: { checkedIn: true, rewardAmount: 200 }, tasks: [] }),
    })
    const r = await runTaskPatrolAccounts(deps)
    expect(r.accounts[0].checkedIn).toBe(true)
  }, 10000)
})
