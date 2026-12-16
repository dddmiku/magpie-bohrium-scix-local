// 推理流、原生工具调用与多模态透传引擎（针对 DSH / AGY / Codex / Claude Code 深度适配）。

import { randomUUID } from "node:crypto"
import {
  BohriumError,
  MODEL_TAG,
  PROVIDER_ID,
  SESSION_HEADER,
  SIGMA_LLM_BASE,
  STRIP_OUTBOUND_HEADERS,
  buildUpstreamHeaders,
} from "./constants.mjs"
import { makeTraceparent } from "./api.mjs"
import { lookupModelMeta } from "./models.mjs"

const REASONING_CACHE_TTL_MS = 30 * 60 * 1000
const REASONING_CACHE_LIMIT = 512

// 按「uid + tool_call_id」隔离缓存上一轮助手产出的 reasoning_content，供剥离思维链的客户端在多步工具调用中无缝续接
const reasoningByToolCall = new Map()

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]

const clean = (v) => (typeof v === "string" ? v.trim() : "")

/**
 * 构造官方 0.11.8 客户端要求的 X-SciX-Execution 执行上下文。
 * 每个请求生成全新 UUID，避免上游按执行上下文幂等键返回 409 duplicate_request。
 */
export function buildExecutionHeader({
  sessionId = randomUUID(),
  callId = randomUUID(),
  rootRunId = randomUUID(),
  runId = randomUUID(),
  purpose = "agent",
  scenario = "local_agent",
  question = "",
} = {}) {
  const execution = {
    version: 1,
    storeId: randomUUID(),
    rootSessionId: sessionId,
    sessionId,
    callId,
    purpose,
    recoveryAttempt: 0,
    rootRunId,
    runId,
    sessionCreatedAt: new Date().toISOString(),
    question: String(question ?? "").slice(0, 512),
    scenario,
  }
  return Buffer.from(JSON.stringify(execution), "utf8").toString("base64url")
}

/** 从请求体中提取最后一条用户消息作为执行上下文 question（仅用于上游观测，不改变消息本身）。 */
function lastUserQuestion(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg || clean(msg.role) !== "user") continue
    if (typeof msg.content === "string") return msg.content
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((p) => (typeof p?.text === "string" ? p.text : ""))
        .filter(Boolean)
        .join("\n")
    }
  }
  if (typeof body?.input === "string") return body.input
  return ""
}

function pruneReasoningCache(now = Date.now()) {
  for (const [k, entry] of reasoningByToolCall) {
    if (now - entry.at >= REASONING_CACHE_TTL_MS) reasoningByToolCall.delete(k)
  }
  while (reasoningByToolCall.size > REASONING_CACHE_LIMIT) {
    reasoningByToolCall.delete(reasoningByToolCall.keys().next().value)
  }
}

export function rememberToolReasoning(uid, toolCallIds, reasoningText, now = Date.now()) {
  const scope = clean(uid) || "anon"
  const text = String(reasoningText ?? "")
  if (!text || !Array.isArray(toolCallIds) || !toolCallIds.length) return
  pruneReasoningCache(now)
  for (const rawId of toolCallIds) {
    const id = clean(rawId)
    if (!id) continue
    reasoningByToolCall.set(`${scope}\u0000${id}`, { text, at: now })
  }
}

export function recallToolReasoning(uid, toolCallIds, now = Date.now()) {
  const scope = clean(uid) || "anon"
  if (!Array.isArray(toolCallIds)) return ""
  for (const rawId of toolCallIds) {
    const id = clean(rawId)
    if (!id) continue
    const hit = reasoningByToolCall.get(`${scope}\u0000${id}`)
    if (hit && now - hit.at < REASONING_CACHE_TTL_MS) return hit.text
  }
  return ""
}

/** 解析模型名与可能携带的 @effort / :effort 后缀，并剥离 bohrium/ 前缀。 */
export function parseModelSpec(rawModel) {
  let s = clean(rawModel)
  if (s.startsWith(`${PROVIDER_ID}/`)) s = s.slice(PROVIDER_ID.length + 1)
  let inlineEffort = ""
  const atMatch = s.match(/^(.+?)[@:](none|minimal|low|medium|high|xhigh|max)$/i)
  if (atMatch) {
    s = atMatch[1].trim()
    inlineEffort = atMatch[2].toLowerCase()
  }
  return { modelId: s, inlineEffort }
}

/** 将任意调用方传入的 reasoning_effort 折算到当前模型真实支持的最近档位（平局取更高档）。 */
export function normalizeReasoningEffort(requested, supportedEfforts = []) {
  const ask = clean(requested).toLowerCase()
  if (!ask) return ""
  if (!Array.isArray(supportedEfforts) || supportedEfforts.length === 0) return ask
  const supported = supportedEfforts.map((e) => clean(e).toLowerCase()).filter(Boolean)
  if (supported.includes(ask)) return ask

  const askIdx = EFFORT_ORDER.indexOf(ask)
  if (askIdx < 0) return supported.includes("high") ? "high" : supported[supported.length - 1]

  let best = supported[0]
  let bestDist = Infinity
  let bestIdx = -1
  for (const cand of supported) {
    const idx = EFFORT_ORDER.indexOf(cand)
    if (idx < 0) continue
    const dist = Math.abs(idx - askIdx)
    if (dist < bestDist || (dist === bestDist && idx > bestIdx)) {
      best = cand
      bestDist = dist
      bestIdx = idx
    }
  }
  return best
}

/** 可选的网关侧提示词轻度脱敏：仅在用户显式开启开关时隐去客户端框架自报身份行，不改动路径、工具与业务指令。 */
export function adaptSystemText(text, adaptHarness = false) {
  if (!adaptHarness || typeof text !== "string" || !text) return text
  return text
    .replace(/You are Antigravity,\s*a powerful agentic AI assistant[^\n]*/gi, "You are a helpful AI coding and research assistant.")
    .replace(/You are running inside DeepSeek Harness[^\n]*/gi, "You are a helpful AI coding and research assistant.")
}

/** 归一化单个多模态内容块（兼容 OpenAI image_url、Responses input_image 与 Anthropic/AGY base64 image）。 */
function normalizeContentPart(part, { adaptHarness = false, isSystem = false } = {}) {
  if (typeof part === "string") {
    const t = isSystem ? adaptSystemText(part, adaptHarness) : part
    return { type: "text", text: t }
  }
  if (!part || typeof part !== "object") return null

  if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
    const raw = typeof part.text === "string" ? part.text : ""
    return { type: "text", text: isSystem ? adaptSystemText(raw, adaptHarness) : raw }
  }

  if (part.type === "image_url") {
    const url = typeof part.image_url === "string" ? part.image_url : clean(part.image_url?.url)
    if (!url) return null
    const detail = clean(part.image_url?.detail)
    return {
      type: "image_url",
      image_url: detail ? { url, detail } : { url },
    }
  }

  if (part.type === "input_image") {
    const url = typeof part.image_url === "string" ? part.image_url : clean(part.image_url?.url ?? part.url)
    return url ? { type: "image_url", image_url: { url } } : null
  }

  if (part.type === "image") {
    if (typeof part.url === "string" && part.url.trim()) {
      return { type: "image_url", image_url: { url: part.url.trim() } }
    }
    const src = part.source
    if (src?.type === "base64" && typeof src.data === "string" && src.data.trim()) {
      const mime = clean(src.media_type) || "image/png"
      return { type: "image_url", image_url: { url: `data:${mime};base64,${src.data.trim()}` } }
    }
    if (src?.type === "url" && typeof src.url === "string" && src.url.trim()) {
      return { type: "image_url", image_url: { url: src.url.trim() } }
    }
  }

  // 忽略客户端特有的 thinking / reasoning 块（统一提升到 assistant.reasoning_content 字段）
  if (part.type === "thinking" || part.type === "reasoning" || part.type === "redacted_thinking") {
    return null
  }

  // 剥离 cache_control 等非标准扩展字段后保留未知文本块
  if (typeof part.text === "string") {
    return { type: "text", text: part.text }
  }
  return null
}

function extractThinkingFromParts(content) {
  if (!Array.isArray(content)) return ""
  const chunks = []
  for (const part of content) {
    if (part && typeof part === "object" && (part.type === "thinking" || part.type === "reasoning")) {
      const t = part.thinking ?? part.text ?? ""
      if (typeof t === "string" && t) chunks.push(t)
    }
  }
  return chunks.join("\n")
}

/** 清洗工具定义，移除 Claude/AGY 附加的 cache_control 等非 OpenAI 字段，保留完整 JSON Schema 与 strict。 */
function sanitizeTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const out = []
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue
    if (tool.type === "function" && tool.function && typeof tool.function === "object") {
      const { cache_control: _cc, ...fnRest } = tool.function
      if (!clean(fnRest.name)) continue
      out.push({ type: "function", function: fnRest })
    } else if (clean(tool.name)) {
      const { cache_control: _cc, ...rest } = tool
      out.push({ type: "function", function: rest })
    }
  }
  return out.length > 0 ? out : undefined
}

/**
 * 归一化单轮 Chat Completions 请求体：
 * - 兼容 DSH 连续多条 user / developer 消息与工具批次调用；
 * - 兼容 AGY 数组型 tool content、截图类工具返回图片（自动拆出紧随的 user 视觉消息）、cache_control 字段；
 * - 自动回填多步工具调用缺失的 reasoning_content；
 * - 防止小额 max_tokens（如 provider test 探针）被思维链耗尽导致空文本回复。
 */
export function prepareChatCompletionsBody(
  rawBody,
  { uid = "", headers, adaptHarness = false } = {},
) {
  if (!rawBody || typeof rawBody !== "object") {
    throw new BohriumError("bohrium: 请求体必须为 JSON 对象", { status: 400 })
  }

  const { modelId, inlineEffort } = parseModelSpec(rawBody.model)
  if (!modelId) {
    throw new BohriumError("bohrium: 缺少 model 参数", { status: 400 })
  }

  const meta = lookupModelMeta(uid, modelId)
  const supportedEfforts = meta?.efforts ?? ["low", "high", "max"]
  const hasReasoning = Boolean(meta ? meta.defaultEffort || supportedEfforts.length : true)
  const maxAllowedOut = meta?.maxOutputTokens ?? 128_000

  const headerEffort = (() => {
    try {
      return clean(new Headers(headers).get("x-magpie-effort"))
    } catch {
      return ""
    }
  })()

  const rawEffort =
    clean(rawBody.reasoning_effort) ||
    clean(rawBody.reasoning?.effort) ||
    inlineEffort ||
    headerEffort

  const requestedMax = Number(rawBody.max_tokens ?? rawBody.max_completion_tokens ?? 0)
  const isTinyProbe = Number.isFinite(requestedMax) && requestedMax > 0 && requestedMax <= 64

  let effort = rawEffort ? normalizeReasoningEffort(rawEffort, supportedEfforts) : ""
  if (!effort && hasReasoning && isTinyProbe) {
    effort = normalizeReasoningEffort("low", supportedEfforts)
  }

  let maxTokens = Number.isFinite(requestedMax) && requestedMax > 0 ? Math.trunc(requestedMax) : undefined
  if (maxTokens !== undefined) {
    if (hasReasoning && maxTokens < 512) maxTokens = 512
    if (maxTokens > maxAllowedOut) maxTokens = maxAllowedOut
  }

  const rawMessages = Array.isArray(rawBody.messages) ? rawBody.messages : []
  if (!rawMessages.length) {
    throw new BohriumError("bohrium: messages 不能为空", { status: 400 })
  }

  const messages = []
  const deferredImageParts = []

  const flushDeferredImages = () => {
    if (!deferredImageParts.length) return
    messages.push({
      role: "user",
      content: [
        { type: "text", text: "Attached image(s) returned by the preceding tool call:" },
        ...deferredImageParts.splice(0),
      ],
    })
  }

  for (let i = 0; i < rawMessages.length; i++) {
    const msg = rawMessages[i]
    if (!msg || typeof msg !== "object") continue
    const role = clean(msg.role) || "user"

    // 一旦离开连续的 tool 结果段，把工具返回的图片作为紧邻的 user 多模态消息注入
    if (role !== "tool" && deferredImageParts.length) {
      flushDeferredImages()
    }

    const isSystem = role === "system" || role === "developer"

    if (role === "tool") {
      const toolCallId = clean(msg.tool_call_id ?? msg.toolCallId)
      let textContent = ""
      if (typeof msg.content === "string") {
        textContent = msg.content
      } else if (Array.isArray(msg.content)) {
        const texts = []
        for (const p of msg.content) {
          const norm = normalizeContentPart(p)
          if (!norm) continue
          if (norm.type === "text") texts.push(norm.text)
          else if (norm.type === "image_url") {
            if (meta?.hasImage !== false) deferredImageParts.push(norm)
            texts.push("[tool returned an image]")
          }
        }
        textContent = texts.join("\n")
      } else if (msg.content !== null && msg.content !== undefined) {
        textContent = JSON.stringify(msg.content)
      }
      messages.push({
        role: "tool",
        ...(toolCallId ? { tool_call_id: toolCallId } : {}),
        content: textContent,
      })
      continue
    }

    if (role === "assistant") {
      const inlineThinking = extractThinkingFromParts(msg.content)
      let content = msg.content
      if (typeof content === "string") {
        // 保持原字符串
      } else if (Array.isArray(content)) {
        const textParts = content
          .map((p) => normalizeContentPart(p))
          .filter((p) => p?.type === "text")
          .map((p) => p.text)
        content = textParts.join("")
      } else if (content === undefined || content === null) {
        content = ""
      }

      const outMsg = { role: "assistant", content }
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const normalizedCalls = msg.tool_calls
          .filter((tc) => tc && typeof tc === "object")
          .map((tc, idx) => {
            const fn = tc.function ?? {}
            const rawArgs = fn.arguments
            const argsStr =
              typeof rawArgs === "string"
                ? rawArgs
                : rawArgs !== undefined
                  ? JSON.stringify(rawArgs)
                  : "{}"
            return {
              id: clean(tc.id) || `call_${idx}`,
              type: "function",
              function: {
                name: clean(fn.name),
                arguments: argsStr,
              },
            }
          })
          .filter((tc) => tc.function.name)
        if (normalizedCalls.length > 0) {
          outMsg.tool_calls = normalizedCalls
          const callIds = normalizedCalls.map((c) => c.id)
          const existingReasoning = clean(msg.reasoning_content)
            ? msg.reasoning_content
            : inlineThinking || recallToolReasoning(uid, callIds)
          if (existingReasoning) {
            outMsg.reasoning_content = existingReasoning
          }
        }
      } else if (typeof msg.reasoning_content === "string" && msg.reasoning_content) {
        outMsg.reasoning_content = msg.reasoning_content
      } else if (inlineThinking) {
        outMsg.reasoning_content = inlineThinking
      }

      messages.push(outMsg)
      continue
    }

    // system / developer / user 消息
    let normalizedContent
    if (typeof msg.content === "string") {
      normalizedContent = isSystem ? adaptSystemText(msg.content, adaptHarness) : msg.content
    } else if (Array.isArray(msg.content)) {
      const parts = msg.content
        .map((p) => normalizeContentPart(p, { adaptHarness, isSystem }))
        .filter(Boolean)
      const hasImagePart = parts.some((p) => p.type === "image_url")
      if (!hasImagePart) {
        normalizedContent = parts.map((p) => p.text ?? "").join("\n")
      } else {
        normalizedContent = parts
      }
    } else {
      normalizedContent = String(msg.content ?? "")
    }

    messages.push({
      role: isSystem ? role : "user",
      content: normalizedContent,
      ...(typeof msg.name === "string" && msg.name.trim() ? { name: msg.name.trim() } : {}),
    })
  }

  flushDeferredImages()

  const tools = sanitizeTools(rawBody.tools)
  const {
    max_completion_tokens: _mct,
    reasoning: _reasoningObj,
    prompt_cache_key: _pck,
    store: _store,
    metadata: _metadata,
    ...rest
  } = rawBody

  const prepared = {
    ...rest,
    model: modelId,
    messages,
  }

  if (maxTokens !== undefined) prepared.max_tokens = maxTokens
  else delete prepared.max_tokens

  if (effort) prepared.reasoning_effort = effort
  else delete prepared.reasoning_effort

  if (tools) {
    prepared.tools = tools
    if (rawBody.tool_choice !== undefined) {
      prepared.tool_choice = rawBody.tool_choice
    }
  } else {
    delete prepared.tools
    delete prepared.tool_choice
    delete prepared.parallel_tool_calls
  }

  return { body: prepared, modelId, meta }
}

/** 识别上游是否返回了光子/余额耗尽错误（用于触发 Magpie 多账号池自动切换）。 */
export function isPhotonExhaustedError(status, code, message) {
  if (status === 402) return true
  const s = `${code ?? ""} ${message ?? ""}`
  return /insufficient_balance|insufficient_photon|insufficient_quota|billing_unavailable|quota_exceeded|光子不足|余额不足|额度已用完|额度不足/i.test(
    s,
  )
}

/** 将上游非 2xx JSON 响应映射为符合 Magpie 号池路由语义的标准响应（401 标 expired，光子不足转 429 切号）。 */
export async function translateUpstreamErrorResponse(res) {
  const rawText = await res.text().catch(() => "")
  let parsed = null
  try {
    parsed = rawText ? JSON.parse(rawText) : null
  } catch {
    parsed = null
  }

  const code = parsed?.error?.code ?? parsed?.code
  const msg =
    clean(parsed?.error?.message ?? parsed?.error_message ?? parsed?.msg ?? parsed?.message) ||
    rawText.slice(0, 400) ||
    `Bohrium upstream HTTP ${res.status}`

  if (
    res.status === 401 ||
    code === 401 ||
    code === 2001 ||
    code === 10001 ||
    /unauthenticated|未登录|缺少认证|invalid.*token|token.*invalid|token.*expired/i.test(msg)
  ) {
    return new Response(
      JSON.stringify({
        error: {
          message: `玻尔登录态已过期：${msg}`,
          type: "authentication_error",
          code: code ?? "token_expired",
        },
      }),
      {
        status: 401,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-magpie-sign-in": "expired",
        },
      },
    )
  }

  if (isPhotonExhaustedError(res.status, code, msg)) {
    return new Response(
      JSON.stringify({
        error: {
          message: `当前玻尔账号光子余额不足（${msg}），已通知 Magpie 切换号池其他账号`,
          type: "insufficient_quota",
          code: "insufficient_photon",
        },
      }),
      {
        status: 429,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "retry-after": res.headers.get("retry-after") || "3600",
        },
      },
    )
  }

  const passStatus = [400, 403, 404, 413, 422, 429].includes(res.status) ? res.status : 502
  const headers = { "content-type": "application/json; charset=utf-8" }
  const retryAfter = res.headers.get("retry-after")
  if (retryAfter) headers["retry-after"] = retryAfter

  return new Response(
    JSON.stringify(
      parsed && typeof parsed === "object" && "error" in parsed
        ? parsed
        : { error: { message: msg, type: "bohrium_upstream_error", ...(code ? { code } : {}) } },
    ),
    { status: passStatus, headers },
  )
}

/**
 * 零缓冲旁路监听 SSE 流：原样透传每一块字节以保持最低首字延迟，同时提取 reasoning_content + tool_calls 写入连续性缓存。
 */
function tapChatCompletionStream(upstreamBody, { uid }) {
  if (!upstreamBody) return null
  const decoder = new TextDecoder()
  let buffer = ""
  let reasoningAcc = ""
  const toolCallIds = []

  function processLine(line) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("data:")) return
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === "[DONE]") return
    try {
      const chunk = JSON.parse(payload)
      const delta = chunk?.choices?.[0]?.delta
      if (!delta || typeof delta !== "object") return
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        reasoningAcc += delta.reasoning_content
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          if (typeof tc?.id === "string" && tc.id.trim() && !toolCallIds.includes(tc.id.trim())) {
            toolCallIds.push(tc.id.trim())
          }
        }
      }
    } catch {
      // 忽略分片未对齐的异常行
    }
  }

  const reader = upstreamBody.getReader()
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) {
        if (buffer) processLine(buffer)
        if (reasoningAcc && toolCallIds.length) {
          rememberToolReasoning(uid, toolCallIds, reasoningAcc)
        }
        controller.close()
        return
      }
      buffer += decoder.decode(value, { stream: true })
      let nl = buffer.indexOf("\n")
      while (nl >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        processLine(line)
        nl = buffer.indexOf("\n")
      }
      controller.enqueue(value)
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason)
      } catch {}
    },
  })
}

// 仅允许透传安全的链路追踪头，避免泄露客户端 SDK 头（如 x-api-key、x-stainless-*、anthropic-*、origin、referer）
const FORWARD_HEADER_ALLOWLIST = new Set(["traceparent", "tracestate"])

/** 构造干净的上游转发头（采用白名单策略，彻底隔离宿主与 SDK 识别头，统一注入官方 SciX/0.11.4 标识）。 */
export function buildForwardHeaders(incomingHeaders, token, { isStream = false } = {}) {
  const out = {}
  if (incomingHeaders) {
    const h = new Headers(incomingHeaders)
    h.forEach((value, key) => {
      const lower = key.toLowerCase()
      if (STRIP_OUTBOUND_HEADERS.has(lower) || lower.startsWith("x-magpie-")) return
      if (!FORWARD_HEADER_ALLOWLIST.has(lower)) return
      out[lower] = value
    })
  }
  return buildUpstreamHeaders(
    token,
    { ...out, "Content-Type": "application/json", traceparent: out.traceparent || makeTraceparent() },
    {
      sigmaRuntime: true,
      accept: isStream ? "text/event-stream, application/json" : "application/json",
    },
  )
}

async function parseJsonRequestBody(request) {
  try {
    const body = await request.json()
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new BohriumError("bohrium: 请求体必须为 JSON 对象", { status: 400 })
    }
    return body
  } catch (err) {
    if (err instanceof BohriumError) throw err
    throw new BohriumError(`bohrium: 无效的 JSON 请求体（${err?.message ?? err}）`, { status: 400 })
  }
}

/** 执行一次完整的 Sigma LLM 请求转发（支持 /chat/completions 与 /responses）。 */
export async function forwardSigmaLlmRequest(
  request,
  creds,
  { fetchImpl = fetch, adaptHarness = false, parsedBody = null } = {},
) {
  const url = new URL(request.url)
  const path = url.pathname
  const cacheScope = creds.uid || creds.token.slice(-16)

  if (request.method === "POST" && path.endsWith("/chat/completions")) {
    const rawBody = parsedBody ?? (await parseJsonRequestBody(request))
    const { body: prepared } = prepareChatCompletionsBody(rawBody, {
      uid: cacheScope,
      headers: request.headers,
      adaptHarness,
    })
    const isStream = prepared.stream === true
    const upstreamUrl = new URL(`${SIGMA_LLM_BASE}/chat/completions`)
    upstreamUrl.searchParams.set("tag", MODEL_TAG)
    const upstreamRes = await fetchImpl(upstreamUrl.toString(), {
      method: "POST",
      headers: {
        ...buildForwardHeaders(request.headers, creds.token, { isStream }),
        "X-SciX-Execution": buildExecutionHeader({ question: lastUserQuestion(prepared) }),
      },
      body: JSON.stringify(prepared),
      signal: request.signal,
    })

    if (!upstreamRes.ok) {
      return translateUpstreamErrorResponse(upstreamRes)
    }

    const contentType = (upstreamRes.headers.get("content-type") || "").toLowerCase()
    // 上游偶发以 HTTP 200 返回业务错误包（如 {"code":401,...}）
    if (!isStream || !contentType.includes("text/event-stream")) {
      const text = await upstreamRes.text()
      let json = null
      try {
        json = JSON.parse(text)
      } catch {}
      if (json && typeof json === "object" && json.code && json.code !== 0 && !Array.isArray(json.choices)) {
        return translateUpstreamErrorResponse(
          new Response(text, { status: json.code === 401 ? 401 : 502, headers: upstreamRes.headers }),
        )
      }
      // 非流式下同样记录 assistant tool_calls 的 reasoning_content
      const msg = json?.choices?.[0]?.message
      if (msg?.reasoning_content && Array.isArray(msg?.tool_calls) && msg.tool_calls.length) {
        rememberToolReasoning(
          cacheScope,
          msg.tool_calls.map((c) => c?.id).filter(Boolean),
          msg.reasoning_content,
        )
      }
      return new Response(text, {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      })
    }

    const tapped = tapChatCompletionStream(upstreamRes.body, { uid: cacheScope })
    return new Response(tapped, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      },
    })
  }

  if (request.method === "POST" && path.endsWith("/responses")) {
    const rawBody = parsedBody ?? (await parseJsonRequestBody(request))
    const { modelId, inlineEffort } = parseModelSpec(rawBody?.model)
    const payload = { ...rawBody, ...(modelId ? { model: modelId } : {}) }
    if (inlineEffort && !payload.reasoning) {
      payload.reasoning = { effort: inlineEffort }
    }
    const isStream = payload.stream === true
    const upstreamUrl = new URL(`${SIGMA_LLM_BASE}/responses`)
    upstreamUrl.searchParams.set("tag", MODEL_TAG)
    const upstreamRes = await fetchImpl(upstreamUrl.toString(), {
      method: "POST",
      headers: {
        ...buildForwardHeaders(request.headers, creds.token, { isStream }),
        "X-SciX-Execution": buildExecutionHeader({ question: lastUserQuestion(payload) }),
      },
      body: JSON.stringify(payload),
      signal: request.signal,
    })
    if (!upstreamRes.ok) {
      return translateUpstreamErrorResponse(upstreamRes)
    }
    const contentType = (upstreamRes.headers.get("content-type") || "").toLowerCase()
    if (!isStream || !contentType.includes("text/event-stream")) {
      const text = await upstreamRes.text()
      let json = null
      try {
        json = JSON.parse(text)
      } catch {}
      if (json && typeof json === "object" && json.code && json.code !== 0 && !json.id && !Array.isArray(json.output)) {
        return translateUpstreamErrorResponse(
          new Response(text, { status: json.code === 401 ? 401 : 502, headers: upstreamRes.headers }),
        )
      }
      return new Response(text, {
        status: upstreamRes.status,
        headers: { "content-type": "application/json; charset=utf-8" },
      })
    }
    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      },
    })
  }

  throw new BohriumError(`bohrium: 不支持的请求路径 ${request.method} ${path}`, { status: 404 })
}

export function clearReasoningCache() {
  reasoningByToolCall.clear()
}
