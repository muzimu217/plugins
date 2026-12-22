// Multi-account credential store for Doubao.
//
// magpie stores one auth object per account in plugin-auth.json, but the
// desktop client is signed in to exactly ONE account at a time and claiming
// must happen inside it. So "check in all my accounts" needs a place that (a)
// holds several full cookie jars, (b) knows which one the client should be on,
// and (c) can be driven by a CLI/daily job independently of the host's own
// account switcher. That is this file.
//
// Deliberately separate from plugin-auth.json: the host owns that file and
// would overwrite our fields. Mode 0600, atomic write, no cookie value ever
// leaves through a public API (see redactAccount).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import {
  accountIdOf,
  isIdentityCookie,
  parseCookieHeader,
  redactAccount,
  sessionFingerprint,
} from "./account-identity.mjs"
import { fetchDoubaoProfile } from "./doubao-profile.mjs"

// v2: fingerprints are anchored on one stable session cookie (see
// lib/account-identity.mjs). Existing v1 records are re-keyed on read.
const VAULT_VERSION = 2

export function vaultPath() {
  const override = process.env.MAGPIE_DOUBAO_ACCOUNTS
  if (override) return override
  const dir = process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "magpie") : join(homedir(), ".config", "magpie")
  return join(dir, "doubao-accounts.json")
}

function emptyVault() {
  return { v: VAULT_VERSION, activeId: null, accounts: [] }
}

export function readVault({ path } = {}) {
  const p = path || vaultPath()
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"))
    if (!raw || typeof raw !== "object") return emptyVault()
    // Tolerate an older map-shaped store so an upgrade never loses accounts.
    const accounts = Array.isArray(raw.accounts)
      ? raw.accounts
      : raw.accounts && typeof raw.accounts === "object"
        ? Object.values(raw.accounts)
        : []
    const normalized = accounts
      .filter((a) => a && typeof a === "object" && typeof a.cookie === "string" && a.cookie)
      .map((a) => {
        const fingerprint = sessionFingerprint(a.cookie)
        const id = accountIdOf(a.cookie) || a.id
        return { ...a, fingerprint, id }
      })
    const activeId = normalized.some((a) => a.id === raw.activeId)
      ? raw.activeId
      : normalized[0]?.id ?? null
    const vault = { v: VAULT_VERSION, activeId, accounts: normalized }
    // One-time migration: the fingerprint algorithm changed in v2, so ids had
    // to be re-derived. Persist it once so later reads are pure.
    const sameShape = Array.isArray(raw.accounts) && raw.accounts.length === normalized.length
    const rekeyed = sameShape && normalized.some((a, i) =>
      a.id !== raw.accounts[i]?.id || a.fingerprint !== raw.accounts[i]?.fingerprint)
    if (raw.v !== VAULT_VERSION || activeId !== raw.activeId || rekeyed) {
      try { writeVault(vault, { path: p }) } catch { /* read-only fs: in-memory is still correct */ }
    }
    return vault
  } catch {
    return emptyVault()
  }
}

/** Atomic, 0600. A concurrent CLI and hook can never leave a half-written jar. */
export function writeVault(vault, { path } = {}) {
  const p = path || vaultPath()
  const next = {
    v: VAULT_VERSION,
    activeId: vault.activeId ?? null,
    accounts: Array.isArray(vault.accounts) ? vault.accounts : [],
  }
  mkdirSync(dirname(p), { recursive: true })
  const tmp = `${p}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
  renameSync(tmp, p)
  return next
}

/**
 * Build one stored account. A pasted bare JWT is rejected: Doubao's session is
 * a set of cookies, and one alone answers 710012000 "user invalid".
 */
export function normalizeAccount(input = {}) {
  const raw = String(input.cookie ?? input.key ?? "").trim()
  const cookie = raw.includes("=") ? raw : raw ? `sessionid=${raw}` : ""
  const rows = parseCookieHeader(cookie)
  if (!rows.length) throw new Error("空的 Cookie")
  if (!rows.some((r) => isIdentityCookie(r.name))) {
    throw new Error("Cookie 里没有会话字段（sessionid / sid_tt / uid_tt …），豆包会当成未登录")
  }
  const fingerprint = sessionFingerprint(rows)
  const id = accountIdOf(rows)
  const uid = String(input.uid ?? "").trim()
  const label = String(input.label ?? "").trim() || (uid ? `账号 ${uid.slice(0, 8)}` : `账号 ${id.slice(5, 11)}`)
  return {
    id,
    uid,
    label,
    cookie,
    fingerprint,
    source: String(input.source ?? "manual"),
    ...(String(input.name ?? "").trim() ? { name: String(input.name).trim() } : {}),
    addedAt: input.addedAt || new Date().toISOString(),
    ...(input.updatedAt ? { updatedAt: input.updatedAt } : {}),
  }
}

export function listAccounts(opts = {}) {
  return readVault(opts).accounts
}

/** Match by id, label, uid, or an unambiguous prefix of any of them. */
export function findAccount(ref, opts = {}) {
  const v = readVault(opts)
  const q = String(ref ?? "").trim().toLowerCase()
  if (!q) return null
  const exact = v.accounts.find((a) =>
    [a.id, a.label, a.uid, a.fingerprint].some((x) => String(x ?? "").toLowerCase() === q),
  )
  if (exact) return exact
  const partial = v.accounts.filter((a) =>
    [a.id, a.label, a.uid, a.fingerprint].some((x) => String(x ?? "").toLowerCase().startsWith(q)),
  )
  return partial.length === 1 ? partial[0] : null
}

/** Add or refresh one credential, deduplicated by session fingerprint. */
export function upsertAccount(input, opts = {}) {
  const account = normalizeAccount(input)
  const v = readVault(opts)
  const at = v.accounts.findIndex((a) => a.id === account.id)
  let created = true
  if (at >= 0) {
    created = false
    const prev = v.accounts[at]
    v.accounts[at] = {
      ...prev,
      cookie: account.cookie,
      fingerprint: account.fingerprint,
      uid: account.uid || prev.uid,
      source: account.source !== "manual" ? account.source : prev.source,
      ...(input.label ? { label: account.label } : {}),
      updatedAt: new Date().toISOString(),
    }
  } else {
    v.accounts.push(account)
  }
  if (!v.activeId || !v.accounts.some((a) => a.id === v.activeId)) v.activeId = v.accounts[0].id
  writeVault(v, opts)
  return { vault: v, account: v.accounts.find((a) => a.id === account.id), created }
}

export function removeAccount(ref, opts = {}) {
  const v = readVault(opts)
  const target = findAccount(ref, { ...opts, path: opts.path })
  if (!target) return { removed: false, vault: v }
  v.accounts = v.accounts.filter((a) => a.id !== target.id)
  if (v.activeId === target.id) v.activeId = v.accounts[0]?.id ?? null
  writeVault(v, opts)
  return { removed: true, account: target, vault: v }
}

export function setActive(ref, opts = {}) {
  const v = readVault(opts)
  const target = findAccount(ref, { ...opts })
  if (!target) return { ok: false, error: `找不到账号「${ref}」`, vault: v }
  v.activeId = target.id
  writeVault(v, opts)
  return { ok: true, account: target, vault: v }
}

export function activeAccount(opts = {}) {
  const v = readVault(opts)
  return v.accounts.find((a) => a.id === v.activeId) ?? v.accounts[0] ?? null
}

/** Store only the outcome — never a cookie, never a raw response body. */
export function recordResult(id, result, opts = {}) {
  const v = readVault(opts)
  const a = v.accounts.find((x) => x.id === id)
  if (!a) return v
  a.lastCheckinAt = new Date().toISOString()
  a.lastResult = {
    outcome: String(result?.outcome ?? "unknown"),
    credit: Number(result?.credit) || 0,
    message: String(result?.message ?? "").slice(0, 300),
  }
  writeVault(v, opts)
  return v
}

/** Safe for logs, panels and CLI output: cookie values are dropped. */
export function publicAccounts(opts = {}) {
  const v = readVault(opts)
  return v.accounts.map((a) => ({ ...redactAccount(a), active: a.id === v.activeId }))
}

/**
 * Seed the vault from magpie's own auth store. The host keeps one entry per
 * account under keys like `doubao`, `doubao#abcd`, `doubao-2`; the cookie lives
 * in `metadata.cookie` (full jar) or `key`.
 *
 * @returns {{added:number, updated:number, skipped:number, errors:string[]}}
 */
/** Where magpie keeps its own auth store, per platform. */
export function hostAuthCandidates() {
  const paths = []
  if (process.env.XDG_CONFIG_HOME) paths.push(join(process.env.XDG_CONFIG_HOME, "magpie", "plugin-auth.json"))
  paths.push(join(homedir(), ".config", "magpie", "plugin-auth.json"))
  if (process.env.APPDATA) paths.push(join(process.env.APPDATA, "magpie", "plugin-auth.json"))
  if (process.env.LOCALAPPDATA) paths.push(join(process.env.LOCALAPPDATA, "magpie", "plugin-auth.json"))
  return paths
}

export function importHostAccounts({ authPath, ...opts } = {}) {
  const candidates = authPath ? [authPath] : hostAuthCandidates()
  let all = null
  let p = candidates[0]
  for (const candidate of candidates) {
    try { all = JSON.parse(readFileSync(candidate, "utf8")); p = candidate; break } catch { /* try next */ }
  }
  if (!all) {
    return { added: 0, updated: 0, skipped: 0, errors: [`未找到 magpie 凭证文件（尝试过 ${candidates.join("、")}）`] }
  }
  const out = { added: 0, updated: 0, skipped: 0, errors: [] }
  for (const [key, value] of Object.entries(all ?? {})) {
    if (!/^doubao(?:[#:\-]|$)/i.test(key)) continue
    if (!value || typeof value !== "object") { out.skipped++; continue }
    const cookie = String(value.metadata?.cookie ?? value.key ?? "").trim()
    if (!cookie) { out.skipped++; continue }
    const suffix = /^doubao[#:\-](.+)$/i.exec(key)?.[1] ?? ""
    const uid = String(value.uid ?? value.metadata?.uid ?? "").trim()
    try {
      const r = upsertAccount({
        cookie,
        uid,
        label: suffix || "",
        source: String(value.metadata?.source ?? "magpie-auth"),
      }, opts)
      if (r.created) out.added++
      else out.updated++
    } catch (e) {
      out.skipped++
      out.errors.push(`${key}: ${e?.message ?? e}`)
    }
  }
  return out
}

/**
 * Resolve and store each account's real Doubao nickname from
 * accounts.doubao.com/passport/account/info/v2/. The nickname is what the
 * desktop app shows as the account's name, so this is what turns the random
 * `豆包 <hex>` label into the user's actual name.
 *
 * Best-effort and per-account: one failure never aborts the others, and an
 * account whose lookup fails keeps its previous label. `fetchImpl` is injectable
 * for tests; with no network the whole call is a no-op that reports skipped.
 *
 * @returns {{refreshed:number, failed:number, skipped:number, errors:string[]}}
 */
export async function refreshAccountNames(opts = {}) {
  const v = readVault(opts)
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const out = { refreshed: 0, failed: 0, skipped: 0, errors: [] }
  for (const account of v.accounts) {
    const cookie = String(account?.cookie ?? "").trim()
    if (!cookie) { out.skipped++; continue }
    let profile
    try {
      profile = await fetchDoubaoProfile(cookie, { fetchImpl, timeoutMs: opts.timeoutMs ?? 8000 })
    } catch (e) {
      profile = { ok: false, error: e?.message ?? String(e) }
    }
    if (!profile?.ok) {
      out.failed++
      out.errors.push(`${account.label || account.id}: ${profile?.error ?? "无昵称"}`)
      continue
    }
    account.name = profile.name
    account.updatedAt = new Date().toISOString()
    out.refreshed++
  }
  if (out.refreshed > 0) writeVault(v, opts)
  return out
}
