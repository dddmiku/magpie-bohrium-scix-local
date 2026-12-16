// 认证入口：一次性隔离 Chromium 窗口 + 本地 127.0.0.1 扫码/网页/CARSI/企业版回调服务。
//
// 设计原则：
// 1. 每次登录均创建独立临时 user-data-dir，绝不触碰用户日常 Chrome/Edge/Brave 配置，防止多账号串号。
// 2. authorize() 仅等待本地回调端口就绪与子进程 spawn（毫秒级立即返回），等待用户扫码放在 callback()。
// 3. 登录结束、超时或取消时，仅清理本次 spawn 的浏览器进程与本次创建的临时目录。

import { spawn as nodeSpawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { INS_LOGO_URL, PLATFORM_ORIGIN, WEB_ORIGIN } from "./constants.mjs"
import { exchangeTempCode, verifyAndBuildAccount } from "./api.mjs"

const TEMP_PREFIX = "bohrium-isolated-login-"
const STARTUP_TIMEOUT_MS = 5_000
const CLOSE_TIMEOUT_MS = 3_000
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000

const REQUIRED_BROWSER_FLAGS = [
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-background-networking",
]

// 日常浏览器与玻尔桌面端自身的数据目录特征：命中即拒绝作为临时目录使用，更禁止删除
const DAILY_PROFILE_PATTERNS = [
  /[\\/]google[\\/]chrome[\\/]user data(?:[\\/]|$)/i,
  /[\\/]microsoft[\\/]edge[\\/]user data(?:[\\/]|$)/i,
  /[\\/]bravesoftware[\\/][^\\/]+[\\/]user data(?:[\\/]|$)/i,
  /[\\/]chromium[\\/]user data(?:[\\/]|$)/i,
  /[\\/]vivaldi[\\/](?:user data|default)(?:[\\/]|$)/i,
  /[\\/]com\.bohrium\.scix(?:[\\/]|$)/i,
  /[\\/]user data[\\/](?:default|profile \d+)(?:[\\/]|$)/i,
  /[\\/]\.config[\\/](?:google-chrome|chromium|brave-browser|microsoft-edge|vivaldi)(?:[\\/]|$)/i,
  /[\\/]library[\\/]application support[\\/](?:google[\\/]chrome|chromium|brave browser|microsoft edge|vivaldi|com\.bohrium\.scix)(?:[\\/]|$)/i,
]

const liveTimers = new Set()

function startTimer(fn, ms) {
  const id = setTimeout(() => {
    liveTimers.delete(id)
    fn()
  }, ms)
  liveTimers.add(id)
  return id
}

function stopTimer(id) {
  if (id === null || id === undefined) return
  clearTimeout(id)
  liveTimers.delete(id)
}

function normalizePath(value) {
  return String(value ?? "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase()
}

/** 检查目标目录是否可能误指用户日常浏览器或系统根目录。 */
export function isDailyProfilePath(dir, env = process.env) {
  if (typeof dir !== "string") return false
  const value = dir.replace(/[\\/]+$/, "")
  if (!value) return false
  for (const key of ["USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"]) {
    const base = env?.[key]
    if (typeof base === "string" && base.trim() && normalizePath(value) === normalizePath(base)) {
      return true
    }
  }
  return DAILY_PROFILE_PATTERNS.some((re) => re.test(value))
}

/** 自动发现本机可用的 Chromium 内核浏览器（Edge / Chrome / Brave / Chromium）。 */
export function findChromiumBrowser(env = process.env, platform = process.platform, exists = fs.existsSync) {
  const explicit = String(env?.BOHRIUM_LOGIN_BROWSER ?? "").trim()
  if (explicit && exists(explicit)) {
    return { name: path.basename(explicit), path: explicit }
  }

  const candidates = []
  if (platform === "win32") {
    const pf = env?.ProgramFiles || "C:\\Program Files"
    const pfx86 = env?.["ProgramFiles(x86)"] || "C:\\Program Files (x86)"
    const local = env?.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
    candidates.push(
      path.join(pfx86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(local, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pfx86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      path.join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      path.join(local, "Chromium", "Application", "chrome.exe"),
    )
  } else if (platform === "darwin") {
    const homeApps = path.join(os.homedir(), "Applications")
    for (const root of ["/Applications", homeApps]) {
      candidates.push(
        path.join(root, "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
        path.join(root, "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
        path.join(root, "Brave Browser.app", "Contents", "MacOS", "Brave Browser"),
        path.join(root, "Chromium.app", "Contents", "MacOS", "Chromium"),
      )
    }
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/brave-browser",
      "/snap/bin/chromium",
    )
  }

  for (const candidate of candidates) {
    try {
      if (exists(candidate)) return { name: path.basename(candidate), path: candidate }
    } catch {
      // 忽略不可读路径
    }
  }
  return null
}

/** 构造隔离窗口启动参数（使用 --app 独立精简窗口承载扫码/登录页）。 */
export function buildIsolatedBrowserArgs({ userDataDir, url, browserName = "" } = {}) {
  if (typeof userDataDir !== "string" || !userDataDir.trim()) {
    throw new TypeError("buildIsolatedBrowserArgs: 需要 userDataDir")
  }
  if (typeof url !== "string" || !url.trim()) {
    throw new TypeError("buildIsolatedBrowserArgs: 需要 url")
  }
  const extra = /msedge/i.test(String(browserName)) ? ["--edge-skip-compat-layer-relaunch"] : []
  return [
    `--user-data-dir=${userDataDir}`,
    "--window-size=520,720",
    ...REQUIRED_BROWSER_FLAGS,
    ...extra,
    `--app=${url}`,
  ]
}

/** 启动一次性隔离浏览器实例并返回幂等清理句柄（只等进程拉起，不等用户扫码）。 */
export async function launchIsolatedLogin(options = {}) {
  const {
    url,
    browser: givenBrowser = null,
    findBrowser: discoverBrowser = findChromiumBrowser,
    spawn: spawnImpl = nodeSpawn,
    mkdir: mkdirImpl = (dir) => {
      fs.mkdirSync(dir, { recursive: true })
      return dir
    },
    removeDir = (dir) => fs.rmSync(dir, { recursive: true, force: true }),
    tmpdir = os.tmpdir(),
    env = process.env,
    startupTimeoutMs = STARTUP_TIMEOUT_MS,
    closeTimeoutMs = CLOSE_TIMEOUT_MS,
    signal,
  } = options

  const state = {
    ok: false,
    error: null,
    browser:
      typeof givenBrowser === "string" && givenBrowser.trim()
        ? { name: path.basename(givenBrowser.trim()), path: givenBrowser.trim() }
        : givenBrowser && typeof givenBrowser.path === "string"
          ? { name: givenBrowser.name || path.basename(givenBrowser.path), path: givenBrowser.path }
          : null,
    userDataDir: null,
    args: [],
    child: null,
    exited: false,
    closed: false,
  }
  const closeResult = { killed: false, removedDir: false }
  const exitListeners = new Set()
  let dirRemoved = false
  let dirKept = false
  let startupTimer = null
  let startSettled = false
  let resolveStart = () => {}
  let resolveExit = () => {}

  const startPromise = new Promise((r) => {
    resolveStart = r
  })
  const exitPromise = new Promise((r) => {
    resolveExit = r
  })

  function settleStart(res) {
    if (startSettled) return
    startSettled = true
    stopTimer(startupTimer)
    startupTimer = null
    resolveStart(res)
  }

  function removeTempDir() {
    if (dirRemoved || dirKept || !state.userDataDir) return
    dirRemoved = true
    try {
      removeDir(state.userDataDir)
    } catch {
      // 临时目录清理失败不阻断主流程
    }
  }

  function onExit() {
    if (state.exited) return
    state.exited = true
    resolveExit()
    // 仅在显式 close() 后清理临时配置目录，避免浏览器兼容层重启/移交子进程时误删正在使用的 profile
    if (state.closed) removeTempDir()
    for (const fn of exitListeners) {
      try {
        fn()
      } catch {}
    }
  }

  function onError(err) {
    const msg = `启动隔离浏览器失败：${err?.message ?? err}`
    state.error = msg
    if (!startSettled) {
      try {
        state.child?.kill?.()
      } catch {}
      removeTempDir()
      settleStart({ ok: false, error: msg })
      return
    }
    void close()
  }

  async function close() {
    if (state.closed) return closeResult
    state.closed = true
    stopTimer(startupTimer)
    startupTimer = null
    signal?.removeEventListener?.("abort", onAbort)
    if (!startSettled) settleStart({ ok: false, error: state.error ?? "登录启动已取消" })

    const child = state.child
    if (state.ok && child && !state.exited && child.exitCode === null && typeof child.kill === "function") {
      try {
        child.kill()
        closeResult.killed = true
        let waitTimer = null
        await Promise.race([
          exitPromise,
          new Promise((r) => {
            waitTimer = startTimer(r, closeTimeoutMs)
          }),
        ]).finally(() => stopTimer(waitTimer))
        if (!state.exited && child.exitCode === null) {
          try {
            child.kill("SIGKILL")
          } catch {}
        }
      } catch {}
    }
    removeTempDir()
    child?.removeListener?.("exit", onExit)
    closeResult.removedDir = dirRemoved
    return closeResult
  }

  function onAbort() {
    const msg = "登录已取消"
    if (!startSettled) {
      state.error = msg
      try {
        state.child?.kill?.()
      } catch {}
      removeTempDir()
      settleStart({ ok: false, error: msg })
      return
    }
    void close()
  }

  const handle = {
    get ok() {
      return state.ok
    },
    get error() {
      return state.error
    },
    get browser() {
      return state.browser
    },
    get userDataDir() {
      return state.userDataDir
    },
    get args() {
      return state.args
    },
    get pid() {
      return state.child?.pid ?? null
    },
    get exited() {
      return state.exited
    },
    get closed() {
      return state.closed
    },
    onExit(fn) {
      if (state.exited) fn()
      else exitListeners.add(fn)
    },
    close,
    cleanup: close,
  }

  if (typeof url !== "string" || !url.trim()) {
    state.error = "缺少登录 URL"
    return handle
  }

  if (String(env?.BOHRIUM_NO_ISOLATED_WINDOW ?? "") === "1" || String(env?.MAGPIE_NO_OPEN ?? "") === "1") {
    state.error = "已禁用自动弹窗"
    return handle
  }

  const browser = state.browser ?? discoverBrowser(env)
  state.browser = browser
  if (!browser?.path) {
    state.error = "未检测到 Chrome / Edge / Chromium 浏览器"
    return handle
  }

  const targetDir = path.join(tmpdir, `${TEMP_PREFIX}${crypto.randomUUID()}`)
  if (isDailyProfilePath(targetDir, env)) {
    dirKept = true
    state.error = `拒绝使用疑似日常浏览器配置路径：${targetDir}`
    return handle
  }

  try {
    state.userDataDir = mkdirImpl(targetDir)
  } catch (err) {
    state.error = `创建隔离配置目录失败：${err?.message ?? err}`
    return handle
  }

  try {
    state.args = buildIsolatedBrowserArgs({
      userDataDir: state.userDataDir,
      url,
      browserName: browser.name || path.basename(browser.path),
    })
    state.child = spawnImpl(browser.path, state.args, { stdio: "ignore", windowsHide: false })
  } catch (err) {
    removeTempDir()
    state.error = `拉起浏览器进程失败：${err?.message ?? err}`
    return handle
  }

  if (!state.child || typeof state.child.once !== "function") {
    removeTempDir()
    state.error = "未获得浏览器子进程句柄"
    return handle
  }

  state.child.once("spawn", () => {
    if (!startSettled) {
      state.ok = true
      settleStart({ ok: true })
    }
  })
  state.child.once("error", onError)
  state.child.on("exit", onExit)

  startupTimer = startTimer(() => {
    startupTimer = null
    state.error = `浏览器启动超时（${startupTimeoutMs}ms）`
    try {
      state.child?.kill?.()
    } catch {}
    removeTempDir()
    settleStart({ ok: false, error: state.error })
  }, startupTimeoutMs)

  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }

  await startPromise
  return handle
}

/** 构造本地隔离登录壳页面：内嵌玻尔官方扫码/多方式登录页，并接收 postMessage 或高校/企业回调。 */
export function renderLoginPageHtml({ iframeUrl, csrf, eduState, port }) {
  const safeIframe = JSON.stringify(iframeUrl)
  const safeCsrf = JSON.stringify(csrf)
  const safeState = JSON.stringify(eduState)
  const safeWebOrigin = JSON.stringify(WEB_ORIGIN)
  const safePlatformOrigin = JSON.stringify(PLATFORM_ORIGIN)
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>玻尔·科学空间 · 隔离安全登录</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: flex; flex-direction: column;
      align-items: center; justify-content: center; padding: 14px;
      background: radial-gradient(circle at 50% 0%, #eef2ff 0%, #f7f8fa 65%);
      color: #1d2129; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .badge {
      font-size: 12px; color: #3b45e5; background: rgba(59, 69, 229, 0.09);
      border: 1px solid rgba(59, 69, 229, 0.2); border-radius: 999px;
      padding: 4px 12px; margin-bottom: 10px;
    }
    .card {
      width: 430px; max-width: 100%; background: #fff; border-radius: 16px;
      box-shadow: 0 12px 36px rgba(29, 33, 41, 0.08); border: 1px solid #e5e6eb;
      overflow: hidden; position: relative;
    }
    iframe { width: 100%; height: 555px; border: 0; display: block; background: #fff; }
    .status {
      display: none; padding: 18px 20px; text-align: center; font-size: 14px; line-height: 1.6;
    }
    .status.ok { display: block; color: #007a3d; background: #e8ffea; }
    .status.err { display: block; color: #c9353f; background: #ffece8; }
    details { margin-top: 10px; width: 430px; max-width: 100%; font-size: 12px; color: #4e5969; }
    summary { cursor: pointer; user-select: none; text-align: center; }
    .manual {
      margin-top: 8px; display: flex; gap: 6px; background: #fff; padding: 8px;
      border-radius: 10px; border: 1px solid #e5e6eb;
    }
    .manual input {
      flex: 1; border: 1px solid #c9cdd4; border-radius: 6px; padding: 6px 8px; font-size: 12px;
    }
    .manual button {
      border: 0; border-radius: 6px; background: #3b45e5; color: #fff;
      padding: 6px 12px; font-size: 12px; cursor: pointer;
    }
  </style>
</head>
<body>
  <div class="badge">独立隔离会话 · 支持多账号并行登录不串号</div>
  <div class="card">
    <div id="status" class="status"></div>
    <iframe id="login-frame" allow="clipboard-write; clipboard-read" title="玻尔登录"></iframe>
  </div>
  <details>
    <summary>浏览器拦截了回调？点此手动粘贴 brmToken</summary>
    <div class="manual">
      <input id="manual-token" type="password" placeholder="粘贴 eyJhbGci... 或 brmToken=..." autocomplete="off" />
      <button id="manual-btn" type="button">验证绑定</button>
    </div>
  </details>
  <script>
    const IFRAME_URL = ${safeIframe};
    const CSRF = ${safeCsrf};
    const EDU_STATE = ${safeState};
    const WEB_ORIGIN = ${safeWebOrigin};
    const PLATFORM_ORIGIN = ${safePlatformOrigin};
    const PORT = ${Number(port)};
    const frame = document.getElementById("login-frame");
    const statusEl = document.getElementById("status");
    let submitting = false;

    function showStatus(kind, text) {
      statusEl.className = "status " + kind;
      statusEl.textContent = text;
    }

    async function submitToken(token) {
      if (!token || submitting) return;
      submitting = true;
      showStatus("ok", "正在核验玻尔账号并写入 Magpie 凭据池…");
      try {
        const res = await fetch("/auth/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token, csrf: CSRF })
        });
        const body = await res.json();
        if (!res.ok || !body.ok) {
          submitting = false;
          showStatus("err", body.error || "凭据校验失败，请重试");
          return;
        }
        frame.style.display = "none";
        showStatus("ok", "✓ 登录成功：" + (body.accountId || "已绑定") + "，窗口即将自动关闭…");
        setTimeout(() => { try { window.close(); } catch (_) {} }, 500);
      } catch (err) {
        submitting = false;
        showStatus("err", "提交本地回调失败：" + (err && err.message ? err.message : String(err)));
      }
    }

    window.addEventListener("message", (event) => {
      if (event.origin !== PLATFORM_ORIGIN) return;
      const d = event.data;
      if (!d || typeof d !== "object") return;
      if (d.type === "OPEN_ORG_LOGIN" || d.type === "OPEN_CARSI_LOGIN") {
        const path = d.type === "OPEN_CARSI_LOGIN" ? "/login/edu/carsi" : "/login/org";
        const target = new URL(path, WEB_ORIGIN);
        target.searchParams.set("source", "bohrscience");
        target.searchParams.set("state", EDU_STATE);
        target.searchParams.set("callback_port", String(PORT));
        window.location.href = target.toString();
        return;
      }
      const candidates = [d.token, d.brmToken, d.access_token, d["test-brmToken"]];
      const hit = candidates.find((v) => typeof v === "string" && v.trim().length > 20);
      if (hit) submitToken(hit.trim());
    });

    document.getElementById("manual-btn").addEventListener("click", () => {
      const v = document.getElementById("manual-token").value.trim();
      if (v) submitToken(v);
    });

    frame.src = IFRAME_URL;
  </script>
</body>
</html>`
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function safeTokenEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false
  const bufA = Buffer.from(a, "utf8")
  const bufB = Buffer.from(b, "utf8")
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

function renderCallbackResultHtml(ok, title, detail) {
  const color = ok ? "#007a3d" : "#c9353f"
  const safeTitle = escapeHtml(title)
  const safeDetail = escapeHtml(detail)
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>${safeTitle}</title></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f7f8fa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
<main style="max-width:26rem;padding:2rem;background:#fff;border-radius:14px;border:1px solid #e5e6eb;text-align:center">
<h2 style="margin:0 0 .6rem;color:${color};font-size:1.15rem">${safeTitle}</h2>
<p style="margin:0;color:#4e5969;font-size:.92rem">${safeDetail}</p>
${ok ? "<script>setTimeout(()=>{try{window.close()}catch(_){}},600)</script>" : ""}
</main></body></html>`
}

/**
 * 启动本地回调服务 + 隔离浏览器窗口，立刻返回 OpenCode / Magpie OAuth 描述对象。
 */
export async function beginIsolatedOAuth({
  fetchImpl = fetch,
  launchBrowser = launchIsolatedLogin,
  env = process.env,
  loginTimeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
  responseFlushMs = 300,
  signal,
} = {}) {
  const csrf = crypto.randomBytes(16).toString("hex")
  const eduState = crypto.randomBytes(32).toString("base64url")

  let resolveAccount = null
  let settled = false
  let flushTimer = null
  const accountPromise = new Promise((resolve) => {
    resolveAccount = resolve
  })

  function finishWith(outcome) {
    if (settled) return
    settled = true
    stopTimer(flushTimer)
    flushTimer = null
    resolveAccount(outcome)
  }

  function finishAfterFlush(outcome) {
    const flushDelay = Math.max(0, Number(responseFlushMs) || 0)
    if (flushDelay > 0) {
      stopTimer(flushTimer)
      flushTimer = startTimer(() => {
        flushTimer = null
        finishWith(outcome)
      }, flushDelay)
      flushTimer.unref?.()
    } else {
      finishWith(outcome)
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const addr = server.address()
      const currentPort = typeof addr === "object" && addr ? addr.port : 0
      const allowedHosts = new Set([`127.0.0.1:${currentPort}`, `localhost:${currentPort}`])
      const rawHost = String(req.headers.host || "").trim().toLowerCase()
      if (rawHost && !allowedHosts.has(rawHost)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" })
        res.end("Forbidden Host")
        return
      }

      const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${currentPort}`)
      if (req.method === "GET" && reqUrl.pathname === "/") {
        const origin = `http://127.0.0.1:${currentPort}`
        const loginUrl = new URL("/login", PLATFORM_ORIGIN)
        loginUrl.searchParams.set("business", "Bohrium")
        loginUrl.searchParams.set("channel", "scix-desktop")
        loginUrl.searchParams.set("lang", "zh-cn")
        loginUrl.searchParams.set("parent_origin", origin)
        loginUrl.searchParams.set("redirect", origin)
        loginUrl.searchParams.set("insLogoUrl", INS_LOGO_URL)
        loginUrl.searchParams.set("hls", "1")
        loginUrl.searchParams.set("client_capabilities", "edu_org_login,carsi_login")
        loginUrl.searchParams.set("_t", String(Date.now()))

        const html = renderLoginPageHtml({
          iframeUrl: loginUrl.toString(),
          csrf,
          eduState,
          port: currentPort,
        })
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Frame-Options": "DENY",
          "Content-Security-Policy": "frame-ancestors 'none'",
        })
        res.end(html)
        return
      }

      if (req.method === "POST" && reqUrl.pathname === "/auth/complete") {
        const reqOrigin = String(req.headers.origin || "").trim().toLowerCase()
        if (
          reqOrigin &&
          reqOrigin !== `http://127.0.0.1:${currentPort}` &&
          reqOrigin !== `http://localhost:${currentPort}`
        ) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" })
          res.end(JSON.stringify({ ok: false, error: "非法请求来源" }))
          return
        }
        const ct = String(req.headers["content-type"] || "").toLowerCase()
        if (!ct.includes("application/json")) {
          res.writeHead(415, { "Content-Type": "application/json; charset=utf-8" })
          res.end(JSON.stringify({ ok: false, error: "仅支持 application/json 请求体" }))
          return
        }
        const chunks = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > 64 * 1024) {
            res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" })
            res.end(JSON.stringify({ ok: false, error: "请求体过大" }))
            return
          }
          chunks.push(chunk)
        }
        let payload = null
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
        } catch {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" })
          res.end(JSON.stringify({ ok: false, error: "无效的 JSON 请求体" }))
          return
        }
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" })
          res.end(JSON.stringify({ ok: false, error: "无效的凭据提交载荷" }))
          return
        }
        if (!safeTokenEqual(payload.csrf, csrf)) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" })
          res.end(JSON.stringify({ ok: false, error: "CSRF 校验不匹配" }))
          return
        }
        try {
          const account = await verifyAndBuildAccount(payload.token, {
            fetchImpl,
            source: "isolated-web",
          })
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            Connection: "close",
          })
          res.end(JSON.stringify({ ok: true, accountId: account.accountId }), () => {
            // 等待响应完整送达浏览器并让页面渲染成功提示后再关闭本地服务，避免截断响应触发 Failed to fetch
            finishAfterFlush(account)
          })
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" })
          res.end(JSON.stringify({ ok: false, error: err?.message ?? String(err) }))
        }
        return
      }

      if (
        req.method === "GET" &&
        (reqUrl.pathname === "/scix/auth/callback" || reqUrl.pathname === "/callback")
      ) {
        const givenState = reqUrl.searchParams.get("state") || ""
        if (!givenState || !safeTokenEqual(givenState, eduState)) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
          res.end(renderCallbackResultHtml(false, "登录状态校验失败", "缺少授权 state 或校验不匹配，请关闭窗口后重新发起登录。"))
          return
        }
        const directToken =
          reqUrl.searchParams.get("token") ||
          reqUrl.searchParams.get("brmToken") ||
          reqUrl.searchParams.get("access_token")
        const tempCode = reqUrl.searchParams.get("temp_code") || reqUrl.searchParams.get("code")
        try {
          const rawTok = directToken || (await exchangeTempCode(tempCode, { fetchImpl }))
          const account = await verifyAndBuildAccount(rawTok, {
            fetchImpl,
            source: directToken ? "isolated-callback" : "isolated-edu",
          })
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            Connection: "close",
          })
          res.end(
            renderCallbackResultHtml(true, "登录成功", `已绑定玻尔账号 ${account.accountId}，可返回 Magpie。`),
            () => {
              finishAfterFlush(account)
            },
          )
        } catch (err) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
          res.end(renderCallbackResultHtml(false, "登录失败", String(err?.message ?? err)))
        }
        return
      }

      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("Not Found")
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" })
      res.end(String(err?.message ?? err))
    }
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  server.unref?.()

  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  const localUrl = `http://127.0.0.1:${port}/`

  let browserHandle
  try {
    browserHandle = await launchBrowser({ url: localUrl, env, signal })
  } catch (err) {
    try {
      server.closeAllConnections?.()
      server.close()
    } catch {}
    throw err
  }

  let closeServerDone = false
  const closeAll = async () => {
    if (!closeServerDone) {
      closeServerDone = true
      try {
        server.closeAllConnections?.()
        server.close()
      } catch {}
    }
    await browserHandle.close()
  }

  return {
    url: localUrl,
    opened: browserHandle.ok === true,
    method: "auto",
    instructions:
      browserHandle.ok === true
        ? "已在独立隔离窗口打开玻尔·科学空间登录页（支持微信扫码、手机验证码、邮箱、CARSI 高校与企业登录），新账号不会与日常浏览器串号。"
        : `请在独立/无痕浏览器窗口打开以下地址完成玻尔扫码或网页登录：${localUrl}`,
    async callback(_code, { signal: cbSignal } = {}) {
      let timeoutTimer = null
      const effectiveSignal =
        cbSignal && signal ? AbortSignal.any([signal, cbSignal]) : cbSignal ?? signal

      const onAbort = () => finishWith({ type: "failed", error: "登录已取消" })
      if (effectiveSignal) {
        if (effectiveSignal.aborted) onAbort()
        else effectiveSignal.addEventListener("abort", onAbort, { once: true })
      }

      // 不在 browserHandle.onExit 时提前关闭回调服务：Windows 上 Edge/Chrome 启动器可能
      // 拉起真实浏览器子进程后立刻退出父进程，提前停服会导致用户在窗口内完成登录后提交
      // /auth/complete 报 Failed to fetch。由登录成功、Magpie 取消信号或超时统一收尾。
      timeoutTimer = startTimer(() => {
        finishWith({ type: "failed", error: "等待玻尔扫码/网页登录超时，请重试" })
      }, loginTimeoutMs)
      timeoutTimer.unref?.()

      try {
        return await accountPromise
      } finally {
        stopTimer(timeoutTimer)
        stopTimer(flushTimer)
        flushTimer = null
        effectiveSignal?.removeEventListener?.("abort", onAbort)
        await closeAll()
      }
    },
  }
}

export const _internal = {
  TEMP_PREFIX,
  REQUIRED_BROWSER_FLAGS,
  DAILY_PROFILE_PATTERNS,
  activeTimers: () => liveTimers.size,
}
