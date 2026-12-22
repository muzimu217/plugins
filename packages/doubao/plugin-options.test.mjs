// Persistent plugin options (autoSwitchAccounts) with no host UI toggle.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const { readOptions, writeOptions, optionsPath } = await import("./lib/plugin-options.mjs")

let dir
const ORIGINAL = process.env.MAGPIE_DOUBAO_OPTIONS
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "doubao-options-"))
  process.env.MAGPIE_DOUBAO_OPTIONS = join(dir, "options.json")
})
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.MAGPIE_DOUBAO_OPTIONS
  else process.env.MAGPIE_DOUBAO_OPTIONS = ORIGINAL
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
})

describe("plugin-options", () => {
  test("empty by default", () => {
    expect(readOptions()).toEqual({})
  })

  test("write then read persists autoSwitchAccounts", () => {
    writeOptions({ autoSwitchAccounts: true })
    expect(optionsPath()).toBe(process.env.MAGPIE_DOUBAO_OPTIONS)
    expect(readOptions().autoSwitchAccounts).toBe(true)
    // A second write keeps other keys.
    writeOptions({ autoCheckin: false })
    expect(readOptions()).toEqual({ autoSwitchAccounts: true, autoCheckin: false })
  })

  test("can turn it back off", () => {
    writeOptions({ autoSwitchAccounts: true })
    writeOptions({ autoSwitchAccounts: false })
    expect(readOptions().autoSwitchAccounts).toBe(false)
  })

  test("a corrupt file reads as empty, never throws", () => {
    writeFileSync(optionsPath(), "{broken")
    expect(readOptions()).toEqual({})
  })
})
