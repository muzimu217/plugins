import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  activeAccount,
  findAccount,
  hostAuthCandidates,
  importHostAccounts,
  listAccounts,
  publicAccounts,
  readVault,
  recordResult,
  refreshAccountNames,
  removeAccount,
  setActive,
  upsertAccount,
  writeVault,
} from "./lib/account-vault.mjs"

let dir
let path

const cookieOf = (name) =>
  `sessionid=sess-${name}; sessionid_ss=sess-${name}; sid_tt=sess-${name}; uid_tt=${name}; passport_csrf_token=csrf-${name}`

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "doubao-vault-"))
  path = join(dir, "accounts.json")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe("account vault", () => {
  test("a missing or corrupt store reads as empty, never throws", () => {
    expect(readVault({ path })).toEqual({ v: 2, activeId: null, accounts: [] })
    writeFileSync(path, "{ not json")
    expect(readVault({ path }).accounts).toEqual([])
  })

  test("adds several accounts and keeps them isolated", () => {
    const a = upsertAccount({ cookie: cookieOf("A"), uid: "111", label: "主号" }, { path })
    const b = upsertAccount({ cookie: cookieOf("B"), uid: "222", label: "小号" }, { path })
    expect(a.created).toBe(true)
    expect(b.created).toBe(true)
    expect(listAccounts({ path })).toHaveLength(2)
    expect(a.account.id).not.toBe(b.account.id)
    expect(activeAccount({ path }).id).toBe(a.account.id)
  })

  test("a refreshed cookie jar updates the same account instead of duplicating it", () => {
    const first = upsertAccount({ cookie: cookieOf("A"), uid: "111" }, { path })
    const same = `${cookieOf("A")}; msToken=rotated`
    const again = upsertAccount({ cookie: same, uid: "111" }, { path })
    expect(again.created).toBe(false)
    expect(again.account.id).toBe(first.account.id)
    expect(listAccounts({ path })).toHaveLength(1)
    expect(again.account.updatedAt).toBeTruthy()
  })

  test("rejects a bare value and a jar with no session cookie", () => {
    expect(() => upsertAccount({ cookie: "" }, { path })).toThrow(/空的 Cookie/)
    expect(() => upsertAccount({ cookie: "dbx-web-theme=light" }, { path })).toThrow(/会话字段/)
    expect(listAccounts({ path })).toHaveLength(0)
  })

  test("finds by id, label, uid and prefix; an ambiguous prefix is not a match", () => {
    upsertAccount({ cookie: cookieOf("A"), uid: "111", label: "主号" }, { path })
    upsertAccount({ cookie: cookieOf("B"), uid: "112", label: "小号" }, { path })
    const all = listAccounts({ path })
    expect(findAccount("主号", { path }).id).toBe(all[0].id)
    expect(findAccount("111", { path }).id).toBe(all[0].id)
    expect(findAccount(all[1].id.slice(0, 10), { path }).id).toBe(all[1].id)
    expect(findAccount("1", { path })).toBeNull()
  })

  test("active pointer survives a removal of the active account", () => {
    const a = upsertAccount({ cookie: cookieOf("A") }, { path })
    upsertAccount({ cookie: cookieOf("B") }, { path })
    expect(setActive("zzz-no-such-account", { path }).ok).toBe(false)
    const b = listAccounts({ path })[1]
    expect(setActive(b.id, { path }).ok).toBe(true)
    expect(activeAccount({ path }).id).toBe(b.id)
    expect(removeAccount(a.account.id, { path }).removed).toBe(true)
    expect(activeAccount({ path }).id).toBe(b.id)
    expect(removeAccount("nope", { path }).removed).toBe(false)
  })

  test("recordResult keeps only an outcome, no cookie in the ledger", () => {
    const a = upsertAccount({ cookie: cookieOf("A") }, { path })
    recordResult(a.account.id, { outcome: "claimed", credit: 400, message: "签到 +200" }, { path })
    const stored = readVault({ path }).accounts[0]
    expect(stored.lastResult).toEqual({ outcome: "claimed", credit: 400, message: "签到 +200" })
    expect(JSON.stringify(stored.lastResult)).not.toContain("sessionid=")
  })

  test("public view never leaks a cookie value", () => {
    upsertAccount({ cookie: cookieOf("A"), uid: "111", label: "主号" }, { path })
    const view = publicAccounts({ path })
    expect(view[0].label).toBe("主号")
    expect(view[0].active).toBe(true)
    expect(view[0].cookieCount).toBeGreaterThan(0)
    expect(JSON.stringify(view)).not.toContain("sess-A")
    expect(view[0].cookie).toBeUndefined()
  })

  test("a store of only non-sensitive metadata is 0600", () => {
    upsertAccount({ cookie: cookieOf("A") }, { path })
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  test("imports every doubao entry from magpie's auth store, including #suffix", () => {
    const authPath = join(dir, "plugin-auth.json")
    writeFileSync(authPath, JSON.stringify({
      doubao: { type: "api", key: cookieOf("A"), uid: "111", metadata: { cookie: cookieOf("A"), uid: "111", source: "cdp-client" } },
      "doubao#alice": { type: "api", key: cookieOf("B"), uid: "222" },
      "minimax-code": { type: "api", key: "not-doubao" },
      "doubao-empty": { type: "api", key: "" },
    }))
    const r = importHostAccounts({ authPath, path })
    expect(r.added).toBe(2)
    expect(r.skipped).toBe(1)
    const labels = listAccounts({ path }).map((a) => a.label)
    expect(labels).toContain("alice")
    expect(listAccounts({ path })).toHaveLength(2)
    expect(importHostAccounts({ authPath, path }).updated).toBe(2)
  })

  test("hostAuthCandidates covers POSIX and Windows config locations", () => {
    const before = process.env.APPDATA
    process.env.APPDATA = join(dir, "appdata")
    try {
      const paths = hostAuthCandidates()
      expect(paths.length).toBeGreaterThanOrEqual(2)
      expect(paths.some((p) => p.includes("plugin-auth.json"))).toBe(true)
      expect(paths.some((p) => p.includes("appdata"))).toBe(true)
    } finally {
      if (before === undefined) delete process.env.APPDATA
      else process.env.APPDATA = before
    }
  })

  test("a v1 vault is re-keyed to the v2 fingerprint on read", () => {
    const cookie = cookieOf("A")
    writeFileSync(path, JSON.stringify({
      v: 1,
      activeId: "acct:old-id",
      accounts: [{ id: "acct:old-id", label: "旧账号", uid: "111", cookie, fingerprint: "legacy-hash", source: "manual" }],
    }))
    const v = readVault({ path })
    expect(v.v).toBe(2)
    expect(v.accounts[0].fingerprint).not.toBe("legacy-hash")
    expect(v.accounts[0].fingerprint).toHaveLength(24)
    expect(v.activeId).toBe(v.accounts[0].id)
    expect(readVault({ path }).accounts[0].id).toBe(v.accounts[0].id)
  })

  test("writeVault tolerates a map-shaped legacy accounts field", () => {
    writeFileSync(path, JSON.stringify({ v: 1, accounts: { a: { cookie: cookieOf("A") } } }))
    expect(readVault({ path }).accounts).toHaveLength(1)
    writeVault(readVault({ path }), { path })
    expect(readVault({ path }).accounts).toHaveLength(1)
  })
})

describe("refreshAccountNames", () => {
  function fakeFetch(name, { ok = true } = {}) {
    return async () => ({ ok, status: ok ? 200 : 500, text: async () => JSON.stringify({ data: { name } }) })
  }
  test("writes the real nickname onto each account", async () => {
    upsertAccount({ cookie: cookieOf("A"), label: "主号" }, { path })
    upsertAccount({ cookie: cookieOf("B"), label: "小号" }, { path })
    const out = await refreshAccountNames({ fetchImpl: fakeFetch("木长沙"), path })
    expect(out.refreshed).toBe(2)
    expect(out.failed).toBe(0)
    const names = listAccounts({ path }).map((a) => a.name)
    expect(names).toEqual(["木长沙", "木长沙"])
  })
  test("a failed lookup keeps the previous label and is reported", async () => {
    upsertAccount({ cookie: cookieOf("A"), label: "主号", name: "旧名" }, { path })
    const out = await refreshAccountNames({ fetchImpl: fakeFetch("x", { ok: false }), path })
    expect(out.failed).toBe(1)
    expect(out.errors.length).toBe(1)
    expect(listAccounts({ path })[0].name).toBe("旧名")
  })
  test("a network error during lookup is reported, not thrown, and keeps the name", async () => {
    upsertAccount({ cookie: cookieOf("A"), label: "主号", name: "旧名" }, { path })
    const boom = async () => { throw new Error("ECONNRESET") }
    const out = await refreshAccountNames({ fetchImpl: boom, path })
    expect(out.failed).toBe(1)
    expect(out.errors[0]).toContain("ECONNRESET")
    expect(listAccounts({ path })[0].name).toBe("旧名")
  })
})
