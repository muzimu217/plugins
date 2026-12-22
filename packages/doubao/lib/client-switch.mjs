// Switch the *local desktop client* to another Doubao account, and put it back.
//
// The campaign (pc_incentive_task_mvp_v3) can only be claimed inside the
// client's webview, and that webview is signed in to exactly one account. So
// "check in all my accounts" is impossible without switching the client
// itself. There is no public account-switch API; what the webview trusts is its
// cookie jar. CDP can write that jar:
//
//   Network.deleteCookies / Network.setCookie  →  Page.reload  →  verify
//
// Identity is verified by a hash of the session cookies, NOT by uid strings:
// the client reports `uid_tt` as a 32-char hex while magpie stores a numeric
// passport uid, and comparing those two produces a false mismatch even for the
// same account (observed 2026-11-14).
//
// Safety contract:
//   * only account-bound cookies are replaced; device cookies (ttwid,
//     s_v_web_id, msToken, theme) are left alone, so switching does not look
//     like a new device;
//   * the original jar is snapshotted before the first write;
//   * a switch whose verification fails is rolled back immediately;
//   * restore runs in `finally`, so a crash mid-sweep still puts the user's
//     own account back;
//   * nothing here clicks a reward. It only changes who is signed in.
//
// Live finding (2026-11-14): `Network.deleteCookies({name})` alone does NOT
// remove a cookie that was set with an explicit domain/path. The leftover
// host-only entry then coexists with the newly written domain-wide one and the
// fingerprint reads the OLD account's value — which is exactly how a restore
// can report a mixed jar. Every delete below therefore names the scope too.

import { connectSession } from "./client-checkin.mjs"
import {
  cookieHeaderOf,
  isIdentityCookie,
  parseCookieHeader,
  sessionFingerprint,
} from "./account-identity.mjs"

const ACTIVITY = "https://www.doubao.com/pc/agent-explore"
const DOUBAO_URLS = ["https://www.doubao.com", "https://doubao.com"]
const COOKIE_URL = "https://www.doubao.com/"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Every CDP call in the switch/restore path is bounded. Without this, a
// command that never answers would leave the client on the wrong account and
// the surrounding `finally` would never get a chance to roll it back.
const CDP_TIMEOUT_MS = 10_000
const cdpSend = (session, method, params) => session.send(method, params, CDP_TIMEOUT_MS)
const cdpCookies = (session, urls) => session.getCookies(urls, CDP_TIMEOUT_MS)

/** Display-only uid. Never use it for an identity verdict (see header). */
export function uidFromJar(jar) {
  const rows = parseCookieHeader(jar)
  for (const n of ["uid_tt", "uid_tt_ss", "uid", "sessionid"]) {
    const v = rows.find((r) => r.name === n)?.value
    if (v) return v
  }
  return ""
}

/**
 * Snapshot the client's full doubao cookie jar, with the metadata needed to
 * put it back (domain / path / secure / httpOnly / expires).
 */
export async function readClientIdentity({ port = 9333, connect = connectSession, urls = DOUBAO_URLS } = {}) {
  let session
  try {
    session = await connect({ port, activity: ACTIVITY })
    const cookies = await cdpCookies(session, urls).catch(() => [])
    if (!Array.isArray(cookies) || !cookies.length) {
      return { ok: false, error: "客户端中读不到 Cookie（请先在豆包客户端登录）", cookies: [], fingerprint: "" }
    }
    return {
      ok: true,
      cookies,
      header: cookieHeaderOf(cookies),
      fingerprint: sessionFingerprint(cookies),
      uid: uidFromJar(cookies),
      count: cookies.length,
    }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e), cookies: [], fingerprint: "" }
  } finally {
    try { await session?.close?.() } catch {}
  }
}

/**
 * Write one cookie row into the client's jar.
 *
 * The real jar is domain-wide (`.doubao.com`, path `/`) and several session
 * cookies are `secure:false` / `httpOnly:true` (read live 2026-11-14). Setting
 * with a `url` instead would create a *host-only* `www.doubao.com` cookie next
 * to the existing domain-wide one, and the browser would send both. So we reuse
 * the scope and flags of the cookie we are replacing.
 */
const SAME_SITE_VALUES = new Set(["Strict", "Lax", "None"])
const PRIORITY_VALUES = new Set(["Low", "Medium", "High"])

function setCookieParams(row, existing) {
  const p = {
    name: row.name,
    value: row.value,
    domain: existing?.domain || ".doubao.com",
    path: existing?.path || "/",
    secure: existing ? existing.secure !== false : false,
    // For a cookie that is not already in the jar, default to readable rather
    // than guessing HttpOnly: marking a csrf/telemetry cookie HttpOnly would
    // break the page's own request headers. Existing cookies keep their flag.
    httpOnly: existing ? Boolean(existing.httpOnly) : false,
  }
  if (existing && Number(existing.expires) > 0) p.expires = Number(existing.expires)
  if (SAME_SITE_VALUES.has(existing?.sameSite)) p.sameSite = existing.sameSite
  if (PRIORITY_VALUES.has(existing?.priority)) p.priority = existing.priority
  return p
}

/**
 * Remove every identity cookie currently in the jar. A bare `{name}` delete is
 * NOT enough (see the live finding in the header): each cookie is deleted by
 * its own domain/path, plus by the canonical URL, plus by bare name as a last
 * resort. Returns the jar as it was before the delete.
 */
async function clearIdentityCookies(session, urls) {
  const current = await cdpCookies(session, urls).catch(() => [])
  const names = [...new Set((Array.isArray(current) ? current : [])
    .filter((c) => isIdentityCookie(c.name))
    .map((c) => c.name))]
  for (const name of names) {
    for (const c of current.filter((x) => x.name === name)) {
      await cdpSend(session, "Network.deleteCookies", { name, domain: c.domain, path: c.path }).catch(() => {})
    }
    await cdpSend(session, "Network.deleteCookies", { name, url: COOKIE_URL }).catch(() => {})
    await cdpSend(session, "Network.deleteCookies", { name }).catch(() => {})
  }
  return current
}

/** One shared write path: clear identity, then write the wanted jar. */
async function applyJar(session, cookie, scopeByName, urls) {
  const rows = parseCookieHeader(cookie).filter((r) => isIdentityCookie(r.name))
  if (!rows.length) throw new Error("凭证里没有可写入的会话 Cookie")
  await clearIdentityCookies(session, urls)
  for (const row of rows) {
    const r = await cdpSend(session, "Network.setCookie", setCookieParams(row, scopeByName.get(row.name)))
      .catch((e) => ({ success: false, error: String(e?.message ?? e) }))
    if (r && r.success === false) {
      throw new Error(`写入 Cookie ${row.name} 失败：${r.error ?? "unknown"}`)
    }
  }
  return rows.length
}

async function reload(session, activity, waitMs) {
  // Page.reload with ignoreCache makes the webview re-read the campaign with
  // the *new* jar. Navigating to the same URL is not enough: Chromium may treat
  // it as a no-op and keep the stale client-side snapshot.
  await cdpSend(session, "Page.reload", { ignoreCache: true }).catch(() => session.navigate(activity).catch(() => {}))
  if (waitMs > 0) await sleep(waitMs)
}

/**
 * Switch the client to the account described by `cookie`.
 *
 * @returns {Promise<{ok:boolean, switched:boolean, code?:string, from:string,
 *   to:string, snapshot:Array, restored?:boolean, error?:string, count?:number}>}
 */
export async function switchClientAccount({
  port = 9333,
  cookie,
  connect = connectSession,
  activity = ACTIVITY,
  reloadMs = 1800,
  restoreMs = 1200,
  urls = DOUBAO_URLS,
} = {}) {
  const target = sessionFingerprint(cookie)
  if (!target) return { ok: false, switched: false, code: "no-identity-in-cookie", from: "", to: "", snapshot: [], error: "这份凭证里没有会话 Cookie，无法切换账号" }

  let session
  let snapshot = []
  try {
    session = await connect({ port, activity })
    const current = await cdpCookies(session, urls).catch(() => [])
    snapshot = Array.isArray(current) ? current : []
    const from = sessionFingerprint(snapshot)
    if (from === target) {
      return { ok: true, switched: false, from, to: target, snapshot, count: snapshot.length }
    }
    const scopeByName = new Map(snapshot.map((c) => [c.name, c]))
    await applyJar(session, cookie, scopeByName, urls)
    await reload(session, activity, reloadMs)

    let after = await cdpCookies(session, urls).catch(() => [])
    let got = sessionFingerprint(after)
    if (got !== target) {
      // A reload can make the page refresh a rotating security cookie or the
      // native layer re-assert its own session. Re-apply once and verify the
      // jar without reloading again — the jar is the authority here.
      await applyJar(session, cookie, scopeByName, urls)
      after = await cdpCookies(session, urls).catch(() => [])
      got = sessionFingerprint(after)
    }
    if (got !== target) {
      // Never leave the client in a half-switched state: put the user's jar back.
      const restored = await restoreJar(session, snapshot, activity, urls, restoreMs)
      return {
        ok: false,
        switched: false,
        code: "switch-verify-failed",
        from,
        to: target,
        snapshot,
        restored: restored.ok,
        error: `切换后客户端会话指纹与目标账号不一致（读到 ${got || "无会话"}），已回滚原账号`,
      }
    }
    return { ok: true, switched: true, from, to: got, snapshot, count: after.length }
  } catch (e) {
    let restored = false
    if (session && snapshot.length) {
      restored = (await restoreJar(session, snapshot, activity, urls, restoreMs).catch(() => ({ ok: false }))).ok
    }
    return { ok: false, switched: false, code: "switch-failed", from: "", to: target, snapshot, restored, error: String(e?.message ?? e) }
  } finally {
    try { await session?.close?.() } catch {}
  }
}

/**
 * Re-assert the target account's jar right before a claim click.
 *
 * `claimRewards` reloads the activity page on its own, and a reload can rotate
 * a security cookie or let the native layer re-assert its session. This guard
 * runs after that reload, corrects the jar if it drifted, and REFUSES the click
 * when the fingerprint still does not match — so a batch run can never credit
 * the wrong account.
 *
 * @param {object} session an open CdpSession
 * @param {string} cookie  the account's full cookie header
 */
export async function assertClientAccount(session, cookie, urls = DOUBAO_URLS) {
  const target = sessionFingerprint(cookie)
  if (!target) return { ok: false, error: "凭证里没有会话 Cookie，拒绝点击" }
  const current = await cdpCookies(session, urls).catch(() => [])
  let reasserted = false
  if (sessionFingerprint(current) !== target) {
    const scopeByName = new Map((Array.isArray(current) ? current : []).map((c) => [c.name, c]))
    await applyJar(session, cookie, scopeByName, urls)
    reasserted = true
  }
  const after = await cdpCookies(session, urls).catch(() => [])
  return sessionFingerprint(after) === target
    ? { ok: true, reasserted }
    : { ok: false, reasserted, error: "领取前账号指纹校验失败，已拒绝点击（避免把奖励领到另一个账号）" }
}

/**
 * Verify-only guard for the plugin's per-account `checkin()` hook. Unlike a
 * batch run, that path is NOT allowed to switch the live client unless the
 * owner opted in via `autoSwitchAccounts`, so it must never re-assert a jar:
 * it simply refuses the click when the client is on another account.
 */
export async function verifyClientAccount(session, cookie, urls = DOUBAO_URLS) {
  const target = sessionFingerprint(cookie)
  if (!target) return { ok: false, error: "凭证里没有会话 Cookie，拒绝点击" }
  const current = await cdpCookies(session, urls).catch(() => [])
  return sessionFingerprint(current) === target
    ? { ok: true }
    : { ok: false, error: "领取前账号指纹校验失败，已拒绝点击（避免把奖励领到另一个账号）" }
}

/**
 * Restore uses the EXACT SAME write path as a switch. The earlier version had
 * its own builder and diverged on scope/flags, which is how a restore could
 * leave a mixed jar even though the forward switch had worked.
 */
async function restoreJar(session, snapshot, activity, urls, waitMs = 1200) {
  if (!snapshot.length) return { ok: false, error: "没有可恢复的快照" }
  const expected = sessionFingerprint(snapshot)
  const header = cookieHeaderOf(snapshot.filter((c) => isIdentityCookie(c.name)))
  const scopeByName = new Map(snapshot.map((c) => [c.name, c]))

  await applyJar(session, header, scopeByName, urls)
  await reload(session, activity, waitMs)
  let after = await cdpCookies(session, urls).catch(() => [])
  let got = sessionFingerprint(after)
  if (got !== expected) {
    // Re-assert after the page's own refresh, then verify the jar directly.
    await applyJar(session, header, scopeByName, urls)
    after = await cdpCookies(session, urls).catch(() => [])
    got = sessionFingerprint(after)
  }
  return { ok: got === expected, expected, got, count: after.length }
}

/**
 * Put the client back on the account it was on before a switch.
 * `snapshot` is the array returned by switchClientAccount / readClientIdentity.
 */
export async function restoreClientAccount({
  port = 9333,
  snapshot,
  connect = connectSession,
  activity = ACTIVITY,
  reloadMs = 1200,
  urls = DOUBAO_URLS,
} = {}) {
  if (!Array.isArray(snapshot) || !snapshot.length) {
    return { ok: false, restored: false, error: "没有可恢复的快照" }
  }
  let session
  try {
    session = await connect({ port, activity })
    const r = await restoreJar(session, snapshot, activity, urls, reloadMs)
    return { ok: r.ok, restored: r.ok, expected: r.expected, got: r.got, count: r.count, ...(r.ok ? {} : { error: "恢复后会话指纹与原账号不一致" }) }
  } catch (e) {
    return { ok: false, restored: false, error: String(e?.message ?? e) }
  } finally {
    try { await session?.close?.() } catch {}
  }
}

/**
 * A non-destructive capability probe: can this client's jar actually be
 * written and rolled back? Used by the CLI before offering a batch check-in.
 */
export async function probeCookieWrite({ port = 9333, connect = connectSession, activity = ACTIVITY } = {}) {
  const name = "__doubao_switch_probe__"
  let session
  try {
    session = await connect({ port, activity })
    const r = await cdpSend(session, "Network.setCookie", { name, value: "ok", url: COOKIE_URL, path: "/", secure: true, httpOnly: true })
    if (r?.success === false) return { ok: false, error: "客户端拒绝写入 Cookie" }
    const urls = ["https://www.doubao.com"]
    const mid = await cdpCookies(session, urls).catch(() => [])
    // Scope matters here too: a bare {name} delete leaves the host-only probe
    // behind (verified live 2026-11-14), which made this probe report false.
    await cdpSend(session, "Network.deleteCookies", { name, url: COOKIE_URL }).catch(() => {})
    await cdpSend(session, "Network.deleteCookies", { name }).catch(() => {})
    const after = await cdpCookies(session, urls).catch(() => [])
    return {
      ok: true,
      written: mid.some((c) => c.name === name),
      removed: !after.some((c) => c.name === name),
    }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) }
  } finally {
    try { await session?.close?.() } catch {}
  }
}
