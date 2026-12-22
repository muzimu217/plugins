// The official packages/doubao-work marks a model list it could not read from
// Doubao's live menu with Symbol.for("magpie.fellBack"), so magpie keeps the
// account's previous list. Our plugin used to return the static table as if it
// were authoritative, silently overwriting saved model choices whenever the
// desktop client was closed. These tests pin the pure decision.
import { describe, expect, test } from "bun:test"
import { _internal } from "./index.mjs"

const { fellBackModels, modelsForMenu } = _internal
const FELL_BACK = Symbol.for("magpie.fellBack")
const LIVE = { "doubao-auto": { id: "doubao-auto", name: "自动" } }

describe("modelsForMenu", () => {
  test("a list read from the client is returned as-is", () => {
    const r = modelsForMenu({ models: LIVE, source: "client" })
    expect(r).toBe(LIVE)
    expect(r[FELL_BACK]).toBeUndefined()
  })

  test("a fresh cache is returned as-is", () => {
    const r = modelsForMenu({ models: LIVE, source: "cache" })
    expect(r).toBe(LIVE)
    expect(r[FELL_BACK]).toBeUndefined()
  })

  test("a stale cache is marked fellBack, not thrown away", () => {
    const r = modelsForMenu({ models: LIVE, source: "cache-stale" })
    expect(r["doubao-auto"].name).toBe("自动")
    expect(r[FELL_BACK]).toBe(true)
  })

  test("the static fallback is marked fellBack", () => {
    const r = modelsForMenu({ models: LIVE, source: "fallback" })
    expect(r[FELL_BACK]).toBe(true)
  })

  test("a missing menu still yields a non-empty marked table", () => {
    const r = modelsForMenu(null)
    expect(Object.keys(r).length).toBeGreaterThan(0)
    expect(r[FELL_BACK]).toBe(true)
  })
})

describe("fellBackModels", () => {
  test("the symbol is invisible to string keys, so config/models JSON is clean", () => {
    const r = fellBackModels(LIVE)
    expect(Object.keys(r)).toEqual(["doubao-auto"])
    expect(JSON.stringify(r)).not.toContain("fellBack")
    expect(r[FELL_BACK]).toBe(true)
  })

  test("the original table is not mutated", () => {
    fellBackModels(LIVE)
    expect(LIVE[FELL_BACK]).toBeUndefined()
  })
})
