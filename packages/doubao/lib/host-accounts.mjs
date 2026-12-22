// Bridge the plugin's private multi-account vault into magpie's OWN account
// store, so the desktop app shows one row per Doubao account.
//
// magpie enumerates accounts by the top-level keys in plugin-auth.json:
// `doubao` is the first account, `doubao#<slot>` the others (see host.js
// accountsOf / providers.go accountsOf). A vault at doubao-accounts.json is
// invisible to that enumeration — it is this plugin's private book for
// switching the desktop client's cookie jar during batch check-in. Without
// this bridge, the vault can hold five accounts and the app still shows one.
//
// This module writes ONLY doubao* keys. Every other provider's entry is
// copied verbatim. It uses the same `plugin-auth.json.lock` convention as
// host.js, re-reads under the lock (so a sign-in happening at the same moment
// is not overwritten), keeps a 0600 backup, and never returns a cookie.

import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"
import { hostAuthCandidates, listAccounts } from "./account-vault.mjs"
import { sessionFingerprint } from "./account-identity.mjs"

export const PROVIDER = "doubao"
const LOCK_STALE_MS = 10_000

/** The host's auth file, preferring one that already exists. */
export function hostAuthPath({ candidates = hostAuthCandidates() } = {}) {
  for (const p of candidates) if (existsSync(p)) return p
  return candidates[0] || join(homedir(), ".config", "magpie", "plugin-auth.json")
}

export function isProviderKey(key, provider = PROVIDER) {
  return key === provider || key.startsWith(`${provider}#`)
}

export function providerKeys(all, provider = PROVIDER) {
  return Object.keys(all).filter((k) => isProviderKey(k, provider))
}

/** Read a cookie from any of the shapes a Doubao sign-in can be stored in. */
export function cookieOfEntry(value) {
  return String(value?.metadata?.cookie ?? value?.cookie ?? value?.access ?? value?.key ?? "").trim()
}

/**
 * The stable display name. Keeping it identical between sync-host and the
 * plugin's own sign-in result matters: magpie's settle() merges two sign-ins
 * with the same accountId + uid, so adding the same account twice never
 * produces two rows.
 */
export function hostAccountName(account) {
  // Prefer the real Doubao nickname (fetched from accounts.doubao.com and stored
  // on the vault account as `name`). Only fall back to a fingerprint label when
  // it is missing — that keeps the "random code" the user complained about out
  // of the desktop app's account list.
  const real = String(account?.name ?? "").trim()
  if (real) return real
  const fp = account?.fingerprint || sessionFingerprint(account?.cookie)
  return `豆包 ${String(fp).slice(0, 8)}`
}

/** An auth object the host can enumerate AND this plugin can read back. */
export function hostEntryFor(account, previous = null, now = new Date()) {
  const cookie = String(account?.cookie ?? "").trim()
  const fp = account?.fingerprint || sessionFingerprint(cookie)
  const uid = String(account?.uid ?? "").trim()
  const base = previous && typeof previous === "object" ? { ...previous } : {}
  return {
    ...base,
    type: "api",
    key: cookie,
    accountId: hostAccountName(account),
    ...(uid ? { uid } : {}),
    metadata: {
      ...(base.metadata && typeof base.metadata === "object" ? base.metadata : {}),
      cookie,
      uid,
      source: "doubao-accounts-vault",
      fingerprint: fp,
      syncedAt: now.toISOString(),
    },
  }
}

function slotFor(fp, used, provider) {
  const base = `${provider}#${String(fp).slice(0, 8)}`
  let key = base
  let n = 1
  while (used.has(key)) key = `${base}-${n++}`
  return key
}

/**
 * Pure: decide which host key each vault account belongs to.
 * Matching is by session fingerprint, never by uid (the host's uid is a
 * numeric passport id while the client's uid_tt is 32 hex chars — comparing
 * them would split one account into two).
 */
export function planHostAccounts({ all, accounts, provider = PROVIDER } = {}) {
  const keys = providerKeys(all, provider)
  const byFingerprint = new Map()
  for (const key of keys) {
    const fp = sessionFingerprint(cookieOfEntry(all[key]))
    if (fp && !byFingerprint.has(fp)) byFingerprint.set(fp, key)
  }
  const used = new Set(Object.keys(all))
  const entries = []
  const rows = []
  for (const account of accounts) {
    const fp = account?.fingerprint || sessionFingerprint(account?.cookie)
    const cookie = String(account?.cookie ?? "").trim()
    if (!fp || !cookie) {
      rows.push({ label: account?.label ?? "", action: "skipped", reason: "没有有效会话 Cookie" })
      continue
    }
    let key = byFingerprint.get(fp)
    let action
    if (key) {
      const existing = all[key]
      action = cookieOfEntry(existing) === cookie && existing?.accountId === hostAccountName(account)
        ? "unchanged"
        : "updated"
    } else {
      key = slotFor(fp, used, provider)
      used.add(key)
      action = "added"
    }
    byFingerprint.set(fp, key)
    entries.push({ account, key, action })
    rows.push({ label: account?.label ?? "", key, action, fingerprint: String(fp).slice(0, 12) })
  }
  const matched = new Set(entries.map((e) => e.key))
  const orphans = keys.filter((k) => !matched.has(k))
  return { entries, rows, orphans, provider }
}

function lockAuth(path) {
  const lock = `${path}.lock`
  mkdirSync(dirname(path), { recursive: true })
  const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  const start = Date.now()
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600))
      return () => { try { unlinkSync(lock) } catch {} }
    } catch (e) {
      if (!["EEXIST", "EPERM", "EACCES"].includes(e?.code)) throw e
    }
    let stale = false
    try { stale = Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS } catch {}
    if (stale || Date.now() - start > 2 * LOCK_STALE_MS) {
      try { unlinkSync(lock) } catch {}
    }
    pause(5)
  }
}

function readHostAuth(path) {
  const all = JSON.parse(readFileSync(path, "utf8"))
  if (!all || typeof all !== "object" || Array.isArray(all)) {
    throw new Error("plugin-auth.json 不是 JSON 对象")
  }
  return all
}

function backupHostAuth(path, now) {
  const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19)
  const backup = `${path}.bak-${stamp}`
  copyFileSync(path, backup)
  chmodSync(backup, 0o600)
  return backup
}

function writeDurableJson(path, all) {
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 })
  const fd = openSync(tmp, "r")
  try { fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp, path)
  chmodSync(path, 0o600)
}

/**
 * Register every vault account as a native magpie account.
 * Returns a redacted report — no cookie, no access token, ever.
 */
export function syncHostAccounts(opts = {}) {
  const {
    path = hostAuthPath(),
    accounts = null,
    dryRun = false,
    backup = true,
    provider = PROVIDER,
    now = () => new Date(),
  } = opts
  let vaultAccounts
  try {
    vaultAccounts = accounts ?? listAccounts()
  } catch (e) {
    return { ok: false, path, error: `读取凭证库失败：${e?.message ?? e}` }
  }
  if (!vaultAccounts.length) return { ok: false, path, error: "凭证库为空，先运行 import 或 add --from-client" }

  let all
  try {
    all = readHostAuth(path)
  } catch (e) {
    return { ok: false, path, error: `读取 ${path} 失败：${e?.message ?? e}` }
  }
  const before = providerKeys(all, provider)
  const preview = planHostAccounts({ all, accounts: vaultAccounts, provider })
  if (dryRun) {
    return {
      ok: true, dryRun: true, path, rows: preview.rows, orphans: preview.orphans,
      before, afterCount: before.length + preview.rows.filter((r) => r.action === "added").length,
      changed: preview.rows.some((r) => r.action === "added" || r.action === "updated"),
      backup: null,
    }
  }

  let unlock
  try {
    unlock = lockAuth(path)
    // Re-read under the lock: the running host may have written a sign-in
    // while we were waiting, and we must not overwrite it.
    all = readHostAuth(path)
    const fresh = planHostAccounts({ all, accounts: vaultAccounts, provider })
    const changed = fresh.entries.filter((e) => e.action !== "unchanged")
    if (!changed.length) {
      return {
        ok: true, path, rows: fresh.rows, orphans: fresh.orphans,
        before: providerKeys(all, provider), after: providerKeys(all, provider),
        changed: false, backup: null,
      }
    }
    const backupPath = backup ? backupHostAuth(path, now()) : null
    const next = { ...all }
    for (const entry of changed) {
      next[entry.key] = hostEntryFor(entry.account, all[entry.key], now())
    }
    writeDurableJson(path, next)
    const verify = readHostAuth(path)
    return {
      ok: true,
      path,
      backup: backupPath,
      rows: fresh.rows,
      orphans: fresh.orphans,
      before: providerKeys(all, provider),
      after: providerKeys(verify, provider),
      changed: true,
      otherProvidersIntact: Object.keys(all).filter((k) => !isProviderKey(k, provider))
        .every((k) => JSON.stringify(all[k]) === JSON.stringify(verify[k])),
    }
  } catch (e) {
    return { ok: false, path, error: `同步失败：${e?.message ?? e}` }
  } finally {
    unlock?.()
  }
}

/** Read-only: how many Doubao accounts the desktop app will enumerate. */
export function hostAccountSummary(opts = {}) {
  const path = opts.path || hostAuthPath()
  try {
    const all = readHostAuth(path)
    const keys = providerKeys(all, opts.provider)
    return {
      ok: true,
      path,
      count: keys.length,
      keys,
      names: keys.map((k) => all[k]?.accountId || all[k]?.metadata?.email || k),
    }
  } catch (e) {
    return { ok: false, path, count: 0, keys: [], names: [], error: e?.message ?? String(e) }
  }
}
