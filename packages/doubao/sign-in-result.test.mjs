// Regression: magpie's host.js save() only persists a sign-in carrying
// `refresh` or `key`. The old {cookie, uid} result created NO account row, so
// "add another Doubao account" silently did nothing. This test replays save()
// against the new result and checks the stored auth is readable by the plugin.
import { describe, expect, test } from "bun:test"
import { _internal } from "./index.mjs"
import { hostAccountName } from "./lib/host-accounts.mjs"
import { sessionFingerprint } from "./lib/account-identity.mjs"

const { signInResult } = _internal

const jarA = "sessionid=aaa-session; sid_tt=s1; uid_tt=aaa; passport_csrf_token=c1"
const jarB = "sessionid=bbb-session; sid_tt=s2; uid_tt=bbb; passport_csrf_token=c2"

// A faithful copy of host.js save()'s two branches (only the `setAuth` sink is
// replaced by a returned object).
function hostSave(result) {
  if ("refresh" in result) {
    const { type: _t, provider: _p, refresh, access, expires, ...extra } = result
    return { type: "oauth", refresh, access, expires, ...extra }
  }
  if ("key" in result) {
    return { type: "api", key: result.key, metadata: result.metadata }
  }
  return null // what happened to the old shape
}

// The plugin's own cookieOf() priority: metadata.cookie, then auth.cookie,
// then key.
function cookieOf(auth) {
  const full = String(auth?.metadata?.cookie ?? auth?.cookie ?? "").trim()
  if (full.includes("=")) return full
  return String(auth?.key ?? "").trim()
}

describe("sign-in result survives the host's persistence", () => {
  test("the old shape was silently dropped", () => {
    expect(hostSave({ type: "success", cookie: jarA, uid: "u1", source: "doubao-desktop" })).toBeNull()
  })

  test("the new shape is written as a real account", () => {
    const auth = hostSave(signInResult(jarA, "u1", "doubao-desktop"))
    expect(auth).not.toBeNull()
    expect(auth.type).toBe("oauth")
    expect(auth.accountId).toBeTruthy()
    expect(auth.uid).toBe("u1")
    expect(cookieOf(auth)).toBe(jarA)
    expect(auth.metadata.cookie).toBe(jarA)
    expect(auth.metadata.source).toBe("doubao-desktop")
  })

  test("two accounts get distinct names and distinct ledger keys", () => {
    const a = hostSave(signInResult(jarA, "u1", "doubao-desktop"))
    const b = hostSave(signInResult(jarB, "u2", "doubao-web"))
    expect(a.accountId).not.toBe(b.accountId)
    expect(a.uid).not.toBe(b.uid)
    expect(cookieOf(a)).not.toBe(cookieOf(b))
  })

  test("the name matches sync-host so a re-login merges instead of duplicating", () => {
    const r = signInResult(jarA, "u1", "doubao-desktop")
    const vaultAccount = { cookie: jarA, fingerprint: sessionFingerprint(jarA) }
    expect(r.accountId).toBe(hostAccountName(vaultAccount))
  })

  test("no cookie leaks into a field the host might log as an account hint", () => {
    const r = signInResult(jarA, "", "manual")
    expect("refresh" in r).toBe(true)
    expect(r.refresh).toBe("")
    expect(r.accountId).toMatch(/^豆包 [0-9a-f]{8}$/)
  })
})
