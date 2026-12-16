// 玻尔·科学空间上游 HTTP 接口封装：身份核验、模型目录、权限预检、光子/会员/钱包查询与签到领取。

import crypto from "node:crypto"
import {
  BohriumError,
  MODEL_TAG,
  PLATFORM_GW_ORIGIN,
  SIGMA_LLM_BASE,
  WEB_ORIGIN,
  buildUpstreamHeaders,
} from "./constants.mjs"
import { decodeJwtPayload, extractToken, formatAccountId, refreshTokenOnce } from "./auth.mjs"

const clean = (v) => (typeof v === "string" ? v.trim() : "")

/** 生成符合 W3C Trace Context 规范的 traceparent 头（与 scix.exe preflight 一致）。 */
export function makeTraceparent() {
  const traceId = crypto.randomUUID().replace(/-/g, "")
  const spanId = crypto.randomBytes(8).toString("hex")
  return `00-${traceId}-${spanId}-01`
}

async function readJson(res, label) {
  const text = await res.text()
  if (!text.trim()) {
    if (res.status === 401) {
      throw new BohriumError(`${label}: 登录已失效（HTTP 401）`, { status: 401, signIn: "expired" })
    }
    if (res.status === 403) {
      throw new BohriumError(`${label}: 无访问权限（HTTP 403）`, { status: 403 })
    }
    throw new BohriumError(`${label}: 空响应（HTTP ${res.status}）`, { status: res.status || 502 })
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new BohriumError(`${label}: 非 JSON 响应（HTTP ${res.status}）`, { status: 502 })
  }
}

function checkBohriumEnvelope(body, resStatus, label) {
  const code = body?.code
  const errMsg = clean(
    body?.error?.message ?? body?.error?.msg ?? body?.error_message ?? body?.msg ?? body?.message ?? "",
  )
  if (
    resStatus === 401 ||
    code === 401 ||
    code === 2001 ||
    code === 10001 ||
    /unauthenticated|未登录|缺少认证|token.*expired|invalid.*token/i.test(errMsg)
  ) {
    throw new BohriumError(`${label}: 登录已过期（${errMsg || `HTTP ${resStatus}`}）`, {
      status: 401,
      code,
      signIn: "expired",
    })
  }
  if (resStatus === 403 || code === 403) {
    throw new BohriumError(`${label}: 无访问权限（${errMsg || "403"}）`, { status: 403, code })
  }
  if (resStatus === 429) {
    throw new BohriumError(`${label}: 请求过于频繁（${errMsg || "429"}）`, { status: 429, code })
  }
  if (resStatus < 200 || resStatus >= 300) {
    throw new BohriumError(`${label}: 上游返回 HTTP ${resStatus}${errMsg ? `（${errMsg}）` : ""}`, {
      status: resStatus,
      code,
    })
  }
  if (code !== undefined && code !== 0) {
    throw new BohriumError(`${label}: 业务错误 code=${code}${errMsg ? `（${errMsg}）` : ""}`, {
      status: 502,
      code,
    })
  }
  return body
}

/** 查询账号基本信息（userId、userName、phone、email、loginSource、photonReceive）。 */
export async function fetchAccountInfo(token, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${WEB_ORIGIN}/bohrapi/v1/account/info`, {
    method: "GET",
    headers: buildUpstreamHeaders(token),
    signal: signal ?? AbortSignal.timeout(15_000),
  })
  const body = await readJson(res, "account/info")
  checkBohriumEnvelope(body, res.status, "account/info")
  return body?.data ?? {}
}

/** 查询玻尔会员订阅等级与到期时间（Plus / Pro / Free）。 */
export async function fetchMembershipInfo(token, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${WEB_ORIGIN}/platform-gateway/v1/membership/info`, {
    method: "GET",
    headers: buildUpstreamHeaders(token),
    signal: signal ?? AbortSignal.timeout(15_000),
  })
  const body = await readJson(res, "membership/info")
  checkBohriumEnvelope(body, res.status, "membership/info")
  return body?.data ?? {}
}

/** 查询光子权益分桶（会员周期光子 quotaAvailable/quotaTotal + 额外赠送/充值光子 extraTotal + 总可用 total）。 */
export async function fetchQuotaInfo(token, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${WEB_ORIGIN}/platform-gateway/v1/benefits/quota/info`, {
    method: "GET",
    headers: buildUpstreamHeaders(token),
    signal: signal ?? AbortSignal.timeout(15_000),
  })
  const body = await readJson(res, "benefits/quota/info")
  checkBohriumEnvelope(body, res.status, "benefits/quota/info")
  return body?.data ?? {}
}

/** 查询光子积分账本（个人余额 balance、机构余额 orgBalance、累计消耗 totalCost、即将过期 dueToExpire）。 */
export async function fetchIntegralInfo(token, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${WEB_ORIGIN}/bohrapi/v1/account/user/integral`, {
    method: "GET",
    headers: buildUpstreamHeaders(token),
    signal: signal ?? AbortSignal.timeout(15_000),
  })
  const body = await readJson(res, "account/user/integral")
  checkBohriumEnvelope(body, res.status, "account/user/integral")
  return body?.data ?? {}
}

/** 查询现金/代金券钱包信息（可选补充展示，失败不阻断光子主额度）。 */
export async function fetchWalletInfo(token, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${WEB_ORIGIN}/brm/v1/wallet/info`, {
    method: "GET",
    headers: buildUpstreamHeaders(token),
    signal: signal ?? AbortSignal.timeout(10_000),
  })
  const body = await readJson(res, "wallet/info")
  checkBohriumEnvelope(body, res.status, "wallet/info")
  return body?.data ?? {}
}

/** 实时拉取 Sigma 科学空间模型目录（shrimp-brain-v2）。 */
export async function fetchSigmaCatalog(token, { fetchImpl = fetch, signal, tag = MODEL_TAG } = {}) {
  const url = new URL(`${SIGMA_LLM_BASE}/models`)
  url.searchParams.set("tag", tag)
  const res = await fetchImpl(url.toString(), {
    method: "GET",
    headers: buildUpstreamHeaders(token, {}, { sigmaRuntime: true }),
    signal: signal ?? AbortSignal.timeout(15_000),
  })
  const body = await readJson(res, "sigma/llm/models")
  if (res.status === 401 || body?.code === 401) {
    throw new BohriumError("Sigma 模型目录认证已过期", { status: 401, signIn: "expired" })
  }
  if (!res.ok || !Array.isArray(body?.data)) {
    const msg = clean(body?.error?.message ?? body?.message ?? "")
    throw new BohriumError(`Sigma 模型目录不可用（HTTP ${res.status}${msg ? `: ${msg}` : ""}）`, {
      status: res.status || 502,
    })
  }
  return body
}

/**
 * 调用 /llm/billing/preflight 校验当前账号对指定模型的真实调用权限。
 * 返回：{ allowed: boolean, reason?: string, transient?: boolean }
 */
export async function preflightModelPermission(token, modelId, { fetchImpl = fetch, signal } = {}) {
  let res
  try {
    res = await fetchImpl(`${SIGMA_LLM_BASE}/billing/preflight`, {
      method: "POST",
      headers: buildUpstreamHeaders(
        token,
        {
          "Content-Type": "application/json",
          traceparent: makeTraceparent(),
        },
        { sigmaRuntime: true },
      ),
      body: JSON.stringify({ model: modelId }),
      signal: signal ?? AbortSignal.timeout(10_000),
    })
  } catch (error) {
    if (signal?.aborted) throw error
    // 单个模型的瞬时网络抖动或超时不误杀全量目录加载
    return { allowed: true, transient: true, reason: error?.message ?? String(error) }
  }

  if (res.status === 401) {
    await res.body?.cancel?.().catch(() => {})
    throw new BohriumError("Sigma 权限预检发现登录已过期", { status: 401, signIn: "expired" })
  }
  if (res.status === 403 || res.status === 404 || res.status === 400) {
    await res.body?.cancel?.().catch(() => {})
    return { allowed: false, status: res.status }
  }
  if (res.status >= 500 || res.status === 429) {
    await res.body?.cancel?.().catch(() => {})
    // 服务端瞬时故障或限流不误杀模型可见性
    return { allowed: true, transient: true, status: res.status }
  }
  const body = await readJson(res, `preflight(${modelId})`)
  if (body?.code === 401) {
    throw new BohriumError("Sigma 权限预检发现登录已过期", { status: 401, signIn: "expired" })
  }
  if (body?.allowed === false) {
    return { allowed: false, status: res.status }
  }
  return { allowed: Boolean(body?.allowed ?? true), status: res.status }
}

/** CARSI / 高校机构登录回调的临时授权码换取玻尔 JWT。 */
export async function exchangeTempCode(tempCode, { fetchImpl = fetch, signal } = {}) {
  const code = clean(tempCode)
  if (!code) throw new BohriumError("缺少授权回调码 temp_code", { status: 400 })
  const res = await fetchImpl(`${PLATFORM_GW_ORIGIN}/platform-gateway/v1/account/exchange_temp_code`, {
    method: "POST",
    headers: buildUpstreamHeaders("", {
      "Content-Type": "application/json",
      "X-Bohrium-Platform": "web",
    }),
    body: JSON.stringify({ code, tempCode: code, temp_code: code, businessLine: "bohrium" }),
    signal: signal ?? AbortSignal.timeout(15_000),
  })
  const body = await readJson(res, "exchange_temp_code")
  checkBohriumEnvelope(body, res.status, "exchange_temp_code")
  const token = extractToken(body?.data ?? body)
  if (!token) {
    throw new BohriumError("exchange_temp_code 未返回有效令牌", { status: 502 })
  }
  return token
}

/** 领取桌面客户端注册光子福利（client_register，幂等）。 */
export async function claimClientPhoton(token, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${PLATFORM_GW_ORIGIN}/platform-gateway/v1/membership/receive_photon`, {
    method: "POST",
    headers: buildUpstreamHeaders(token, {
      "Content-Type": "application/json",
      "X-Bohrium-Platform": "web",
    }),
    body: JSON.stringify({ eventSubject: "client_register" }),
    signal: signal ?? AbortSignal.timeout(12_000),
  })
  const body = await readJson(res, "membership/receive_photon")
  return { status: res.status, body }
}

/** 领取 CARSI 高校账号每日专属 300 光子签到奖励。 */
export async function claimCarsiDailyPhoton(token, { fetchImpl = fetch, signal } = {}) {
  const url = new URL(`${WEB_ORIGIN}/bohrapi/v1/account/user/integral_receive`)
  url.searchParams.set("eventSubject", "carsiLogin")
  const res = await fetchImpl(url.toString(), {
    method: "GET",
    headers: buildUpstreamHeaders(token),
    signal: signal ?? AbortSignal.timeout(12_000),
  })
  const body = await readJson(res, "account/user/integral_receive")
  return { status: res.status, body }
}

/**
 * 验证令牌有效性并组装 Magpie OAuth 登录成功载荷：
 * 1. 提取令牌并尝试续期拿到全新 90 天有效期（续期暂不可用时保留原有效令牌）；
 * 2. 拉取 /bohrapi/v1/account/info 核验身份并生成防串号唯一 accountId；
 * 3. 顺手幂等触发一次客户端光子福利领取（不影响登录主流程）。
 */
export async function verifyAndBuildAccount(
  rawInput,
  { fetchImpl = fetch, signal, source = "isolated-web", renew = true } = {},
) {
  let token = extractToken(rawInput)
  if (!token) {
    throw new BohriumError("未检测到有效的玻尔 brmToken（需要 RS256 JWT 或包含 brmToken 的 Cookie/JSON）", {
      status: 400,
    })
  }

  let jwt = decodeJwtPayload(token)
  if (renew) {
    try {
      const refreshed = await refreshTokenOnce({ token, uid: jwt?.uid ?? "", orgId: jwt?.orgId ?? "" }, { fetchImpl, signal })
      if (refreshed?.access) {
        token = refreshed.access
        jwt = decodeJwtPayload(token) ?? jwt
      }
    } catch (error) {
      if (error?.signIn === "expired") throw error
      // 续期端点偶发抖动时继续用原 token 验证 account/info
    }
  }

  const profile = await fetchAccountInfo(token, { fetchImpl, signal })
  const uid = String(profile?.userId ?? jwt?.uid ?? "").trim()
  if (!uid) {
    throw new BohriumError("无法从玻尔账号信息中确认 userId", { status: 502 })
  }
  const orgId = String(profile?.orgId ?? jwt?.orgId ?? "").trim()
  const userName = clean(profile?.userName ?? profile?.userNameEn ?? "")
  const email = clean(profile?.email ?? "")
  const phone = clean(profile?.phone ?? "")
  const loginSource = clean(profile?.loginSource ?? "")
  const accountId = formatAccountId({ uid, userName, email, phone })
  const expires = jwt?.expires || Date.now() + 89 * 24 * 60 * 60 * 1000

  // 最佳努力激活客户端光子福利，失败静默忽略
  await claimClientPhoton(token, { fetchImpl, signal }).catch(() => {})

  return {
    type: "success",
    access: token,
    refresh: token,
    expires,
    accountId,
    uid,
    ...(orgId ? { orgId } : {}),
    ...(userName ? { userName } : {}),
    ...(loginSource ? { loginSource } : {}),
    metadata: {
      uid,
      orgId,
      userName,
      loginSource,
      source,
    },
  }
}
