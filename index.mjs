// 玻尔·科学空间（com.bohrium.scix）Magpie / OpenCode 插件主模块。
//
// 核心能力：
// 1. 隔离窗口扫码/网页登录（微信扫码、手机验证码、邮箱、CARSI 高校、企业版），独立临时目录防多账号串号；
//    同时支持一键只读导入本机「玻尔·科学空间」客户端登录态、粘贴 brmToken 及文件批量导入，90 天令牌自动无感续期。
// 2. 实时拉取 Sigma（shrimp-brain-v2）模型目录，并发执行 /llm/billing/preflight 剔除无权限模型，
//    如实标注光子倍率（rate / tag）与推理档位（variants）、多模态能力（modalities / capabilities）。
// 3. 原生透传工具调用（含 strict schema、并行工具调用）与推理流（reasoning_content），深度兼容 DSH / AGY：
//    多模态模型（如 Kimi-K3 / Kimi K3.1 Pro）直传图片，纯文本模型（如 DeepSeek-V4 系列）声明纯文本输入以走 Magpie 全局 Vision 兜底。
// 4. 接入订阅等级、光子分桶余额（驱动号池切换，耗尽返回 429 自动切号）及 CARSI 每日 300 光子签到（auth.checkin）。

import {
  BohriumError,
  NPM_PACKAGE,
  OPT_ADAPT_HARNESS_PROMPT,
  OPT_INCLUDE_HIDDEN_MODELS,
  OPT_MAX_MULTIPLIER,
  PROVIDER_ID,
  PROVIDER_NAME,
  REFRESH_LEAD_MS,
  SESSION_HEADER,
  SIGMA_LLM_BASE,
} from "./src/constants.mjs"
import {
  credsOf,
  ensureFreshCreds,
  readDesktopSignIn,
  refreshTokenOnce,
} from "./src/auth.mjs"
import { verifyAndBuildAccount } from "./src/api.mjs"
import { beginIsolatedOAuth, launchIsolatedLogin } from "./src/isolated-login.mjs"
import {
  buildBootstrapRows,
  clearModelCaches,
  loadAuthorizedModels,
  lookupModelMeta,
} from "./src/models.mjs"
import {
  clearReasoningCache,
  forwardSigmaLlmRequest,
  parseModelSpec,
} from "./src/chat.mjs"
import { performBohriumCheckin, queryAccountUsage } from "./src/usage.mjs"

function readPluginOption(key, overrideOptions) {
  if (overrideOptions && key in overrideOptions) {
    return overrideOptions[key] === true
  }
  try {
    return globalThis.magpie?.option?.(PROVIDER_ID, key) === true
  } catch {
    return false
  }
}

function errorJsonResponse(error) {
  const status = Number.isFinite(error?.status) ? error.status : 502
  const passThrough = [400, 401, 403, 404, 413, 422, 429].includes(status)
  const headers = { "content-type": "application/json; charset=utf-8" }
  if (error?.signIn) headers["x-magpie-sign-in"] = error.signIn
  if (error?.retryAfter) headers["retry-after"] = String(error.retryAfter)
  return new Response(
    JSON.stringify({
      error: {
        message: error?.message ?? String(error),
        type: error?.signIn === "expired" ? "authentication_error" : "bohrium_error",
        ...(error?.code !== undefined ? { code: error.code } : {}),
      },
    }),
    { status: passThrough ? status : 502, headers },
  )
}

export function createPlugin({
  client = null,
  fetchImpl = fetch,
  launchBrowser = launchIsolatedLogin,
  desktopEnv,
  optionsOverride = null,
} = {}) {
  const opt = (key) => readPluginOption(key, optionsOverride)

  return {
    async config(cfg) {
      cfg.provider ??= {}
      cfg.provider[PROVIDER_ID] ??= {}
      const provider = cfg.provider[PROVIDER_ID]
      provider.name ??= PROVIDER_NAME
      provider.npm ??= NPM_PACKAGE
      provider.api ??= SIGMA_LLM_BASE
      provider.models = {
        ...buildBootstrapRows(SIGMA_LLM_BASE),
        ...(provider.models ?? {}),
      }
    },

    "chat.headers": async (input, output) => {
      const providerId = input?.model?.providerID ?? input?.provider?.info?.id
      if (providerId !== PROVIDER_ID || !input?.sessionID) return
      output.headers[SESSION_HEADER] = String(input.sessionID).slice(0, 128)
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth, refresh, signal } = {}) {
        const creds = credsOf(auth)
        if (!creds) return provider.models

        const includeHidden = opt(OPT_INCLUDE_HIDDEN_MODELS)
        const lowMultiplierOnly = opt(OPT_MAX_MULTIPLIER)

        try {
          const rows = await loadAuthorizedModels(creds, {
            fetchImpl,
            signal,
            refresh: refresh === true,
            includeHidden,
            lowMultiplierOnly,
            baseUrl: SIGMA_LLM_BASE,
          })
          if (Object.keys(rows).length > 0) return rows
          return lowMultiplierOnly ? {} : provider.models
        } catch (error) {
          if (error?.signIn === "expired" || lowMultiplierOnly) throw error
          return provider.models
        }
      },
    },

    auth: {
      provider: PROVIDER_ID,
      refreshLead: REFRESH_LEAD_MS,
      // 实测玻尔 refresh_token 签发新 90 天 JWT 后不会吊销旧令牌，多端可安全共存
      rotating: false,
      maxConcurrency: 4,

      options: [
        {
          key: OPT_MAX_MULTIPLIER,
          label: "Standard & low-multiplier models only (≤ 1x Photon)",
          description:
            "Lists only models costing at most 1x Photons (such as 0.3x DeepSeek-V4.1-Flash and 1x DeepSeek-V4-Pro), and blocks >1x requests locally so high-multiplier models never spend Photons.",
          labels: { zh: "仅标准及低倍率模型（≤ 1x 光子）" },
          descriptions: {
            zh: "仅列出光子倍率不超过 1x 的模型（如 0.3x DeepSeek-V4.1-Flash、1x DeepSeek-V4-Pro），并在本地拦截高于 1x 的模型请求，防止高倍率消耗光子。",
          },
          default: false,
          filtersModels: true,
        },
        {
          key: OPT_INCLUDE_HIDDEN_MODELS,
          label: "Show internal Sigma models",
          description:
            "Includes authorized Sigma internal/alias models (such as standard, advanced, vision, title, summary) in the model list.",
          labels: { zh: "显示平台内部别名模型" },
          descriptions: {
            zh: "在模型列表中同时展示当前账号有权限调用的 Sigma 内部别名模型（如 standard、advanced、vision 等）。",
          },
          default: false,
          filtersModels: true,
        },
        {
          key: OPT_ADAPT_HARNESS_PROMPT,
          label: "Adapt client agent identity in system prompt",
          description:
            "Replaces explicit Antigravity / DeepSeek Harness self-identification lines in system prompts while keeping all instructions, paths and tools intact.",
          labels: { zh: "适配客户端框架身份提示词" },
          descriptions: {
            zh: "隐去系统提示词中 Antigravity / DeepSeek Harness 的自报名称行，完整保留所有业务指令、工作区路径与工具定义。",
          },
          default: false,
        },
      ],

      methods: [
        {
          type: "oauth",
          label: "隔离窗口扫码 / 网页登录（防串号，推荐多账号使用）",
          authorize: async (_inputs, { signal } = {}) =>
            beginIsolatedOAuth({
              fetchImpl,
              launchBrowser,
              env: desktopEnv ?? process.env,
              signal,
            }),
        },
        {
          type: "oauth",
          label: "导入本机「玻尔·科学空间」客户端当前账号",
          authorize: () => ({
            url: "",
            opened: true,
            method: "auto",
            instructions:
              "只读提取本机「玻尔·科学空间」（com.bohrium.scix）已登录的账号凭据并自动续期，无需复制，且不会将桌面客户端踢下线。",
            callback: async (_code, { signal } = {}) => {
              try {
                const desk = readDesktopSignIn(desktopEnv ? { env: desktopEnv } : {})
                return await verifyAndBuildAccount(desk.token, {
                  fetchImpl,
                  signal,
                  source: "scix-desktop",
                })
              } catch (error) {
                return {
                  type: "failed",
                  error: String(error?.message ?? error),
                }
              }
            },
          }),
        },
        {
          type: "api",
          label: "粘贴玻尔 brmToken（JWT 或浏览器 Cookie 字符串）",
          placeholder: "eyJhbGciOiJSUzI1NiIs... 或 brmToken=eyJhbGci...",
        },
      ],

      importFrom:
        "Choose Bohrium Science Space's .cookies file (%LOCALAPPDATA%\\com.bohrium.scix\\.cookies or ~/Library/Application Support/com.bohrium.scix/.cookies), or a JSON/text file containing brmToken.",
      importFroms: {
        zh: "选择玻尔·科学空间客户端的 .cookies 文件（%LOCALAPPDATA%\\com.bohrium.scix\\.cookies 或 ~/Library/Application Support/com.bohrium.scix/.cookies），或包含 brmToken 的 JSON / 文本文件。",
      },

      async import(texts, { signal } = {}) {
        const list = Array.isArray(texts) ? texts : []
        const results = []
        for (const text of list) {
          try {
            const acc = await verifyAndBuildAccount(text, {
              fetchImpl,
              signal,
              source: "file-import",
            })
            results.push(acc)
          } catch (error) {
            results.push({
              type: "failed",
              error: String(error?.message ?? error),
            })
          }
        }
        return results
      },

      async refresh(auth, options = {}) {
        const creds = credsOf(auth)
        if (!creds) return undefined
        return await refreshTokenOnce(creds, { fetchImpl, signal: options?.signal })
      },

      async loader(getAuth) {
        return {
          baseURL: SIGMA_LLM_BASE,
          apiKey: "bohrium-managed",
          async fetch(input, init) {
            const request = new Request(input, init)
            try {
              const creds = await ensureFreshCreds(getAuth, {
                client,
                providerId: PROVIDER_ID,
                fetchImpl,
                signal: request.signal,
              })

              // 若开启了「仅标准及低倍率模型」，在发往上游前拦截高于 1x 的模型请求（仅解析一次请求体避免大图重复开销）
              let parsedBody = null
              if (opt(OPT_MAX_MULTIPLIER) && request.method === "POST") {
                try {
                  parsedBody = await request.json()
                } catch (err) {
                  throw new BohriumError(`bohrium: 无效的 JSON 请求体（${err?.message ?? err}）`, { status: 400 })
                }
                const { modelId } = parseModelSpec(parsedBody?.model)
                let meta = lookupModelMeta(creds.uid, modelId)
                if (!meta && modelId) {
                  await loadAuthorizedModels(creds, {
                    fetchImpl,
                    signal: request.signal,
                    includeHidden: opt(OPT_INCLUDE_HIDDEN_MODELS),
                    lowMultiplierOnly: true,
                    baseUrl: SIGMA_LLM_BASE,
                  }).catch(() => {})
                  meta = lookupModelMeta(creds.uid, modelId)
                }
                if (meta?.multiplier !== undefined && meta.multiplier > 1) {
                  throw new BohriumError(
                    `已开启「仅标准及低倍率模型（≤ 1x 光子）」，已拦截 ${modelId}（${meta.multiplier}x 光子）请求`,
                    { status: 403, code: "multiplier_blocked" },
                  )
                }
              }

              return await forwardSigmaLlmRequest(request, creds, {
                fetchImpl,
                adaptHarness: opt(OPT_ADAPT_HARNESS_PROMPT),
                parsedBody,
              })
            } catch (error) {
              return errorJsonResponse(error)
            }
          },
        }
      },

      async usage(getAuth, _provider, options = {}) {
        let creds
        try {
          creds = await ensureFreshCreds(getAuth, {
            client,
            providerId: PROVIDER_ID,
            fetchImpl,
            signal: options?.signal,
          })
        } catch (error) {
          if (error?.signIn === "expired") {
            return {
              error: error?.message ?? String(error),
              signIn: "expired",
              windows: [],
            }
          }
          throw error
        }

        try {
          return await queryAccountUsage(creds, {
            fetchImpl,
            signal: options?.signal,
          })
        } catch (error) {
          if (error?.signIn === "expired") {
            return {
              error: error?.message ?? String(error),
              signIn: "expired",
              windows: [],
            }
          }
          // 非认证错误原样上抛，避免被宿主误判为 0% 已用排到号池队首
          throw error
        }
      },

      async checkin(getAuth, options = {}) {
        let creds
        try {
          creds = await ensureFreshCreds(getAuth, {
            client,
            providerId: PROVIDER_ID,
            fetchImpl,
            signal: options?.signal,
          })
        } catch (error) {
          return {
            outcome: "failed",
            message: error?.message ?? "bohrium: 账号未登录或续期失败",
          }
        }
        return await performBohriumCheckin(creds, { fetchImpl, signal: options?.signal })
      },
    },
  }
}

export const BohriumPlugin = async (ctx = {}) => createPlugin({ client: ctx?.client })

export const _internal = {
  createPlugin,
  clearModelCaches,
  clearReasoningCache,
}
