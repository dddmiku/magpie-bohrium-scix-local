// 模型目录构建：静态引导目录、Sigma 实时拉取、billing/preflight 无权限过滤、光子倍率与真实多模态/推理能力标注。

import { NPM_PACKAGE, SIGMA_LLM_BASE } from "./constants.mjs"
import { fetchSigmaCatalog, preflightModelPermission } from "./api.mjs"

const CATALOG_TTL_MS = 10 * 60 * 1000
const CATALOG_CACHE_LIMIT = 64

// 按账号 uid 缓存已通过权限预检的模型目录与模型元信息（严格按账号隔离，绝不跨账号混用）
const accountCatalogCache = new Map()
const modelMetaByAccount = new Map()
const inflightCatalog = new Map()
const PREFLIGHT_CONCURRENCY = 4

const clean = (v) => (typeof v === "string" ? v.trim() : "")

// 未登录前的静态引导模型目录（与 scix 0.11.4 实测线上可见模型一一对应）
export const BOOTSTRAP_MODELS = [
  {
    id: "dsflash-high",
    name: "DeepSeek-V4.1-Flash",
    api: "chat_completions",
    context_window: 1_000_000,
    max_output_tokens: 384_000,
    input: ["text"],
    reasoning_effort: "high",
    reasoning_efforts: ["low", "high", "max"],
    presentation: {
      visible: true,
      sortOrder: 10,
      usageMultiplier: 0.3,
      name: "DeepSeek-V4.1-Flash",
      description: "适合快速处理日常问答、文献摘要、信息提炼及轻量级代码任务，响应迅速。",
    },
  },
  {
    id: "dspro-high",
    name: "DeepSeek-V4-Pro",
    api: "chat_completions",
    context_window: 1_000_000,
    max_output_tokens: 384_000,
    input: ["text"],
    reasoning_effort: "high",
    reasoning_efforts: ["low", "high", "max"],
    presentation: {
      visible: true,
      default: true,
      sortOrder: 20,
      usageMultiplier: 1,
      name: "DeepSeek-V4-Pro",
      description: "平衡速度与效果，适合多数文献检索、阅读、分析和写作任务。",
    },
  },
  {
    id: "kimi-k3",
    name: "Kimi-K3",
    api: "chat_completions",
    context_window: 1_050_000,
    max_output_tokens: 128_000,
    input: ["text", "image"],
    reasoning_effort: "high",
    reasoning_efforts: ["low", "high", "max"],
    presentation: {
      visible: true,
      sortOrder: 30,
      usageMultiplier: 2,
      name: "Kimi-K3",
      description: "支持多模态识图与深度推理拆解，适合复杂科研与多步任务。",
    },
  },
  {
    id: "kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    api: "chat_completions",
    context_window: 1_000_000,
    max_output_tokens: 128_000,
    input: ["text", "image"],
    reasoning_effort: "high",
    reasoning_efforts: ["low", "high", "max"],
    presentation: {
      visible: true,
      sortOrder: 31,
      usageMultiplier: 2,
      name: "Kimi K3.1 Pro",
      description: "支持多模态识图，复杂任务执行与事实准确性进一步提升。",
    },
  },
]

function pruneMap(map, maxEntries = CATALOG_CACHE_LIMIT) {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    map.delete(oldest)
  }
}

/** 格式化光子倍率数值（如 0.3 -> "0.3"，1 -> "1"，2 -> "2"）。 */
export function formatMultiplier(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return ""
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")
}

/** 提取模型的光子倍率（兼容 presentation.usageMultiplier 与顶层 usageMultiplier）。 */
export function multiplierOf(raw) {
  const m = raw?.presentation?.usageMultiplier ?? raw?.usageMultiplier
  return typeof m === "number" && Number.isFinite(m) && m >= 0 ? m : undefined
}

/** 提取模型支持的推理强度档位列表。 */
export function effortsOf(raw) {
  if (!Array.isArray(raw?.reasoning_efforts)) return []
  const out = []
  for (const item of raw.reasoning_efforts) {
    const s = clean(item)
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/**
 * 将单条 Sigma 目录项转换为 Magpie / OpenCode 标准模型描述：
 * - 光子倍率同时写入 `rate`（Magpie 原生倍率字段）与 `tag`（光子徽章提示）；
 * - 多模态模型如实声明 `input.image: true` 直传图片，纯文本模型声明 `input.image: false` 触发 Magpie 全局 Vision 兜底。
 */
export function toMagpieModel(raw, { baseUrl = SIGMA_LLM_BASE } = {}) {
  const id = clean(raw?.id)
  if (!id) return null
  const displayName = clean(raw?.presentation?.name) || clean(raw?.name) || id
  const context = Number.isInteger(raw?.context_window) && raw.context_window > 0 ? raw.context_window : 128_000
  const output = Number.isInteger(raw?.max_output_tokens) && raw.max_output_tokens > 0 ? raw.max_output_tokens : 64_000

  const inputs = Array.isArray(raw?.input) ? raw.input.map((x) => clean(x)).filter(Boolean) : ["text"]
  const hasImage = inputs.includes("image")
  const efforts = effortsOf(raw)
  const hasReasoning = Boolean(clean(raw?.reasoning_effort) || efforts.length > 0)
  const multiplier = multiplierOf(raw)
  const isFree = multiplier === 0
  const multStr = multiplier !== undefined ? formatMultiplier(multiplier) : ""
  const tag = isFree ? "免费 0 光子" : multStr ? `${multStr}x 光子` : hasImage ? "多模态" : ""

  const variants = efforts.length
    ? Object.fromEntries(efforts.map((level) => [level, { reasoningEffort: level }]))
    : undefined

  return {
    id,
    name: displayName,
    api: {
      id,
      url: baseUrl,
      npm: NPM_PACKAGE,
    },
    status: "active",
    tool_call: true,
    reasoning: hasReasoning,
    attachment: hasImage,
    modalities: {
      input: hasImage ? ["text", "image"] : ["text"],
      output: ["text"],
    },
    capabilities: {
      temperature: raw?.temperature ?? true,
      reasoning: hasReasoning,
      attachment: hasImage,
      toolcall: true,
      input: {
        text: true,
        image: hasImage,
        audio: false,
        video: false,
        pdf: false,
      },
      output: {
        text: true,
        image: false,
        audio: false,
        video: false,
        pdf: false,
      },
      interleaved: hasReasoning,
    },
    limit: {
      context,
      output,
    },
    cost: {
      input: 0,
      output: 0,
      cache: { read: 0, write: 0 },
    },
    free: isFree,
    ...(multiplier !== undefined && multiplier > 0 ? { rate: multiplier } : {}),
    ...(tag ? { tag } : {}),
    ...(variants ? { variants } : {}),
  }
}

/** 生成静态兜底模型映射表。 */
export function buildBootstrapRows(baseUrl = SIGMA_LLM_BASE) {
  const out = {}
  for (const item of BOOTSTRAP_MODELS) {
    const row = toMagpieModel(item, { baseUrl })
    if (row) out[row.id] = row
  }
  return out
}

function buildMetaRecord(raw) {
  const id = clean(raw?.id)
  if (!id) return null
  const inputs = Array.isArray(raw?.input) ? raw.input.map((x) => clean(x)).filter(Boolean) : ["text"]
  return {
    id,
    api: clean(raw?.api) || "chat_completions",
    hasImage: inputs.includes("image"),
    contextWindow: Number(raw?.context_window) || 128_000,
    maxOutputTokens: Number(raw?.max_output_tokens) || 64_000,
    defaultEffort: clean(raw?.reasoning_effort) || "",
    efforts: effortsOf(raw),
    multiplier: multiplierOf(raw),
  }
}

// 默认静态元信息表（未拉取过目录时供 chat.mjs 兜底读取）
const defaultMetaMap = new Map(
  BOOTSTRAP_MODELS.map((m) => {
    const rec = buildMetaRecord(m)
    return [rec.id, rec]
  }),
)

/** 查询某个账号下指定模型的真实能力元信息（推理档位、多模态、最大输出、端点类型）。 */
export function lookupModelMeta(uid, modelId) {
  const id = clean(modelId)
  if (!id) return null
  const scoped = uid ? modelMetaByAccount.get(String(uid)) : null
  return scoped?.get(id) ?? defaultMetaMap.get(id) ?? null
}

/** 过滤原始目录项（剔除禁用、不支持的 API、默认隐藏的内部辅助模型及高倍率模型）。 */
export function filterCatalogCandidates(
  items,
  { includeHidden = false, lowMultiplierOnly = false } = {},
) {
  const list = Array.isArray(items) ? items : []
  return list
    .filter((item) => {
      if (!item || typeof item !== "object") return false
      const id = clean(item.id)
      if (!id) return false
      if (item.disabled === true) return false
      const api = clean(item.api)
      if (api && api !== "chat_completions" && api !== "responses") return false
      if (!includeHidden) {
        if (item.hidden === true) return false
        if (item.presentation && item.presentation.visible === false) return false
      }
      if (lowMultiplierOnly) {
        const mult = multiplierOf(item)
        if (mult === undefined || mult > 1) return false
      }
      return true
    })
    .sort((a, b) => {
      const orderA = Number.isFinite(a?.presentation?.sortOrder) ? a.presentation.sortOrder : 999
      const orderB = Number.isFinite(b?.presentation?.sortOrder) ? b.presentation.sortOrder : 999
      return orderA - orderB
    })
}

/**
 * 为指定玻尔账号实时拉取模型目录，并通过 /llm/billing/preflight 逐个剔除无权限项。
 */
export async function loadAuthorizedModels(
  creds,
  {
    fetchImpl = fetch,
    signal,
    refresh = false,
    includeHidden = false,
    lowMultiplierOnly = false,
    baseUrl = SIGMA_LLM_BASE,
    now = Date.now(),
  } = {},
) {
  const cacheKey = `${creds.uid || creds.token.slice(-16)}|h=${includeHidden ? 1 : 0}|l=${lowMultiplierOnly ? 1 : 0}`
  if (!refresh) {
    const hit = accountCatalogCache.get(cacheKey)
    if (hit && now - hit.at < CATALOG_TTL_MS) {
      return hit.rows
    }
    const pending = inflightCatalog.get(cacheKey)
    if (pending) return pending
  }

  const run = (async () => {
    const catalog = await fetchSigmaCatalog(creds.token, { fetchImpl, signal })
    const allItems = Array.isArray(catalog?.data) ? catalog.data : []

    // 记录该账号下全量模型的真实参数元信息（含标准/读图等别名路由）
    const metaMap = new Map(defaultMetaMap)
    for (const item of allItems) {
      const rec = buildMetaRecord(item)
      if (rec) metaMap.set(rec.id, rec)
    }
    if (creds.uid) {
      pruneMap(modelMetaByAccount)
      modelMetaByAccount.set(String(creds.uid), metaMap)
    }

    const candidates = filterCatalogCandidates(allItems, { includeHidden, lowMultiplierOnly })
    if (!candidates.length) return {}

    // 限流并发执行权限预检，过滤 allowed === false 或 403/404 的无权限模型
    const checks = new Array(candidates.length)
    let cursor = 0
    const workerCount = Math.min(PREFLIGHT_CONCURRENCY, candidates.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (true) {
          const idx = cursor++
          if (idx >= candidates.length) return
          const item = candidates[idx]
          const id = clean(item.id)
          const verdict = await preflightModelPermission(creds.token, id, { fetchImpl, signal })
          checks[idx] = { item, allowed: verdict.allowed }
        }
      }),
    )

    const rows = {}
    for (const entry of checks) {
      if (!entry?.allowed) continue
      const row = toMagpieModel(entry.item, { baseUrl })
      if (row) rows[row.id] = row
    }

    if (Object.keys(rows).length > 0) {
      pruneMap(accountCatalogCache)
      accountCatalogCache.set(cacheKey, { at: now, rows })
    }
    return rows
  })().finally(() => {
    if (inflightCatalog.get(cacheKey) === run) {
      inflightCatalog.delete(cacheKey)
    }
  })

  if (!refresh) inflightCatalog.set(cacheKey, run)
  return run
}

export function clearModelCaches() {
  accountCatalogCache.clear()
  modelMetaByAccount.clear()
  inflightCatalog.clear()
}
