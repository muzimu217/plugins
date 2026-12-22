import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sessionFingerprint } from "./lib/account-identity.mjs"
import {
  cookieOfEntry,
  hostAccountName,
  hostAccountSummary,
  hostEntryFor,
  planHostAccounts,
  providerKeys,
  syncHostAccounts,
} from "./lib/host-accounts.mjs"

const jars = {
  A: "sessionid=aaa-session; sid_tt=s1; uid_tt=aaa; passport_csrf_token=c1",
  B: "sessionid=bbb-session; sid_tt=s2; uid_tt=bbb; passport_csrf_token=c2",
  C: "sessionid=ccc-session; sid_tt=s3; uid_tt=ccc; passport_csrf_token=c3",
}
const acct = (label, cookie, uid) => ({
  id: `acct:${label}`,
  label,
  cookie,
  uid,
  fingerprint: sessionFingerprint(cookie),
  source: "test",
})

let dirs = []
function fixture(initial = {}) {
  const dir = mkdtempSync(join(tmpdir(), "doubao-host-"))
  dirs.push(dir)
  const path = join(dir, "plugin-auth.json")
  writeFileSync(path, `${JSON.stringify(initial, null, 2)}\n`, { mode: 0o600 })
  return { dir, path }
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs = []
})

describe("host account bridge", () => {
  test("a vault account is invisible to the host until synced", () => {
    const { path } = fixture({
      doubao: { type: "api", key: jars.A, metadata: { cookie: jars.A }, uid: "111" },
      zcode: { type: "api", key: "keep-me" },
    })
    expect(hostAccountSummary({ path }).count).toBe(1)
    expect(providerKeys(JSON.parse(readFileSync(path, "utf8")))).toEqual(["doubao"])
  })

  test("the first host key is matched by session fingerprint, not uid", () => {
    const { path } = fixture({
      doubao: { type: "api", key: jars.A, metadata: { cookie: jars.A }, uid: "111" },
    })
    const all = JSON.parse(readFileSync(path, "utf8"))
    const a = acct("账号 111", jars.A, "9999999999999999999") // totally different uid field
    const p = planHostAccounts({ all, accounts: [a, acct("小号", jars.B, "hex-uid")] })
    expect(p.rows[0]).toMatchObject({ key: "doubao", action: "updated" })
    expect(p.rows[1].action).toBe("added")
    expect(p.rows[1].key).toMatch(/^doubao#/)
  })

  test("sync registers the second account and leaves other providers untouched", () => {
    const { path } = fixture({
      doubao: { type: "api", key: jars.A, metadata: { cookie: jars.A }, uid: "111" },
      zcode: { type: "api", key: "keep-me" },
      "minimax-code#clbwr3": { type: "oauth", access: "also-keep" },
    })
    const accounts = [acct("账号 111", jars.A, "111"), acct("小号", jars.B, "bbb-uid")]
    const r = syncHostAccounts({ path, accounts })
    expect(r.ok).toBe(true)
    expect(r.changed).toBe(true)
    expect(r.before).toEqual(["doubao"])
    expect(r.after).toHaveLength(2)
    expect(r.otherProvidersIntact).toBe(true)

    const all = JSON.parse(readFileSync(path, "utf8"))
    expect(all.zcode.key).toBe("keep-me")
    expect(all["minimax-code#clbwr3"].access).toBe("also-keep")
    const added = all[r.after.find((k) => k !== "doubao")]
    expect(cookieOfEntry(added)).toBe(jars.B)
    expect(added.metadata.cookie).toBe(jars.B)
    expect(added.uid).toBe("bbb-uid")
    expect(added.accountId).toBe(hostAccountName(accounts[1]))

    expect(hostAccountSummary({ path })).toMatchObject({ ok: true, count: 2 })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  test("sync is idempotent: a second run adds no third account", () => {
    const { path } = fixture({ doubao: { type: "api", key: jars.A, metadata: { cookie: jars.A } } })
    const accounts = [acct("A", jars.A, "u1"), acct("B", jars.B, "u2")]
    const first = syncHostAccounts({ path, accounts })
    const second = syncHostAccounts({ path, accounts })
    expect(first.changed).toBe(true)
    expect(second.changed).toBe(false)
    expect(second.after).toEqual(first.after)
    expect(hostAccountSummary({ path }).count).toBe(2)
  })

  test("rotating non-session cookies does not create a duplicate account", () => {
    const { path } = fixture({ doubao: { type: "api", key: jars.A, metadata: { cookie: jars.A } } })
    syncHostAccounts({ path, accounts: [acct("A", jars.A, "u1")] })
    const rotated = `${jars.A}; sid_guard=brand-new; msToken=rotated`
    const r = syncHostAccounts({ path, accounts: [acct("A", rotated, "u1")] })
    expect(r.changed).toBe(true) // cookie jar refreshed in place
    expect(r.after).toEqual(["doubao"])
    expect(hostAccountSummary({ path }).count).toBe(1)
  })

  test("dry-run reports the plan and never writes", () => {
    const { path } = fixture({ doubao: { type: "api", key: jars.A, metadata: { cookie: jars.A } } })
    const before = readFileSync(path, "utf8")
    const r = syncHostAccounts({ path, accounts: [acct("A", jars.A, "u1"), acct("B", jars.B, "u2")], dryRun: true })
    expect(r.ok).toBe(true)
    expect(r.dryRun).toBe(true)
    expect(r.changed).toBe(true)
    expect(r.afterCount).toBe(2)
    expect(readFileSync(path, "utf8")).toBe(before)
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  test("a backup is written at 0600 and the report never contains a cookie", () => {
    const { path } = fixture({ doubao: { type: "api", key: jars.A, metadata: { cookie: jars.A } } })
    const r = syncHostAccounts({ path, accounts: [acct("A", jars.A, "u1"), acct("B", jars.B, "u2")] })
    expect(r.backup).toBeTruthy()
    expect(statSync(r.backup).mode & 0o777).toBe(0o600)
    const text = JSON.stringify(r)
    for (const secret of ["aaa-session", "bbb-session", "passport_csrf_token=c1"]) {
      expect(text).not.toContain(secret)
    }
  })

  test("a broken or empty auth store is refused, not overwritten", () => {
    const bad = fixture()
    writeFileSync(bad.path, "{not json")
    expect(syncHostAccounts({ path: bad.path, accounts: [acct("A", jars.A, "u1")] }).ok).toBe(false)
    const good = fixture({})
    const empty = syncHostAccounts({ path: good.path, accounts: [] })
    expect(empty.ok).toBe(false)
    expect(empty.error).toContain("凭证库为空")
  })

  test("a colliding slot is avoided instead of overwriting another account", () => {
    const fpB = sessionFingerprint(jars.B).slice(0, 8)
    const { path } = fixture({
      doubao: { type: "api", key: jars.A, metadata: { cookie: jars.A } },
      [`doubao#${fpB}`]: { type: "api", key: jars.C, metadata: { cookie: jars.C } },
    })
    const r = syncHostAccounts({ path, accounts: [acct("A", jars.A, "u1"), acct("B", jars.B, "u2")] })
    expect(r.ok).toBe(true)
    expect(r.after).toContain(`doubao#${fpB}`) // C keeps its existing key
    const all = JSON.parse(readFileSync(path, "utf8"))
    expect(cookieOfEntry(all[`doubao#${fpB}`])).toBe(jars.C)
    expect(hostAccountSummary({ path }).count).toBe(3)
  })

  test("hostEntryFor keeps unknown fields of the existing entry", () => {
    const entry = hostEntryFor(acct("A", jars.A, "u1"), { type: "api", extra: "keep", metadata: { note: "hi" } })
    expect(entry.extra).toBe("keep")
    expect(entry.metadata.note).toBe("hi")
    expect(entry.metadata.cookie).toBe(jars.A)
  })

  test("hostAccountName differs for different sessions", () => {
    expect(hostAccountName(acct("A", jars.A, "u1"))).not.toBe(hostAccountName(acct("B", jars.B, "u2")))
  })
})
