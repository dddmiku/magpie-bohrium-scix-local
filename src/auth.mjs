// 认证凭据解析、JWT 解码、桌面端 .cookies 只读提取与单飞令牌续期。

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  BohriumError,
  PROACTIVE_REFRESH_MS,
  PROVIDER_ID,
  WEB_ORIGIN,
  buildUpstreamHeaders,
} from "./constants.mjs"

const COOKIE_NAMES = ["brmToken", "sso-brmToken", "test-brmToken", "uat-brmToken", "token"]
const JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

// 按账号维度合并并发续期请求，避免重复打上游
const inflightRefreshes = new Map()

const clean = (v) => (typeof v === "string" ? v.trim() : "")

/** 手机号中间四位脱敏，避免账号卡片直接暴露完整手机号。 */
export function maskPhone(phone) {
  const s = clean(phone)
  if (/^\d{11}$/.test(s)) return `${s.slice(0, 3)}****${s.slice(7)}`
  if (s.length >= 7) return `${s.slice(0, 3)}****${s.slice(-2)}`
  return s
}

/** 解码玻尔 RS256 JWT 载荷（不验签，仅提取身份与过期时间）。 */
export function decodeJwtPayload(token) {
  const raw = clean(token)
  if (!JWT_PATTERN.test(raw)) return null
  const parts = raw.split(".")
  try {
    const payloadJson = Buffer.from(parts[1], "base64url").toString("utf8")
    const payload = JSON.parse(payloadJson)
    if (!payload || typeof payload !== "object") return null
    const idObj = payload.identity && typeof payload.identity === "object" ? payload.identity : {}
    const rawUid = idObj.userId ?? idObj.bizUserId ?? payload.userId ?? payload.sub ?? ""
    const rawOrg = idObj.orgId ?? payload.orgId ?? ""
    const expSec = Number(payload.exp)
    const iatSec = Number(payload.orig_iat ?? payload.iat)
    return {
      uid: rawUid !== "" && rawUid !== null && rawUid !== undefined ? String(rawUid) : "",
      orgId: rawOrg !== "" && rawOrg !== null && rawOrg !== undefined ? String(rawOrg) : "",
      env: clean(idObj.env) || "prod",
      userType: clean(idObj.userType),
      expires: Number.isFinite(expSec) && expSec > 0 ? expSec * 1000 : 0,
      issuedAt: Number.isFinite(iatSec) && iatSec > 0 ? iatSec * 1000 : 0,
      payload,
    }
  } catch {
    return null
  }
}

/** 从 Cookie 字符串中按优先级提取玻尔令牌。 */
function tokenFromCookieHeader(header) {
  const pairs = new Map()
  for (const seg of String(header).split(/[;\r\n]+/)) {
    const eq = seg.indexOf("=")
    if (eq <= 0) continue
    const k = seg.slice(0, eq).trim()
    const v = seg.slice(eq + 1).trim().replace(/^"|"$/g, "")
    if (k && v && !pairs.has(k)) pairs.set(k, v)
  }
  for (const name of COOKIE_NAMES) {
    const hit = pairs.get(name)
    if (hit && JWT_PATTERN.test(hit)) return hit
  }
  for (const val of pairs.values()) {
    if (JWT_PATTERN.test(val)) return val
  }
  return ""
}

/**
 * 从多种输入格式中提取纯净 JWT：
 * - 裸 JWT / Bearer 头
 * - 浏览器 Cookie 字符串（brmToken=...; sso-brmToken=...）
 * - 玻尔桌面端 .cookies（reqwest_cookie_store JSON 数组）
 * - 玻尔前端 localStorage（scix-auth:prod）或通用 JSON 凭据对象
 */
export function extractToken(input, { now = Date.now() } = {}) {
  if (!input) return ""
  if (typeof input === "object") {
    for (const k of ["token", "brmToken", "access", "access_token", "key", "refresh"]) {
      if (typeof input[k] === "string") {
        const got = extractToken(input[k], { now })
        if (got) return got
      }
    }
    if (input.state && typeof input.state === "object") {
      const got = extractToken(input.state, { now })
      if (got) return got
    }
    if (input.data && typeof input.data === "object") {
      const got = extractToken(input.data, { now })
      if (got) return got
    }
    return ""
  }

  let s = clean(input)
  if (!s) return ""
  if (/^bearer\s+/i.test(s)) s = s.replace(/^bearer\s+/i, "").trim()
  if (JWT_PATTERN.test(s)) return s

  if (s.startsWith("[") || s.startsWith("{")) {
    try {
      const parsed = JSON.parse(s)
      if (Array.isArray(parsed)) {
        // reqwest_cookie_store 行格式：[{ raw_cookie: "brmToken=...", expires: { AtUtc: "..." } }]
        const candidates = []
        for (const row of parsed) {
          if (!row || typeof row !== "object") continue
          const expStr = row?.expires?.AtUtc
          if (typeof expStr === "string") {
            const expMs = Date.parse(expStr)
            if (Number.isFinite(expMs) && expMs <= now) continue
          }
          let name = ""
          let val = ""
          if (typeof row.raw_cookie === "string") {
            const semi = row.raw_cookie.split(";")[0]
            const eq = semi.indexOf("=")
            if (eq > 0) {
              name = semi.slice(0, eq).trim()
              val = semi.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1")
            }
          } else if (typeof row.name === "string" && typeof row.value === "string") {
            name = row.name.trim()
            val = row.value.trim().replace(/^"(.*)"$/, "$1")
          }
          if (!JWT_PATTERN.test(val)) continue
          const decoded = decodeJwtPayload(val)
          if (decoded?.expires && decoded.expires <= now) continue
          candidates.push({ name, val })
        }
        for (const preferred of COOKIE_NAMES) {
          const hit = candidates.find((c) => c.name === preferred)
          if (hit) return hit.val
        }
        // 已确认为 JSON Cookie 数组：无有效候选时直接返回空串，绝不穿透到正则捞出已过期令牌
        return candidates.length ? candidates[0].val : ""
      } else if (parsed && typeof parsed === "object") {
        return extractToken(parsed, { now })
      }
    } catch {
      // 非 JSON 则继续按 Cookie 键值对提取
    }
  }

  if (s.includes("=")) {
    const fromCookie = tokenFromCookieHeader(s)
    if (fromCookie) return fromCookie
  }

  const inlineMatch = s.match(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/)
  return inlineMatch ? inlineMatch[0] : ""
}

/**
 * 生成兼顾可读性与全局唯一性的账号标识。
 * Magpie 的 host.js 通过 accountId 判别是否为同一账号：附带 (#uid) 可确保同名昵称的多个玻尔账号绝不互相覆盖（防串号）。
 */
export function formatAccountId({ uid, userName, email, phone } = {}) {
  const id = clean(String(uid ?? ""))
  const name = clean(userName)
  const mail = clean(email)
  const masked = maskPhone(phone)
  const label = name || mail || masked
  if (label && id) {
    return label.includes(id) ? label : `${label} (${id})`
  }
  return label || id || "bohrium-user"
}

/** 将宿主传入的 auth 对象归一化为内部凭据结构。 */
export function credsOf(auth) {
  if (!auth || typeof auth !== "object") return null
  const token =
    auth.type === "api"
      ? extractToken(auth.key)
      : extractToken(auth.access || auth.refresh || auth.key)
  if (!token) return null
  const jwt = decodeJwtPayload(token)
  const uid = clean(String(auth.uid ?? auth.metadata?.uid ?? jwt?.uid ?? ""))
  const orgId = clean(String(auth.orgId ?? auth.metadata?.orgId ?? jwt?.orgId ?? ""))
  const storedExp = Number(auth.expires)
  const expires = Number.isFinite(storedExp) && storedExp > 0 ? storedExp : jwt?.expires ?? 0
  const userName = clean(auth.userName ?? auth.metadata?.userName ?? "")
  const loginSource = clean(auth.loginSource ?? auth.metadata?.loginSource ?? "")
  const accountId = clean(auth.accountId) || formatAccountId({ uid, userName })
  return {
    type: auth.type === "api" ? "api" : "oauth",
    token,
    uid,
    orgId,
    expires,
    accountId,
    userName,
    loginSource,
  }
}

/** 定位本机「玻尔·科学空间」客户端的 .cookies 存储路径（跨平台）。 */
export function desktopCookiePaths({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  const override = clean(env?.BOHRIUM_SCIX_COOKIES)
  if (override) return [override]
  const out = []
  if (platform === "win32") {
    const localAppData = clean(env?.LOCALAPPDATA) || path.join(home, "AppData", "Local")
    out.push(path.join(localAppData, "com.bohrium.scix", ".cookies"))
  } else if (platform === "darwin") {
    out.push(path.join(home, "Library", "Application Support", "com.bohrium.scix", ".cookies"))
  } else {
    const xdgData = clean(env?.XDG_DATA_HOME) || path.join(home, ".local", "share")
    out.push(path.join(xdgData, "com.bohrium.scix", ".cookies"))
  }
  return out
}

/** 只读提取本机玻尔·科学空间桌面端当前的登录令牌，绝不修改原文件。 */
export function readDesktopSignIn(options = {}) {
  const candidates = desktopCookiePaths(options)
  const existing = candidates.find((p) => {
    try {
      return fs.statSync(p).isFile()
    } catch {
      return false
    }
  })
  if (!existing) {
    throw new BohriumError(
      `未找到本机「玻尔·科学空间」登录态文件（已检查：${candidates.join(", ")}），请先在客户端登录或使用隔离窗口扫码登录`,
      { status: 404 },
    )
  }
  let raw = ""
  try {
    raw = fs.readFileSync(existing, "utf8")
  } catch (error) {
    throw new BohriumError(`读取玻尔桌面端登录文件失败：${error?.message ?? error}`, { status: 500, cause: error })
  }
  const token = extractToken(raw, options)
  if (!token) {
    throw new BohriumError("本机「玻尔·科学空间」尚未登录或登录 Cookie 已过期，请使用隔离窗口扫码登录", {
      status: 401,
      signIn: "expired",
    })
  }
  const jwt = decodeJwtPayload(token)
  return {
    token,
    cookiePath: existing,
    uid: jwt?.uid ?? "",
    orgId: jwt?.orgId ?? "",
    expires: jwt?.expires ?? 0,
  }
}

// 玻尔认证失效服务端错误码集合
const AUTH_REVOKED_CODES = new Set([401, 403, 2001, 10001, 10401, 140101])

/**
 * 调用 /platform-gateway/v1/account/refresh_token 续期玻尔 JWT（单飞去重）。
 * 实测：玻尔续期签发全新 90 天 RS256 JWT，且不会吊销旧令牌（桌面端共存不互踢）。
 */
export async function refreshTokenOnce(credsOrAuth, { fetchImpl = fetch, signal } = {}) {
  const creds = credsOrAuth?.token ? credsOrAuth : credsOf(credsOrAuth)
  if (!creds?.token) return undefined

  const gateKey = creds.uid || creds.token.slice(-24)
  const running = inflightRefreshes.get(gateKey)
  if (running) return running

  const task = (async () => {
    // 单飞续期使用独立超时信号，避免首个调用方中止请求时连带打断同账号其余并发等待方
    const res = await fetchImpl(`${WEB_ORIGIN}/platform-gateway/v1/account/refresh_token`, {
      method: "POST",
      headers: buildUpstreamHeaders(creds.token, { "Content-Type": "application/json" }),
      body: JSON.stringify({ businessLine: "bohrium", token: creds.token }),
      signal: AbortSignal.timeout(15_000),
    })

    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel?.().catch(() => {})
      throw new BohriumError(`玻尔登录已失效（HTTP ${res.status}），请重新登录`, {
        status: 401,
        signIn: "expired",
      })
    }

    let body = null
    try {
      body = await res.json()
    } catch {
      throw new BohriumError(`玻尔令牌续期响应非 JSON（HTTP ${res.status}）`, { status: 502 })
    }

    const code = Number(body?.code ?? -1)
    const msg = clean(body?.error?.msg ?? body?.msg ?? body?.message ?? "")
    if (AUTH_REVOKED_CODES.has(code) || /unauth|expired|invalid.*token|未登录|过期/i.test(msg)) {
      throw new BohriumError(`玻尔登录已过期（code=${code}${msg ? `: ${msg}` : ""}）`, {
        status: 401,
        code,
        signIn: "expired",
      })
    }

    if (!res.ok || code !== 0 || typeof body?.data?.token !== "string" || !body.data.token.trim()) {
      throw new BohriumError(`玻尔令牌续期暂不可用（HTTP ${res.status}, code=${code}）`, {
        status: 502,
        code,
      })
    }

    const nextToken = body.data.token.trim()
    const jwt = decodeJwtPayload(nextToken)
    const uid = jwt?.uid || creds.uid
    const orgId = jwt?.orgId || creds.orgId
    const expires = jwt?.expires || Date.now() + 89 * 24 * 60 * 60 * 1000
    const accountId = creds.accountId || formatAccountId({ uid, userName: creds.userName })

    return {
      type: "oauth",
      access: nextToken,
      refresh: nextToken,
      expires,
      accountId,
      uid,
      ...(orgId ? { orgId } : {}),
      ...(creds.userName ? { userName: creds.userName } : {}),
      ...(creds.loginSource ? { loginSource: creds.loginSource } : {}),
    }
  })().finally(() => {
    inflightRefreshes.delete(gateKey)
  })

  inflightRefreshes.set(gateKey, task)
  return task
}

/** 按 OpenCode SDK 规范 `{ path: { id }, body }` 将续期后的凭据写回宿主。 */
export async function saveRenewedAuth(client, providerId = PROVIDER_ID, nextAuth) {
  if (!client?.auth?.set || !nextAuth) return false
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 80 * attempt))
    try {
      await client.auth.set({ path: { id: providerId }, body: nextAuth })
      return true
    } catch {
      // 重试写回
    }
  }
  return false
}

/**
 * 请求前确保账号凭据处于健康窗口内：
 * - 若已过期，立即同步续期；
 * - 若剩余不足 7 天，主动续期并持久化；网络抖动时只要原令牌未过期则平滑回退原令牌。
 */
export async function ensureFreshCreds(
  getAuth,
  { client, providerId = PROVIDER_ID, fetchImpl = fetch, now = Date.now(), signal } = {},
) {
  const auth = await getAuth()
  const creds = credsOf(auth)
  if (!creds) {
    throw new BohriumError("bohrium: 账号未登录或凭据为空", { status: 401, signIn: "expired" })
  }
  if (!creds.expires) return creds

  const remaining = creds.expires - now
  if (remaining > PROACTIVE_REFRESH_MS) return creds

  try {
    const renewed = await refreshTokenOnce(creds, { fetchImpl, signal })
    if (renewed) {
      await saveRenewedAuth(client, providerId, { ...auth, ...renewed, type: "oauth" }).catch(() => {})
      return credsOf({ ...auth, ...renewed }) ?? creds
    }
  } catch (error) {
    if (error?.signIn === "expired" || remaining <= 0) throw error
    // 原令牌尚未真正过期，临时网络错误不阻断当前请求
  }
  return creds
}
