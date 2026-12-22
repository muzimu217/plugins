// Persistent plugin options that the host UI does not expose (e.g.
// autoSwitchAccounts). The host calls config() on every load with provider
// settings, but there is no UI toggle for these knobs, so operators need a
// durable place to set them once. 0600 JSON, one object.
//
// Precedence in index.mjs config(): host value > this file > built-in default.
// Explicit `false`/env hard-off still wins, so a config file can never turn a
// deliberately disabled feature back on against the operator's intent.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { homedir } from "node:os"

export function optionsPath() {
  const override = process.env.MAGPIE_DOUBAO_OPTIONS
  if (override) return override
  // Follow a redirected state dir (tests use a temp path) so a fresh-install
  // test never reads the operator's real ~/.config/magpie/doubao-options.json.
  const state = process.env.MAGPIE_DOUBAO_STATE
  if (state) return `${dirname(state)}/doubao-options.json`
  const dir = process.env.XDG_CONFIG_HOME ? `${process.env.XDG_CONFIG_HOME}/magpie` : `${homedir()}/.config/magpie`
  return `${dir}/doubao-options.json`
}

export function readOptions() {
  try {
    const v = JSON.parse(readFileSync(optionsPath(), "utf8"))
    return v && typeof v === "object" ? v : {}
  } catch {
    return {}
  }
}

/** Merge `patch` into the persisted options. Returns the resulting object. */
export function writeOptions(patch) {
  const next = { ...readOptions(), ...(patch && typeof patch === "object" ? patch : {}) }
  const p = optionsPath()
  try {
    mkdirSync(dirname(p), { recursive: true })
    const tmp = `${p}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
    renameSync(tmp, p)
  } catch {}
  return next
}
