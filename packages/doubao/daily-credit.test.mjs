// Unit tests for the shared "today's credit" ledger. Uses a temp state file.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { recordDailyCredit, readDailyCredit, beijingDay } from "./lib/daily-credit.mjs"

let dir
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "doubao-credit-")) })
afterAll(() => { rmSync(dir, { recursive: true, force: true }); delete process.env.MAGPIE_DOUBAO_STATE })
beforeEach(() => {
  process.env.MAGPIE_DOUBAO_STATE = join(dir, `${Math.random().toString(36).slice(2)}.json`)
})

describe("daily credit ledger", () => {
  it("seeds the day baseline and reports zero on the first read", () => {
    const g = recordDailyCredit("uid:1", 6400)
    expect(g).toBe(0)
    expect(readDailyCredit("uid:1", 6400)).toBe(0)
  })

  it("reports the lifetime delta for later reads the same day", () => {
    recordDailyCredit("uid:1", 6400)
    expect(readDailyCredit("uid:1", 6450)).toBe(50)
  })

  it("backfills the real gain from a patrol that claimed in another process", () => {
    // The panel had already seeded the baseline at the post-claim total.
    recordDailyCredit("uid:2", 3000)
    // The patrol knows +250 was actually gained today and writes it back.
    const g = recordDailyCredit("uid:2", 3000, 250)
    expect(g).toBe(250)
    // A later panel read with no explicit credit must NOT wipe the backfill.
    expect(recordDailyCredit("uid:2", 3000)).toBe(250)
    expect(readDailyCredit("uid:2", 3000)).toBe(250)
  })

  it("keeps accounts isolated and beijingDay is stable", () => {
    recordDailyCredit("uid:a", 1000, 100)
    recordDailyCredit("uid:b", 500, 25)
    expect(readDailyCredit("uid:a", 1000)).toBe(100)
    expect(readDailyCredit("uid:b", 500)).toBe(25)
    expect(beijingDay()).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})
