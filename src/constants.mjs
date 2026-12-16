// 玻尔·科学空间（com.bohrium.scix）官方域名、网关路径与客户端常量。
// 所有出站请求统一使用官方桌面客户端 User-Agent，禁止透传宿主 magpie/<version> 或运行时标识。

export const PROVIDER_ID = "bohrium"
export const PROVIDER_NAME = "玻尔·科学空间"
export const NPM_PACKAGE = "@ai-sdk/openai-compatible"

// 实测 scix.exe 0.11.4 正式环境域名
export const WEB_ORIGIN = "https://www.bohrium.com"
export const PLATFORM_ORIGIN = "https://platform.bohrium.com"
export const PLATFORM_GW_ORIGIN = "https://platform-gateway.dp.tech"
export const AGENT_ORIGIN = "https://agent.bohrium.com"

// Sigma 科学空间 LLM 网关根地址与模型目录标签
export const SIGMA_SCIMASTER_BASE = `${WEB_ORIGIN}/bohrapi/v1/sigma-search/api/v1/scix`
export const SIGMA_LLM_BASE = `${SIGMA_SCIMASTER_BASE}/llm`
export const MODEL_TAG = "shrimp-brain-v2"

// 官方桌面端 User-Agent（与当前 scix.exe 0.11.8 保持一致）
export const OFFICIAL_CLIENT_UA = "SciX/0.11.8"

// 玻尔登录页内嵌品牌 Logo（与 scix 前端模块 30091 一致）
export const INS_LOGO_URL =
  "https://cdn1.deepmd.net/static/img/81dec831%E4%BA%A7%E5%93%81%E5%86%85logo%E6%9B%BF%E6%8D%A2%20%281%29.png"

// Magpie 宿主提前续期窗口：24 小时（host.js 的 leadOf 上限为 24h）
export const REFRESH_LEAD_MS = 24 * 60 * 60 * 1000

// 请求侧主动续期阈值：剩余有效期不足 7 天时顺手无感续期（玻尔 JWT 有效期 90 天，旧令牌续期后不失效）
export const PROACTIVE_REFRESH_MS = 7 * 24 * 60 * 60 * 1000

// 会话透传头（仅进程内关联上下文与缓存，绝不发往上游）
export const SESSION_HEADER = "x-magpie-bohrium-session"

// 插件可配置开关 key（必须符合 Magpie 宿主 OPTION_KEY 规则：/^[a-z0-9_-]{1,40}$/）
export const OPT_INCLUDE_HIDDEN_MODELS = "include_hidden_models"
export const OPT_MAX_MULTIPLIER = "low_multiplier_only"
export const OPT_ADAPT_HARNESS_PROMPT = "adapt_harness_prompt"

// 出站前必须剥离的宿主内部头与跳数头，防止泄露客户端实现细节
export const STRIP_OUTBOUND_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "authorization",
  "cookie",
  "user-agent",
  "x-magpie-work-dir",
  "x-magpie-work-git",
  "x-magpie-fallback",
  "x-magpie-session",
  "x-magpie-subagent",
  "x-magpie-effort",
  "x-magpie-caller-agent",
  "x-magpie-caller-name",
  "x-magpie-caller-via",
  SESSION_HEADER,
])

export class BohriumError extends Error {
  constructor(message, { status = 502, code, signIn, retryAfter, cause } = {}) {
    super(message, cause ? { cause } : undefined)
    this.name = "BohriumError"
    this.status = status
    if (code !== undefined) this.code = code
    if (signIn !== undefined) this.signIn = signIn
    if (retryAfter !== undefined) this.retryAfter = retryAfter
  }
}

/**
 * 构造统一出站请求头，确保 User-Agent 始终为官方客户端标识。
 * 合并经由 Headers 进行（大小写不敏感）：调用方传入的 `accept` / `content-type` 等同名小写键
 * 不会与规范键并存成 "a, b" 的重复值（上游会以 400 unsupported Content-Type 拒绝）。
 */
export function buildUpstreamHeaders(token, extra = {}, { sigmaRuntime = false, accept = "application/json" } = {}) {
  const headers = new Headers()
  // 与对象展开语义一致：后出现的键覆盖先出现的同名（大小写不敏感）键，而不是被合并成 "a, b"
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null) headers.set(key, String(value))
  }
  headers.set("Accept", accept)
  headers.set("User-Agent", OFFICIAL_CLIENT_UA)
  if (sigmaRuntime) headers.set("X-SciX-Runtime", "client")
  if (token) headers.set("Authorization", `Bearer ${token}`)
  return Object.fromEntries(headers.entries())
}
