// 订阅等级、光子余额分桶（支持 Magpie 智能号池切换）与每日光子签到实现。

import {
  claimCarsiDailyPhoton,
  claimClientPhoton,
  fetchAccountInfo,
  fetchIntegralInfo,
  fetchMembershipInfo,
  fetchQuotaInfo,
  fetchWalletInfo,
} from "./api.mjs"
import { maskPhone } from "./auth.mjs"

const clean = (v) => (typeof v === "string" ? v.trim() : "")

/** 将玻尔北京时间日期字符串或数字时间戳解析为 ISO 8601 字符串。 */
export function parseBeijingTime(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1e11 ? value * 1000 : value
    return new Date(ms).toISOString()
  }
  const s = clean(value)
  if (!s) return undefined
  if (/^\d{10,13}$/.test(s)) {
    const num = Number(s)
    const ms = num < 1e11 ? num * 1000 : num
    return new Date(ms).toISOString()
  }
  const normalized = s.replace(" ", "T")
  const withTime = /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? `${normalized}T00:00:00` : normalized
  const withZone = /(?:Z|[+-]\d{2}:\d{2})$/i.test(withTime) ? withTime : `${withTime}+08:00`
  const ms = Date.parse(withZone)
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined
}

function formatCount(n) {
  return Math.max(0, Math.round(Number(n) || 0)).toLocaleString("en-US")
}

/**
 * 将玻尔多源额度响应构建为 Magpie 标准 usage 对象：
 * - 主窗口「总可用光子」直接反映当前剩余光子占比（耗尽时 used=100），驱动 Magpie 号池自动切到有光子的账号；
 * - 会员周期光子、赠送/加油包光子、机构共享光子均标记 `aside: true` 放入折叠明细桶，不干扰主路由判据；
 * - 未返回到期/重置时间的桶绝不伪造时间戳。
 */
export function buildUsagePayload({
  creds,
  quota = {},
  membership = {},
  integral = {},
  account = {},
  wallet = null,
}) {
  const totalPhotons = Math.max(
    0,
    Number(quota?.total ?? integral?.balance ?? 0) || 0,
  )
  const quotaTotal = Math.max(
    0,
    Number(quota?.quotaTotal ?? membership?.photonNumber ?? 0) || 0,
  )
  const quotaAvailable = Math.max(0, Number(quota?.quotaAvailable ?? 0) || 0)
  const extraTotal = Math.max(0, Number(quota?.extraTotal ?? 0) || 0)
  const totalCost = Math.max(0, Number(integral?.totalCost ?? 0) || 0)
  const orgBalance = Math.max(0, Number(integral?.orgBalance ?? 0) || 0)

  const cycleResetAt = parseBeijingTime(quota?.nextResetDate || membership?.nextBenefitDate)
  const extraExpireAt = parseBeijingTime(quota?.extraExpireTime)
  const extraExpireAmount = Math.max(
    0,
    Number(quota?.extraNextExpireAmount || quota?.extraExpire7DayAmount || integral?.dueToExpire || 0) || 0,
  )

  const poolCapacity = Math.max(quotaTotal + extraTotal, totalPhotons + totalCost, totalPhotons)
  const windows = []

  if (poolCapacity > 0) {
    const usedAmount = Math.max(0, poolCapacity - totalPhotons)
    const usedPct = totalPhotons <= 0 ? 100 : Math.min(100, Math.max(0, (usedAmount / poolCapacity) * 100))
    windows.push({
      name: "总可用光子",
      used: usedPct,
      amount: usedAmount,
      limit: poolCapacity,
      unit: "photons",
      display: `${formatCount(usedAmount)} / ${formatCount(poolCapacity)} 光子（剩 ${formatCount(totalPhotons)}）`,
      ...(cycleResetAt ? { resetsAt: cycleResetAt } : {}),
      ...(extraExpireAt && extraExpireAmount > 0
        ? { runsOutAt: extraExpireAt, runsOut: extraExpireAmount }
        : {}),
      ...(totalPhotons > quotaAvailable ? { outlasts: totalPhotons - quotaAvailable } : {}),
    })
  } else {
    windows.push({
      name: "总可用光子",
      used: 100,
      amount: 0,
      limit: 0,
      unit: "photons",
      display: "0 光子（已用尽）",
    })
  }

  // 明细桶 1：会员周期光子
  if (quotaTotal > 0) {
    const cycleUsed = Math.max(0, quotaTotal - Math.min(quotaTotal, quotaAvailable))
    windows.push({
      name: "会员周期光子",
      used: Math.min(100, Math.max(0, (cycleUsed / quotaTotal) * 100)),
      amount: cycleUsed,
      limit: quotaTotal,
      unit: "photons",
      display: `${formatCount(cycleUsed)} / ${formatCount(quotaTotal)} 光子（剩 ${formatCount(quotaAvailable)}）`,
      aside: true,
      ...(cycleResetAt ? { resetsAt: cycleResetAt } : {}),
    })
  }

  // 明细桶 2：赠送/加油包光子
  if (extraTotal > 0) {
    const extraRemaining = Math.max(0, totalPhotons - quotaAvailable)
    const extraUsed = Math.max(0, extraTotal - Math.min(extraTotal, extraRemaining))
    windows.push({
      name: "赠送/加油包光子",
      used: Math.min(100, Math.max(0, (extraUsed / extraTotal) * 100)),
      amount: extraUsed,
      limit: extraTotal,
      unit: "photons",
      display: `${formatCount(extraUsed)} / ${formatCount(extraTotal)} 光子（剩 ${formatCount(extraRemaining)}）`,
      aside: true,
      ...(extraExpireAt ? { runsOutAt: extraExpireAt } : {}),
      ...(extraExpireAmount > 0 ? { runsOut: extraExpireAmount } : {}),
    })
  }

  // 明细桶 3：机构共享光子
  if (orgBalance > 0) {
    windows.push({
      name: "机构共享光子",
      balance: orgBalance,
      unit: "photons",
      display: `${formatCount(orgBalance)} 光子`,
      aside: true,
    })
  }

  const rawLevel = clean(membership?.level)
  const plan = rawLevel
    ? membership?.isFree
      ? `玻尔 ${rawLevel}（赠享）`
      : `玻尔 ${rawLevel}`
    : "玻尔标准版"

  const until = parseBeijingTime(membership?.expireDate)
  const walletMoney = Number(wallet?.moneyBalance ?? wallet?.balance ?? 0) || 0
  const balanceParts = [`${formatCount(totalPhotons)} 光子`]
  if (orgBalance > 0) balanceParts.push(`机构 ${formatCount(orgBalance)} 光子`)
  if (walletMoney > 0) balanceParts.push(`¥${walletMoney.toFixed(2)}`)

  const userLabel =
    clean(account?.userName) ||
    clean(account?.email) ||
    maskPhone(account?.phone) ||
    clean(creds?.userName) ||
    clean(creds?.uid)

  return {
    plan,
    ...(until ? { until } : {}),
    ...(userLabel ? { user: userLabel } : {}),
    balance: balanceParts.join(" · "),
    windows,
    signIn: "kept",
  }
}

/**
 * 查询指定账号的订阅与光子余额。
 * 注意：主配额接口失败绝不静默吞成 0（否则会被号池误判为满额空闲账号置顶），认证过期标 signIn: "expired"。
 */
export async function queryAccountUsage(creds, { fetchImpl = fetch, signal } = {}) {
  const [quota, membership, integral, account, wallet] = await Promise.all([
    fetchQuotaInfo(creds.token, { fetchImpl, signal }),
    fetchMembershipInfo(creds.token, { fetchImpl, signal }).catch((err) => {
      if (err?.signIn === "expired") throw err
      return {}
    }),
    fetchIntegralInfo(creds.token, { fetchImpl, signal }).catch((err) => {
      if (err?.signIn === "expired") throw err
      return {}
    }),
    fetchAccountInfo(creds.token, { fetchImpl, signal }).catch((err) => {
      if (err?.signIn === "expired") throw err
      return {}
    }),
    fetchWalletInfo(creds.token, { fetchImpl, signal }).catch(() => null),
  ])

  return buildUsagePayload({ creds, quota, membership, integral, account, wallet })
}

/**
 * 执行玻尔账号光子签到（auth.checkin）：
 * 1. CARSI 高校登录账号：支持每日 300 光子签到（photonReceive === 1 返回 done，否则调 integral_receive 领取）；
 * 2. 新注册未领客户端福利账号：自动补领 client_register 首次光子福利；
 * 3. 普通非 CARSI 账号且客户端福利已领：如实返回 ineligible 并说明原因，绝不伪造 claimed/done。
 */
export async function performBohriumCheckin(creds, { fetchImpl = fetch, signal } = {}) {
  let account
  let beforeIntegral
  try {
    ;[account, beforeIntegral] = await Promise.all([
      fetchAccountInfo(creds.token, { fetchImpl, signal }),
      fetchIntegralInfo(creds.token, { fetchImpl, signal }),
    ])
  } catch (error) {
    if (error?.signIn === "expired") {
      return { outcome: "failed", message: `玻尔登录已失效：${error.message}` }
    }
    return { outcome: "failed", message: `玻尔签到查询失败：${error?.message ?? String(error)}` }
  }

  const beforeBalance = Number(beforeIntegral?.balance ?? 0) || 0
  const isCarsi = clean(account?.loginSource) === "carsi_oauth"

  if (isCarsi) {
    if (Number(account?.photonReceive) === 1) {
      return {
        outcome: "done",
        message: "CARSI 高校专属每日光子今日已领取",
      }
    }

    let claimRes
    try {
      claimRes = await claimCarsiDailyPhoton(creds.token, { fetchImpl, signal })
    } catch (error) {
      return { outcome: "failed", message: `CARSI 签到请求失败：${error?.message ?? String(error)}` }
    }
    const code = claimRes.body?.code
    const msg = clean(claimRes.body?.error?.msg ?? claimRes.body?.msg ?? claimRes.body?.message)
    if (claimRes.status === 401) {
      return { outcome: "failed", message: msg || "玻尔登录已失效（HTTP 401）" }
    }
    if (claimRes.status < 200 || claimRes.status >= 300) {
      return { outcome: "failed", message: msg || `CARSI 签到失败（HTTP ${claimRes.status}）` }
    }
    if (code !== undefined && code !== 0) {
      if (/已领取|already|重复/i.test(msg)) {
        return { outcome: "done", message: msg || "今日已签到" }
      }
      return { outcome: "failed", message: msg || `CARSI 签到失败（code=${code}）` }
    }

    const afterIntegral = await fetchIntegralInfo(creds.token, { fetchImpl, signal }).catch(() => null)
    const afterBalance = Number(afterIntegral?.balance ?? beforeBalance) || beforeBalance
    const granted = Math.max(0, afterBalance - beforeBalance) || 300
    return {
      outcome: "claimed",
      credit: granted,
      message: `CARSI 每日光子签到成功，到账 ${granted} 光子`,
    }
  }

  // 检查是否存在尚未领取的客户端首次光子福利（幂等接口：仅当实际余额增加时才记为 claimed）
  const clientClaim = await claimClientPhoton(creds.token, { fetchImpl, signal }).catch(() => null)
  if (clientClaim && clientClaim.body?.code === 0) {
    const afterIntegral = await fetchIntegralInfo(creds.token, { fetchImpl, signal }).catch(() => null)
    const afterBalance = Number(afterIntegral?.balance ?? beforeBalance) || beforeBalance
    const delta = Math.max(0, afterBalance - beforeBalance)
    if (delta > 0) {
      return {
        outcome: "claimed",
        credit: delta,
        message: `领取玻尔客户端专属光子福利 +${delta} 光子`,
      }
    }
  }

  return {
    outcome: "ineligible",
    message:
      "当前账号非 CARSI 高校登录（玻尔网页端普适每日 200 光子签到已下线，仅 CARSI 高校登录账号每日可领 300 光子）",
  }
}
