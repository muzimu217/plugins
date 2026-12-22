// Append-only run log: every check-in/patrol leaves a trace line.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { appendFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

let dir
const ORIGINAL = process.env.MAGPIE_DOUBAO_RUNLOG

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "doubao-runlog-"))
  process.env.MAGPIE_DOUBAO_RUNLOG = join(dir, "run.log")
})
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.MAGPIE_DOUBAO_RUNLOG
  else process.env.MAGPIE_DOUBAO_RUNLOG = ORIGINAL
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
})

const { appendRunLog, readRunLog, formatRunLine, summarizeByDay, formatDaySummary } = await import("./lib/run-log.mjs")

describe("appendRunLog", () => {
  test("appends a complete record, including skipped task detail", () => {
    const rec = appendRunLog({
      source: "hook", account: "用户720321", accountKey: "uid:769",
      outcome: "done", checkedIn: true, todayCredit: 200, total: 6900,
      pendingCredit: 0, pendingTasks: ["每日完成一项工作任务"], message: "今天已签到",
    })
    expect(rec.account).toBe("用户720321")
    expect(rec.pendingTasks).toEqual(["每日完成一项工作任务"])
    expect(rec.at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    const rows = readRunLog()
    expect(rows).toHaveLength(1)
    expect(rows[0].todayCredit).toBe(200)
    expect(rows[0].checkedIn).toBe(true)
  })

  test("keeps a history — lines are appended, never overwritten", () => {
    appendRunLog({ source: "hook", account: "A", outcome: "done" })
    appendRunLog({ source: "hook", account: "B", outcome: "failed" })
    appendRunLog({ source: "tasks-daily", account: "A", outcome: "done" })
    const rows = readRunLog()
    expect(rows).toHaveLength(3)
    // newest first
    expect(rows[0].source).toBe("tasks-daily")
    expect(rows[1].account).toBe("B")
    expect(rows[2].account).toBe("A")
  })

  test("limit caps how many are returned", () => {
    for (let i = 0; i < 5; i++) appendRunLog({ account: `acct${i}` })
    expect(readRunLog(2)).toHaveLength(2)
    expect(readRunLog(2)[0].account).toBe("acct4")
  })

  test("skips a torn line instead of throwing", () => {
    appendRunLog({ account: "A" })
    const p = process.env.MAGPIE_DOUBAO_RUNLOG
    appendFileSync(p, "{broken json\n")
    appendRunLog({ account: "B" })
    const rows = readRunLog()
    expect(rows).toHaveLength(2)
    expect(rows[0].account).toBe("B")
  })

  test("never throws when the log path is unwritable", () => {
    process.env.MAGPIE_DOUBAO_RUNLOG = "/dev/null/impossible/path/run.log"
    expect(() => appendRunLog({ account: "A" })).not.toThrow()
    expect(appendRunLog({ account: "A" })).toBeNull()
  })

  test("file is created (empty read is safe before first write)", () => {
    expect(readRunLog()).toEqual([])
  })
})

describe("formatRunLine", () => {
  test("renders a check-in with its skipped task", () => {
    const line = formatRunLine({
      at: "2026-11-20T12:37:17.226Z", source: "hook", account: "用户720321",
      outcome: "done", checkedIn: true, todayCredit: 200, total: 6900,
      pendingCredit: 0, pendingTasks: ["每日完成一项工作任务"], message: "今天已签到",
    })
    expect(line).toContain("✓")
    expect(line).toContain("用户720321")
    expect(line).toContain("今日+200")
    expect(line).toContain("待完成 每日完成一项工作任务")
    expect(line).toContain("今天已签到")
  })

  test("renders a failure with the right mark", () => {
    const line = formatRunLine({ at: "2026-11-20T01:02:03.000Z", source: "hook", account: "B", outcome: "failed", message: "会话失效" })
    expect(line).toContain("✗")
    expect(line).toContain("未签")
  })
})

describe("summarizeByDay — 按天回馈", () => {
  test("groups by Beijing day, counts outcomes/credit/undone tasks", () => {
    const days = summarizeByDay([
      { at: "2026-11-19T16:30:00.000Z", account: "A", outcome: "done", todayCredit: 200, pendingTasks: ["每日工作任务"] }, // 11-20 00:30 BJT
      { at: "2026-11-19T18:00:00.000Z", account: "B", outcome: "failed", todayCredit: 0, pendingTasks: ["每日工作任务"] }, // 11-20 02:00 BJT
      { at: "2026-11-20T16:10:00.000Z", account: "A", outcome: "pending", todayCredit: 50, pendingTasks: [] },           // 11-21 00:10 BJT
    ])
    expect(days).toHaveLength(2)
    expect(days[0].day).toBe("2026-11-21")
    expect(days[1].day).toBe("2026-11-20")
    expect(days[1].runs).toBe(2)
    expect(days[1].done).toBe(1)
    expect(days[1].failed).toBe(1)
    expect(days[1].credit).toBe(200)
    expect(days[1].undoneTasks[0]).toEqual({ task: "每日工作任务", count: 2 })
    expect(days[1].accounts).toContain("A")
    expect(days[1].accounts).toContain("B")
  })

  test("counts a successful auto-claim (claimed) as a success, not an invisible row", () => {
    // 2026-11-21: two accounts were actually backfilled (+200, +700) but the
    // day digest showed "成功 1 / 失败 77 · 到账 +700" because claimed rows
    // matched none of the success buckets. Lock the counting rule down.
    const days = summarizeByDay([
      { at: "2026-11-21T02:53:00.000Z", account: "木长沙", outcome: "claimed", todayCredit: 700, pendingTasks: ["每日完成一项工作任务"] }, // 10:53 BJT
      { at: "2026-11-21T03:19:00.000Z", account: "用户720321", outcome: "claimed", todayCredit: 200, pendingTasks: ["每日完成一项工作任务"] }, // 11:19 BJT
      { at: "2026-11-21T03:19:30.000Z", account: "木长沙", outcome: "done", todayCredit: 700, pendingTasks: [] },
      { at: "2026-11-21T02:48:00.000Z", account: "用户720321", outcome: "failed", todayCredit: 0, pendingTasks: [] },
    ])
    expect(days).toHaveLength(1)
    expect(days[0].day).toBe("2026-11-21")
    expect(days[0].done).toBe(3) // two claimed + one done — the real backfills
    expect(days[0].failed).toBe(1)
    expect(days[0].credit).toBe(1600) // 700 + 200 + 700, none silently dropped
  })

  test("format renders a readable digest", () => {
    const s = formatDaySummary(summarizeByDay([
      { at: "2026-11-20T05:00:00.000Z", account: "用户720321", outcome: "done", todayCredit: 200, pendingTasks: ["每日工作任务"] },
    ]))
    expect(s).toContain("2026-11-20")
    expect(s).toContain("成功 1")
    expect(s).toContain("到账 +200")
    expect(s).toContain("未完成")
  })
})
