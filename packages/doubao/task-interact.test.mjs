// Run against a dead CDP port so reattachActivePage never touches the real
// client — pure unit coverage of the orchestration logic with a fake session.
process.env.DOUBAO_CDP_PORT = "9"
const { openInteractiveTask, completeWorkFieldSelection, completeGenerateTask,
  claimRewardPolling, claimPendingRewards, claimAllPending,
  DEFAULT_PROMPTS, COMPLETABLE_TASKS } = await import("./lib/task-interact.mjs")
import { describe, it, expect } from "bun:test"

// A fake CDP session whose evaluate returns canned page-side results keyed by
// the helper function name. No real browser, no real network.
//
// `claimPlan` models the server's settle delay: an entry of "reject" means the
// click lands but the server answers 暂不符合领取条件 (button stays 领奖励);
// "accept" means the click sticks (button flips to 已领取).
function makeSession(opts = {}) {
  const { present = true, goOk = true, pickerOpens = true, pickOk = true,
    fieldPanelOk = true, confirmOk = true, claimOk = true, templateOk = true,
    pointsSeq = ["1800", "1900"], claimPlan = ["accept"],
    claimableCards = [{ code: "pc_task_generate_excel_v2", label: "领奖励" }] } = opts
  let ptsCall = 0
  let claimClicks = 0
  const labelAfterClaims = () => {
    if (claimClicks === 0) return "领奖励"
    const last = claimPlan[Math.min(claimClicks - 1, claimPlan.length - 1)]
    return last === "accept" ? "已领取" : "领奖励"
  }
  const ev = async (fn) => {
    switch (fn.name) {
      case "cardPresent": return present
      case "clickTaskGo": return goOk ? { ok: true, label: "去完成" } : { ok: false, reason: "no-button" }
      case "pickerState": return pickerOpens ? { open: true, sample: ["论文文献整理成研究表格", "分门别类整理复杂客户资料"] } : { open: false }
      case "clickOption": return pickOk ? { ok: true, label: "论文文献整理成研究表格" } : { ok: false, reason: "not-found" }
      case "selectWorkFieldPanel": return fieldPanelOk ? { ok: true, checked: true, label: "办公" } : { ok: false, reason: "no-panel" }
      case "confirmDialog": return confirmOk ? { ok: true } : { ok: false, reason: "no-confirm" }
      case "clickTemplateOption": return templateOk ? { ok: true, label: "按评审要求整理论文格式" } : { ok: false, reason: "no-template" }
      case "claimCard": {
        if (!claimOk) return { ok: false, reason: "not-claimable" }
        claimClicks++
        return { ok: true, label: "领奖励" }
      }
      case "cardButton": return labelAfterClaims()
      case "listClaimableCards": return claimableCards
      case "readPoints": return pointsSeq[Math.min(ptsCall++, pointsSeq.length - 1)]
      default: return { ok: false }
    }
  }
  return { evaluate: ev, send: async () => ({}), navigate: async () => ({}), close: async () => {} }
}

const run = (session, opts = {}) => openInteractiveTask({ code: "pc_task_generate_excel_v2", session, timeoutMs: 1500, ...opts })

describe("openInteractiveTask", () => {
  it("opens 去完成 (.click) and picks the first option", async () => {
    const r = await run(makeSession())
    expect(r.opened).toBe(true)
    expect(r.picked).toBe("论文文献整理成研究表格")
    expect(r.steps.join(" ")).toContain("clicked 去完成 (.click)")
    expect(r.steps.join(" ")).toContain("picked option")
  })

  it("opens 去完成 but reports no picker when none appears", async () => {
    const r = await run(makeSession({ pickerOpens: false }))
    expect(r.opened).toBe(true)
    expect(r.picked).toBeUndefined()
  })

  it("fails when the task card is not rendered", async () => {
    const r = await run(makeSession({ present: false }))
    expect(r.opened).toBe(false)
    expect(r.error).toContain("task card not rendered")
  })

  it("fails when 去完成 is not clickable", async () => {
    const r = await run(makeSession({ goOk: false }))
    expect(r.error).toContain("去完成 not clickable")
  })
})

describe("completeWorkFieldSelection", () => {
  it("checks a field, confirms, claims — points go up", async () => {
    const session = makeSession({ pointsSeq: ["1800", "1900"] })
    const r = await completeWorkFieldSelection({ session })
    expect(r.opened).toBe(true)
    expect(r.checked).toBe("办公")
    expect(r.confirmed).toBe(true)
    expect(r.claimed).toBe("领奖励")
    expect(r.pointsBefore).toBe("1800")
    expect(r.pointsAfter).toBe("1900")
    expect(r.error).toBeNull()
    expect(r.steps.join(" ")).toContain("clicked 确定")
    expect(r.steps.join(" ")).toContain("claimed: 领奖励")
  }, 15000)

  it("errors when the work-field panel does not open", async () => {
    const r = await completeWorkFieldSelection({ session: makeSession({ fieldPanelOk: false }) })
    expect(r.confirmed).toBe(false)
    expect(r.error).toContain("no work-field panel")
  })

  it("errors when there is no 确定 button", async () => {
    const r = await completeWorkFieldSelection({ session: makeSession({ confirmOk: false }) })
    expect(r.confirmed).toBe(false)
    expect(r.error).toContain("no 确定 button")
  })

  it("reports a skipped claim when the card is not claimable yet", async () => {
    const r = await completeWorkFieldSelection({ session: makeSession({ claimOk: false }) })
    expect(r.confirmed).toBe(true)
    expect(r.claimed).toBeNull()
    expect(r.steps.join(" ")).toContain("claim skipped")
  }, 15000)
})

describe("completeGenerateTask", () => {
  const sendOk = async () => ({ ok: true, value: "按评审要求整理论文格式…" })

  it("去完成 -> template -> send in main chat -> claim", async () => {
    const r = await completeGenerateTask({ code: "pc_task_generate_document_v2", session: makeSession(), port: 9, send: sendOk })
    expect(r.opened).toBe(true)
    expect(r.picked).toBe("按评审要求整理论文格式")
    expect(r.sent).toBe(true)
    expect(r.claimed).toBe("领奖励")
    expect(r.error).toBeNull()
    expect(r.steps.join(" ")).toContain("sent in main chat")
    expect(r.steps.join(" ")).toContain("claimed (领奖励 → 已领取)")
  }, 25000)

  it("falls back to typing a default prompt when the task opens no template dialog", async () => {
    let gotPrompt = null
    const send = async (_port, text) => { gotPrompt = text; return { ok: true, value: String(text).slice(0, 18), typed: true, cleared: true } }
    const r = await completeGenerateTask({
      code: "pc_task_complete_work_task_daily", session: makeSession({ templateOk: false }),
      port: 9, send, claimAttempts: 2, claimGapMs: 10, claimSettleMs: 10,
    })
    expect(r.picked).toBeNull()
    expect(r.sent).toBe(true)
    expect(gotPrompt).toContain("工作小结")
    expect(r.steps.join(" ")).toContain("no template dialog")
    expect(r.steps.join(" ")).toContain("typed prompt")
  }, 25000)

  it("errors when sending in the main chat fails", async () => {
    const r = await completeGenerateTask({ code: "pc_task_generate_ppt_v2", session: makeSession(), port: 9, send: async () => ({ ok: false, reason: "no-main-chat-target" }) })
    expect(r.sent).toBe(false)
    expect(r.error).toContain("send failed")
  })

  it("reports a rejected claim honestly when the card keeps 领奖励", async () => {
    const r = await completeGenerateTask({
      code: "pc_task_generate_ppt_v2", session: makeSession({ claimPlan: ["reject", "reject"] }),
      port: 9, send: sendOk, claimAttempts: 2, claimGapMs: 10, claimSettleMs: 10,
    })
    expect(r.sent).toBe(true)
    expect(r.claimed).toBeNull()
    expect(r.steps.join(" ")).toContain("server did not accept yet")
  }, 25000)

  it("polls until the server accepts the claim", async () => {
    const r = await completeGenerateTask({
      code: "pc_task_generate_excel_v2", session: makeSession({ claimPlan: ["reject", "accept"] }),
      port: 9, send: sendOk, claimAttempts: 4, claimGapMs: 10, claimSettleMs: 10,
    })
    expect(r.claimed).toBe("领奖励")
    expect(r.steps.join(" ")).toContain("claimed (领奖励 → 已领取)")
  }, 25000)
})

describe("claimRewardPolling", () => {
  it("returns immediately when the card is already claimed", async () => {
    const s = makeSession()
    // Simulate an already-claimed card: claim button gone, label not a claim label.
    const r = await claimRewardPolling({
      code: "pc_task_generate_excel_v2",
      session: { ...s, evaluate: async (fn) => fn.name === "claimCard" ? { ok: false, reason: "not-claimable" } : fn.name === "cardButton" ? "已领取" : {} },
      attempts: 3, gapMs: 5, settleMs: 5,
    })
    expect(r.claimed).toBeNull()
    expect(r.attempts).toBe(1)
  })

  it("keeps polling while the server answers 暂不符合领取条件, then wins", async () => {
    const r = await claimRewardPolling({
      code: "x", session: makeSession({ claimPlan: ["reject", "reject", "accept"] }), attempts: 5, gapMs: 5, settleMs: 5,
    })
    expect(r.claimed).toBe("领奖励")
    expect(r.attempts).toBe(3)
  })

  it("gives up after the configured attempts without pretending success", async () => {
    const r = await claimRewardPolling({
      code: "x", session: makeSession({ claimPlan: ["reject"] }), attempts: 2, gapMs: 5, settleMs: 5,
    })
    expect(r.claimed).toBeNull()
    expect(r.attempts).toBe(2)
    expect(r.steps.length).toBe(2)
  })
})

describe("claimPendingRewards", () => {
  it("claims every claimable card discovered on the page", async () => {
    const session = makeSession({
      claimableCards: [
        { code: "pc_task_generate_excel_v2", label: "领奖励" },
        { code: "pc_task_generate_ppt_v2", label: "领奖励" },
      ],
    })
    const r = await claimPendingRewards({ session, attempts: 2, gapMs: 5, settleMs: 5 })
    expect(r.found.length).toBe(2)
    expect(r.claimed.sort()).toEqual(["pc_task_generate_excel_v2", "pc_task_generate_ppt_v2"])
  })

  it("copes with an empty page (nothing to claim)", async () => {
    const r = await claimPendingRewards({ session: makeSession({ claimableCards: [] }), gapMs: 5, settleMs: 5 })
    expect(r.found).toEqual([])
    expect(r.claimed).toEqual([])
  })
})

describe("claimAllPending", () => {
  it("reports cdp-not-reachable instead of throwing", async () => {
    const r = await claimAllPending({ port: 9 })
    expect(r.error).toBe("cdp-not-reachable")
    expect(r.clientFound).toBe(false)
  })
})

describe("metadata", () => {
  it("exposes a benign default prompt per task kind", () => {
    expect(DEFAULT_PROMPTS.pc_task_generate_excel_v2).toContain("客户信息表")
    expect(DEFAULT_PROMPTS.select_work_fields).toBeNull()
  })
  it("marks all six interactive tasks as completable", () => {
    expect(COMPLETABLE_TASKS.has("select_work_fields")).toBe(true)
    expect(COMPLETABLE_TASKS.has("pc_task_generate_ppt_v2")).toBe(true)
    expect(COMPLETABLE_TASKS.has("pc_task_generate_document_v2")).toBe(true)
    expect(COMPLETABLE_TASKS.size).toBe(6)
  })
})
