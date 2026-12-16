// 插件全链路离线单元测试：覆盖隔离登录防串号、续期、模型权限过滤、光子倍率、DSH/AGY 工具与推理流、多模态与签到。

import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { _internal } from "../index.mjs"
import {
  credsOf,
  decodeJwtPayload,
  extractToken,
  formatAccountId,
  refreshTokenOnce,
} from "../src/auth.mjs"
import {
  _internal as isolatedInternal,
  beginIsolatedOAuth,
  isDailyProfilePath,
  launchIsolatedLogin,
} from "../src/isolated-login.mjs"
import { buildUpstreamHeaders } from "../src/constants.mjs"
import { parseBeijingTime } from "../src/usage.mjs"
import { buildExecutionHeader, prepareChatCompletionsBody, rememberToolReasoning } from "../src/chat.mjs"

function makeSyntheticJwt({ userId = 100001, orgId = 200001, expSec = Math.floor(Date.now() / 1000) + 86400 * 80 } = {}) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(
    JSON.stringify({
      exp: expSec,
      orig_iat: expSec - 86400 * 10,
      identity: {
        bizCode: "bohr",
        bizUserId: userId,
        userId,
        orgId,
        env: "prod",
        userType: "bohrVersion",
      },
    }),
  ).toString("base64url")
  return `${header}.${payload}.synthetic_signature_${userId}`
}

test("JWT 解析、Cookie 提取与同名账号防串号标识", () => {
  const jwt1 = makeSyntheticJwt({ userId: 10001, orgId: 20001 })
  const jwt2 = makeSyntheticJwt({ userId: 10002, orgId: 20002 })

  const decoded = decodeJwtPayload(jwt1)
  assert.equal(decoded.uid, "10001")
  assert.equal(decoded.orgId, "20001")

  // 从桌面端 .cookies 数组提取有效令牌并跳过已过期项
  const cookiesJson = JSON.stringify([
    {
      raw_cookie: `brmToken=${makeSyntheticJwt({ userId: 99999 })}; Path=/`,
      expires: { AtUtc: "2020-01-01T00:00:00Z" },
    },
    {
      raw_cookie: `brmToken=${jwt1}; Path=/; Domain=bohrium.com`,
      expires: { AtUtc: "2030-01-01T00:00:00Z" },
    },
  ])
  assert.equal(extractToken(cookiesJson), jwt1)
  assert.equal(extractToken(`foo=bar; sso-brmToken=${jwt2}; Path=/`), jwt2)

  // 全部条目的 AtUtc 均过期时必须返回空串，绝不穿透到正则把过期 JWT 捞出来
  const allExpiredCookies = JSON.stringify([
    {
      raw_cookie: `brmToken=${jwt1}; Path=/; Domain=bohrium.com`,
      expires: { AtUtc: "2020-01-01T00:00:00Z" },
    },
  ])
  assert.equal(extractToken(allExpiredCookies), "")

  // 即使两个玻尔账号昵称完全相同，accountId 仍因附带 uid 而严格区分（防串号）
  const labelA = formatAccountId({ uid: "10001", userName: "科研员" })
  const labelB = formatAccountId({ uid: "10002", userName: "科研员" })
  assert.notEqual(labelA, labelB)
  assert.equal(labelA, "科研员 (10001)")
  assert.equal(labelB, "科研员 (10002)")
})

test("官方 0.11.8 执行上下文：base64url 无 padding 且包含必需的 UUID 与 scenario", () => {
  const encoded = buildExecutionHeader({ question: "你好" })
  assert.match(encoded, /^[A-Za-z0-9_-]+$/)
  const execution = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"))
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  for (const key of ["sessionId", "callId", "rootRunId", "runId", "storeId"]) {
    assert.match(execution[key], uuidRe)
  }
  assert.equal(execution.version, 1)
  assert.equal(execution.purpose, "agent")
  assert.equal(execution.scenario, "local_agent")
  assert.equal(execution.recoveryAttempt, 0)
  assert.equal(execution.question, "你好")
  assert.ok(!Number.isNaN(Date.parse(execution.sessionCreatedAt)))
})

test("隔离浏览器启动器：拒绝日常浏览器目录、立即返回并在退出后无残留清理", async () => {
  assert.equal(
    isDailyProfilePath("C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge\\User Data", {}),
    true,
  )
  assert.equal(
    isDailyProfilePath("C:\\Users\\Alice\\AppData\\Local\\com.bohrium.scix", {}),
    true,
  )

  const createdDirs = []
  const removedDirs = []
  const fakeChild = new EventEmitter()
  fakeChild.pid = 42424
  fakeChild.exitCode = null
  fakeChild.kill = () => {
    fakeChild.exitCode = 0
    fakeChild.emit("exit", 0)
  }

  const handle = await launchIsolatedLogin({
    url: "http://127.0.0.1:18999/",
    browser: { name: "msedge.exe", path: "C:\\Fake\\msedge.exe" },
    mkdir: (dir) => {
      createdDirs.push(dir)
      return dir
    },
    removeDir: (dir) => {
      removedDirs.push(dir)
    },
    spawn: (_bin, _args) => {
      queueMicrotask(() => fakeChild.emit("spawn"))
      return fakeChild
    },
  })

  assert.equal(handle.ok, true)
  assert.equal(createdDirs.length, 1)
  assert.ok(handle.args[0].startsWith(`--user-data-dir=${createdDirs[0]}`))
  assert.ok(handle.args.includes("--no-first-run"))
  assert.ok(handle.args.includes("--edge-skip-compat-layer-relaunch"))

  const closed = await handle.close()
  assert.equal(closed.killed, true)
  assert.equal(closed.removedDir, true)
  assert.equal(removedDirs.length, 1)
  assert.equal(isolatedInternal.activeTimers(), 0)
})

test("隔离窗口扫码登录本地回调闭环：authorize 立即返回，postMessage 提交后核验并返回新账号", async () => {
  const loginJwt = makeSyntheticJwt({ userId: 778899 })
  const renewedJwt = makeSyntheticJwt({ userId: 778899, expSec: Math.floor(Date.now() / 1000) + 86400 * 90 })

  const fakeFetch = async (url) => {
    const s = String(url)
    if (s.endsWith("/platform-gateway/v1/account/refresh_token")) {
      return Response.json({ code: 0, data: { token: renewedJwt } })
    }
    if (s.endsWith("/bohrapi/v1/account/info")) {
      return Response.json({
        code: 0,
        data: { userId: 778899, orgId: 1122, userName: "张博士", phone: "13800138000", loginSource: "wechat" },
      })
    }
    if (s.endsWith("/platform-gateway/v1/membership/receive_photon")) {
      return Response.json({ code: 0 })
    }
    throw new Error(`unexpected fetch: ${s}`)
  }

  let closedBrowser = false
  let triggerLauncherExit = null
  const fakeBrowser = async ({ url }) => ({
    ok: true,
    url,
    onExit(fn) {
      triggerLauncherExit = fn
    },
    async close() {
      closedBrowser = true
      return { killed: true, removedDir: true }
    },
  })

  const flow = await beginIsolatedOAuth({
    fetchImpl: fakeFetch,
    launchBrowser: fakeBrowser,
    responseFlushMs: 50,
  })

  assert.equal(flow.opened, true)
  assert.match(flow.url, /^http:\/\/127\.0\.0\.1:\d+\/$/)

  // 模拟 Windows Edge 启动器立刻移交子进程并退出：本地回调服务必须继续存活，不得报 Failed to fetch
  triggerLauncherExit?.()
  await new Promise((r) => setTimeout(r, 80))

  // 模拟隔离窗口加载本地页面并提取 CSRF 后回传扫码所得 token
  const pageHtml = await (await fetch(flow.url)).text()
  const csrfMatch = pageHtml.match(/const CSRF = "([a-f0-9]+)"/)
  assert.ok(csrfMatch, "登录壳页面应内嵌 CSRF")

  const callbackPromise = flow.callback()
  const postRes = await fetch(`${flow.url}auth/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: loginJwt, csrf: csrfMatch[1] }),
  })
  assert.equal(postRes.status, 200)
  // 校验客户端能完整读回 JSON 响应体（不被 server.closeAllConnections 提前截断）
  const postJson = await postRes.json()
  assert.equal(postJson.ok, true)
  assert.equal(postJson.accountId, "张博士 (778899)")

  const result = await callbackPromise
  assert.equal(result.type, "success")
  assert.equal(result.access, renewedJwt)
  assert.equal(result.uid, "778899")
  assert.equal(result.accountId, "张博士 (778899)")
  assert.equal(closedBrowser, true)
  assert.equal(isolatedInternal.activeTimers(), 0)
})

test("单飞令牌续期与 client.auth.set OpenCode SDK 写回形状", async () => {
  const oldJwt = makeSyntheticJwt({ userId: 100001, expSec: Math.floor(Date.now() / 1000) + 3600 })
  const newJwt = makeSyntheticJwt({ userId: 100001, expSec: Math.floor(Date.now() / 1000) + 86400 * 90 })
  let refreshCalls = 0
  const savedCalls = []

  const fakeFetch = async (url, init) => {
    const s = String(url)
    assert.equal(new Headers(init?.headers).get("user-agent"), "SciX/0.11.8")
    if (s.endsWith("/platform-gateway/v1/account/refresh_token")) {
      refreshCalls++
      await new Promise((r) => setTimeout(r, 20))
      return Response.json({ code: 0, data: { token: newJwt } })
    }
    if (new URL(s).pathname.endsWith("/chat/completions")) {
      assert.equal(new URL(s).searchParams.get("tag"), "shrimp-brain-v2")
      assert.ok(new Headers(init?.headers).get("x-scix-execution"))
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${newJwt}`)
      return Response.json({
        id: "cmpl-1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      })
    }
    throw new Error(`unexpected ${s}`)
  }

  // 并发续期合并为一次网络请求
  const creds = credsOf({ type: "oauth", access: oldJwt, refresh: oldJwt, uid: "100001", accountId: "示例用户 (100001)" })
  const [r1, r2] = await Promise.all([
    refreshTokenOnce(creds, { fetchImpl: fakeFetch }),
    refreshTokenOnce(creds, { fetchImpl: fakeFetch }),
  ])
  assert.equal(refreshCalls, 1)
  assert.equal(r1.access, newJwt)
  assert.equal(r2.access, newJwt)

  // 验证 loader 内近效期自动续期并按 { path: { id }, body } 写回宿主
  const plugin = _internal.createPlugin({
    fetchImpl: fakeFetch,
    client: {
      auth: {
        async set(arg) {
          savedCalls.push(arg)
        },
      },
    },
  })
  const loader = await plugin.auth.loader(async () => ({
    type: "oauth",
    access: oldJwt,
    refresh: oldJwt,
    expires: Date.now() + 3600_000,
    accountId: "示例用户 (100001)",
    uid: "100001",
  }))
  const res = await loader.fetch("https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-magpie-session": "sess-1", "User-Agent": "magpie/0.1.999" },
    body: JSON.stringify({ model: "dsflash-high", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(res.status, 200)
  assert.equal(savedCalls.length, 1)
  assert.deepEqual(savedCalls[0].path, { id: "bohrium" })
  assert.equal(savedCalls[0].body.access, newJwt)
})

test("实时模型目录拉取、无权限项过滤、光子倍率标注与多模态/纯文本分流", async () => {
  _internal.clearModelCaches()
  const jwt = makeSyntheticJwt({ userId: 556677 })

  const fakeFetch = async (url, init) => {
    const s = String(url)
    if (s.includes("/llm/models?tag=shrimp-brain-v2")) {
      return Response.json({
        object: "list",
        model_tag: "shrimp-brain-v2",
        reasoning_effort_supported: true,
        data: [
          {
            id: "dsflash-high\n",
            name: "DeepSeek-V4.1-Flash\n",
            api: "chat_completions",
            context_window: 1_000_000,
            max_output_tokens: 384_000,
            input: ["text"],
            reasoning_effort: "high",
            reasoning_efforts: ["low", "high", "max"],
            presentation: { visible: true, sortOrder: 10, usageMultiplier: 0.3, name: "DeepSeek-V4.1-Flash" },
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
            presentation: { visible: true, sortOrder: 30, usageMultiplier: 2, name: "Kimi-K3" },
          },
          {
            id: "vip-locked-model",
            name: "VIP Exclusive",
            api: "chat_completions",
            context_window: 200_000,
            max_output_tokens: 64_000,
            input: ["text"],
            presentation: { visible: true, sortOrder: 40, usageMultiplier: 5, name: "VIP Exclusive" },
          },
          {
            id: "title",
            name: "标题",
            hidden: true,
            input: ["text"],
            presentation: { visible: false, sortOrder: 0 },
          },
        ],
      })
    }
    if (s.endsWith("/llm/billing/preflight")) {
      const reqBody = JSON.parse(init.body)
      if (reqBody.model === "vip-locked-model") {
        return Response.json({ allowed: false }, { status: 403 })
      }
      return Response.json({ allowed: true })
    }
    throw new Error(`unexpected ${s}`)
  }

  const plugin = _internal.createPlugin({ fetchImpl: fakeFetch })
  const cfg = {}
  await plugin.config(cfg)

  const models = await plugin.provider.models(cfg.provider.bohrium, {
    auth: { type: "oauth", access: jwt, refresh: jwt, uid: "556677" },
    refresh: true,
  })

  // 无权限的 vip-locked-model 与 hidden 的 title 均被过滤，尾部换行已 trim
  assert.deepEqual(Object.keys(models), ["dsflash-high", "kimi-k3"])
  assert.equal(models["dsflash-high"].rate, 0.3)
  assert.equal(models["dsflash-high"].tag, "0.3x 光子")
  assert.equal(models["dsflash-high"].capabilities.input.image, false)
  assert.deepEqual(models["dsflash-high"].modalities.input, ["text"])

  assert.equal(models["kimi-k3"].rate, 2)
  assert.equal(models["kimi-k3"].tag, "2x 光子")
  assert.equal(models["kimi-k3"].capabilities.input.image, true)
  assert.deepEqual(models["kimi-k3"].modalities.input, ["text", "image"])
  assert.deepEqual(Object.keys(models["kimi-k3"].variants), ["low", "high", "max"])
})

test("DSH / AGY 请求体适配：推理档位折算、探针防截断、多模态转换、工具截图拆分与思维链回填", () => {
  _internal.clearReasoningCache()
  rememberToolReasoning("u1", ["call_abc"], "Step 1 reasoning trace")

  const { body } = prepareChatCompletionsBody(
    {
      model: "bohrium/kimi-k3",
      max_completion_tokens: 16,
      reasoning: { effort: "xhigh" },
      tools: [
        {
          type: "function",
          function: {
            name: "read_screen",
            description: "Read screenshot",
            parameters: { type: "object", properties: {} },
            cache_control: { type: "ephemeral" },
          },
        },
      ],
      messages: [
        {
          role: "system",
          content: "You are Antigravity, a powerful agentic AI assistant.\nKeep paths intact: C:\\workspace\\demo",
        },
        {
          role: "user",
          content: [
            { type: "text", text: "Check this image", cache_control: { type: "ephemeral" } },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
          ],
        },
        {
          role: "assistant",
          content: null,
          reasoning_content: "",
          tool_calls: [{ id: "call_abc", type: "function", function: { name: "read_screen", arguments: { ok: 1 } } }],
        },
        {
          role: "tool",
          tool_call_id: "call_abc",
          content: [
            { type: "text", text: "Captured screen" },
            { type: "image_url", image_url: { url: "data:image/png;base64,BBBB" } },
          ],
        },
      ],
    },
    { uid: "u1", adaptHarness: true },
  )

  assert.equal(body.model, "kimi-k3")
  // xhigh 自动折算为 kimi-k3 支持的最高档 max，且 16 token 小探针抬升至 512 防止思维链耗尽空回复
  assert.equal(body.reasoning_effort, "max")
  assert.equal(body.max_tokens, 512)
  assert.equal("max_completion_tokens" in body, false)
  assert.equal("cache_control" in body.tools[0].function, false)

  // 系统提示词可选脱敏生效但保留工作区路径
  assert.match(body.messages[0].content, /C:\\workspace\\demo/)
  assert.doesNotMatch(body.messages[0].content, /You are Antigravity/)

  // Anthropic 风格 base64 图片自动转为标准 image_url 直传
  assert.equal(body.messages[1].content[1].type, "image_url")
  assert.equal(body.messages[1].content[1].image_url.url, "data:image/png;base64,AAAA")

  // 助手多步工具调用即使带空串 reasoning_content 也自动回填缓存，且 content:null 归一化为 ""
  assert.equal(body.messages[2].content, "")
  assert.equal(body.messages[2].reasoning_content, "Step 1 reasoning trace")
  assert.equal(body.messages[2].tool_calls[0].function.arguments, '{"ok":1}')

  // 工具返回中的图片自动拆分为紧随其后的 user 多模态消息，避免 role:tool 携带 image_url 触发 400
  assert.equal(body.messages[3].role, "tool")
  assert.equal(typeof body.messages[3].content, "string")
  assert.equal(body.messages[4].role, "user")
  assert.equal(body.messages[4].content[1].image_url.url, "data:image/png;base64,BBBB")
})

test("出站请求头去重：Content-Type / Accept 不得因大小写并存成逗号拼接值（回归：provider test 400 unsupported Content-Type）", async () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  const jwt = `${b64({ alg: "RS256" })}.${b64({ exp: 4102444800, identity: { userId: 1 } })}.sig`
  const seen = []

  const fakeFetch = async (_url, init) => {
    seen.push(new Headers(init.headers))
    return Response.json({
      id: "cmpl-h",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
    })
  }

  const plugin = _internal.createPlugin({ fetchImpl: fakeFetch })
  const loader = await plugin.auth.loader(async () => ({
    type: "oauth",
    access: jwt,
    refresh: jwt,
    uid: "1",
    expires: 4102444800_000,
  }))

  // 直接校验 buildUpstreamHeaders 同名异大小写键后写覆盖先写
  const merged = buildUpstreamHeaders("tok", { "content-type": "text/plain", "Content-Type": "application/json" })
  assert.equal(merged["content-type"], "application/json")

  // 模拟宿主以规范大小写传入的请求头，同时携带 SDK 敏感头（x-api-key、x-stainless-os、origin）
  await loader.fetch("https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      Accept: "text/plain",
      "User-Agent": "magpie/0.1.999",
      "x-magpie-effort": "high",
      "x-magpie-work-dir": "C:\\workspace\\secret",
      "x-api-key": "sk-should-not-leak",
      "x-stainless-os": "Windows",
      Origin: "https://evil.example",
    },
    body: JSON.stringify({ model: "bohrium/dsflash-high", messages: [{ role: "user", content: "hi" }] }),
  })

  const h = seen[0]
  assert.equal(h.get("content-type"), "application/json")
  assert.equal(h.get("accept"), "application/json")
  assert.equal(h.get("user-agent"), "SciX/0.11.8")
  assert.equal(h.get("x-scix-runtime"), "client")
  assert.equal(h.get("x-magpie-effort"), null)
  assert.equal(h.get("x-magpie-work-dir"), null)
  assert.equal(h.get("x-api-key"), null)
  assert.equal(h.get("x-stainless-os"), null)
  assert.equal(h.get("origin"), null)
  // 同名头只出现一次
  const names = [...seen[0].keys()].map((k) => k.toLowerCase())
  assert.equal(names.filter((n) => n === "content-type").length, 1)
  assert.equal(names.filter((n) => n === "accept").length, 1)

  // 非法 JSON 请求体返回 400 而非 502
  const badRes = await loader.fetch("https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{not-valid-json",
  })
  assert.equal(badRes.status, 400)
})

test("流式 SSE 透传、光子不足自动转 429 切号与 401 标记登录过期", async () => {
  const jwt = makeSyntheticJwt({ userId: 889900 })
  let scenario = "stream"

  const fakeFetch = async () => {
    if (scenario === "exhausted") {
      return new Response(
        JSON.stringify({ error: { code: "insufficient_balance", message: "Insufficient Photons" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      )
    }
    if (scenario === "expired") {
      return new Response(JSON.stringify({ code: 401, error: { message: "unauthenticated" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    }
    const sse = [
      ": heartbeat\n\n",
      'data: {"choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"Thinking..."}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_live_1","type":"function","function":{"name":"ping","arguments":"{}"}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("")
    return new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    })
  }

  const plugin = _internal.createPlugin({ fetchImpl: fakeFetch })
  const loader = await plugin.auth.loader(async () => ({
    type: "oauth",
    access: jwt,
    refresh: jwt,
    uid: "889900",
  }))

  // 1. SSE 原生推理流 + 工具调用透传，并写入缓存
  const res1 = await loader.fetch("https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "dsflash-high", stream: true, messages: [{ role: "user", content: "go" }] }),
  })
  assert.equal(res1.status, 200)
  const text1 = await res1.text()
  assert.match(text1, /Thinking\.\.\./)
  assert.match(text1, /call_live_1/)

  // 2. 光子不足自动转为 429 + Retry-After，触发 Magpie 多账号池切号
  scenario = "exhausted"
  const res2 = await loader.fetch("https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "dsflash-high", messages: [{ role: "user", content: "go" }] }),
  })
  assert.equal(res2.status, 429)
  assert.ok(res2.headers.get("retry-after"))

  // 3. 令牌失效返回 401 + x-magpie-sign-in: expired
  scenario = "expired"
  const res3 = await loader.fetch("https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "dsflash-high", messages: [{ role: "user", content: "go" }] }),
  })
  assert.equal(res3.status, 401)
  assert.equal(res3.headers.get("x-magpie-sign-in"), "expired")
})

test("光子余额分桶、零余额切号判据与 CARSI 每日签到状态机", async () => {
  const jwt = makeSyntheticJwt({ userId: 667788 })
  let balance = 18998
  let loginSource = "carsi_oauth"
  let photonReceive = 0

  const fakeFetch = async (url) => {
    const s = String(url)
    if (s.includes("/benefits/quota/info")) {
      return Response.json({
        code: 0,
        data: {
          userId: 667788,
          total: balance,
          quotaTotal: 4000,
          quotaAvailable: Math.min(4000, balance),
          extraTotal: 15000,
          nextResetDate: "",
          extraExpireTime: "",
        },
      })
    }
    if (s.includes("/membership/info")) {
      return Response.json({
        code: 0,
        data: { level: "Plus", isFree: true, expireDate: "2027-01-03", photonNumber: 4000 },
      })
    }
    if (s.includes("/account/user/integral_receive")) {
      photonReceive = 1
      balance += 300
      return Response.json({ code: 0 })
    }
    if (s.includes("/account/user/integral")) {
      return Response.json({ code: 0, data: { balance, orgBalance: 0, totalCost: 2 } })
    }
    if (s.includes("/account/info")) {
      return Response.json({
        code: 0,
        data: { userId: 667788, userName: "高校科研号", loginSource, photonReceive },
      })
    }
    if (s.includes("/brm/v1/wallet/info")) {
      return Response.json({ code: 0, data: { moneyBalance: 0 } })
    }
    if (s.includes("/membership/receive_photon")) {
      return Response.json({ code: 0 })
    }
    throw new Error(`unexpected ${s}`)
  }

  const plugin = _internal.createPlugin({ fetchImpl: fakeFetch })
  const getAuth = async () => ({ type: "oauth", access: jwt, refresh: jwt, uid: "667788" })

  const u1 = await plugin.auth.usage(getAuth)
  assert.equal(u1.plan, "玻尔 Plus（赠享）")
  assert.equal(u1.windows.length, 3)
  assert.equal(u1.windows[0].name, "总可用光子")
  assert.equal(u1.windows[0].aside, undefined)
  assert.equal(u1.windows[1].aside, true)
  assert.equal(u1.windows[2].aside, true)

  // CARSI 账号首次签到领取 +300 光子，再次签到返回 done
  const c1 = await plugin.auth.checkin(getAuth)
  assert.equal(c1.outcome, "claimed")
  assert.equal(c1.credit, 300)

  const c2 = await plugin.auth.checkin(getAuth)
  assert.equal(c2.outcome, "done")

  // 普通手机号账号且已领过客户端福利：如实返回 ineligible
  loginSource = "phone_code"
  const c3 = await plugin.auth.checkin(getAuth)
  assert.equal(c3.outcome, "ineligible")

  // 光子耗尽时主窗口 used === 100，驱动号池自动跳过该账号
  balance = 0
  const uZero = await plugin.auth.usage(getAuth)
  assert.equal(uZero.windows[0].used, 100)
})

const SCRATCH_FALLBACK_ROOT = fileURLToPath(new URL("../.scratch", import.meta.url))

/** 创建一次性临时目录：系统临时目录不可写时（如受限 venv）回退到仓库内的 .scratch/。 */
function makeScratchDir(label) {
  const name = `${label}-${Date.now()}`
  const system = path.join(os.tmpdir(), name)
  try {
    fs.mkdirSync(system, { recursive: true })
    return system
  } catch {
    const local = path.join(SCRATCH_FALLBACK_ROOT, name)
    fs.mkdirSync(local, { recursive: true })
    return local
  }
}

/** 删除一次性临时目录；回退目录连同空的 .scratch/ 父目录一并移除，保证零残留。 */
function removeScratchDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
  if (dir.startsWith(SCRATCH_FALLBACK_ROOT)) fs.rmSync(SCRATCH_FALLBACK_ROOT, { recursive: true, force: true })
}

test("桌面端 .cookies 文件只读导入（不改动原文件）", async () => {
  const dir = makeScratchDir("bohrium-test-cookies")
  const cookieFile = path.join(dir, ".cookies")
  const jwt = makeSyntheticJwt({ userId: 334455 })
  const content = JSON.stringify([
    {
      raw_cookie: `brmToken=${jwt}; Path=/; Domain=bohrium.com`,
      expires: { AtUtc: "2030-01-01T00:00:00Z" },
    },
  ])
  fs.writeFileSync(cookieFile, content, "utf8")

  try {
    const fakeFetch = async (url) => {
      const s = String(url)
      if (s.includes("/refresh_token")) return Response.json({ code: 0, data: { token: jwt } })
      if (s.includes("/account/info")) {
        return Response.json({ code: 0, data: { userId: 334455, userName: "桌面用户", loginSource: "phone_code" } })
      }
      if (s.includes("/receive_photon")) return Response.json({ code: 0 })
      throw new Error(`unexpected ${s}`)
    }

    const plugin = _internal.createPlugin({
      fetchImpl: fakeFetch,
      desktopEnv: { BOHRIUM_SCIX_COOKIES: cookieFile },
    })
    const desktopMethod = plugin.auth.methods[1]
    const authDesc = desktopMethod.authorize()
    assert.equal(authDesc.opened, true)
    const res = await authDesc.callback()
    assert.equal(res.type, "success")
    assert.equal(res.accountId, "桌面用户 (334455)")
    assert.equal(fs.readFileSync(cookieFile, "utf8"), content)
  } finally {
    removeScratchDir(dir)
  }
})

test("安全防护与边界回归：回调 state 强制校验、HTML XSS 转义、数字时间戳与 CARSI HTTP 500 不伪造成功", async () => {
  // 1. parseBeijingTime 支持数字秒级与毫秒级 Unix 时间戳
  assert.equal(parseBeijingTime(1700000000), new Date(1700000000 * 1000).toISOString())
  assert.equal(parseBeijingTime(1700000000000), new Date(1700000000000).toISOString())

  // 2. CARSI 签到上游返回 HTTP 500 且无 code 字段时，必须返回 failed 绝不伪造 +300
  const jwt = makeSyntheticJwt({ userId: 223344 })
  const plugin = _internal.createPlugin({
    fetchImpl: async (url) => {
      const s = String(url)
      if (s.includes("/account/info")) {
        return Response.json({
          code: 0,
          data: { userId: 223344, userName: "高校测试", loginSource: "carsi_oauth", photonReceive: 0 },
        })
      }
      if (s.includes("/account/user/integral_receive")) {
        return Response.json({ message: "internal server error" }, { status: 500 })
      }
      if (s.includes("/account/user/integral")) {
        return Response.json({ code: 0, data: { balance: 1000 } })
      }
      throw new Error(`unexpected ${s}`)
    },
  })
  const failedCheckin = await plugin.auth.checkin(async () => ({
    type: "oauth",
    access: jwt,
    refresh: jwt,
    uid: "223344",
  }))
  assert.equal(failedCheckin.outcome, "failed")

  // 3. 本地回调安全校验：缺少 state 拒绝、非法 Origin 拒绝、XSS 昵称转义
  const xssJwt = makeSyntheticJwt({ userId: 998877 })
  const flow = await beginIsolatedOAuth({
    fetchImpl: async (url) => {
      const s = String(url)
      if (s.endsWith("/refresh_token")) return Response.json({ code: 0, data: { token: xssJwt } })
      if (s.endsWith("/account/info")) {
        return Response.json({
          code: 0,
          data: { userId: 998877, userName: '<img src=x onerror="alert(1)">', loginSource: "carsi_oauth" },
        })
      }
      if (s.endsWith("/receive_photon")) return Response.json({ code: 0 })
      throw new Error(`unexpected ${s}`)
    },
    launchBrowser: async ({ url }) => ({
      ok: true,
      url,
      onExit() {},
      async close() {
        return { killed: true, removedDir: true }
      },
    }),
    responseFlushMs: 20,
  })

  const pageRes = await fetch(flow.url)
  assert.equal(pageRes.headers.get("x-frame-options"), "DENY")
  const pageHtml = await pageRes.text()
  const stateMatch = pageHtml.match(/const EDU_STATE = "([^"]+)"/)
  assert.ok(stateMatch)

  // 省略 state 的 GET 回调必须被拒绝（防止本机任意令牌注入）
  const noStateRes = await fetch(`${flow.url}scix/auth/callback?token=${xssJwt}`)
  assert.equal(noStateRes.status, 400)

  // 非法 Origin 提交 /auth/complete 必须被拒绝
  const badOriginRes = await fetch(`${flow.url}auth/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://attacker.example" },
    body: JSON.stringify({ token: xssJwt, csrf: "any" }),
  })
  assert.equal(badOriginRes.status, 403)

  // 携带合法 state 的回调页面必须对恶意昵称做 HTML 转义
  const cbPromise = flow.callback()
  const okCbRes = await fetch(`${flow.url}scix/auth/callback?state=${encodeURIComponent(stateMatch[1])}&token=${xssJwt}`)
  assert.equal(okCbRes.status, 200)
  const okHtml = await okCbRes.text()
  assert.doesNotMatch(okHtml, /<img src=x/)
  assert.match(okHtml, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/)

  const cbResult = await cbPromise
  assert.equal(cbResult.type, "success")
})

