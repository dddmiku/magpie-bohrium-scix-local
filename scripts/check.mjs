// 合规自检脚本：校验 OpenCode 1.x / 2.x 导出面、package.json 字段与官方客户端 User-Agent 规则。

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function assert(cond, msg) {
  if (!cond) {
    console.error(`[FAIL] ${msg}`)
    process.exit(1)
  }
}

// 1. 校验 package.json 与 registry-entry.json
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
const reg = JSON.parse(fs.readFileSync(path.join(root, "registry-entry.json"), "utf8"))
assert(pkg.name === "@magpie-community/opencode-bohrium-auth", "package.json name 必须符合 @magpie-community 规范")
assert(pkg.main === "./opencode.mjs", "package.json main 必须指向 ./opencode.mjs")
assert(pkg.exports?.["."] === "./opencode2.mjs", "package.json exports['.'] 必须指向 ./opencode2.mjs")
assert(typeof pkg.magpie?.icon === "string" && pkg.magpie.icon.startsWith("data:image/png;base64,"), "缺少内嵌 PNG 图标")
assert(Array.isArray(reg.providers) && reg.providers.includes("bohrium"), "registry-entry.json providers 必须声明 bohrium")

// 2. 校验 OpenCode 1.x 导出面（只能导出插件函数，不能暴露非函数杂项）
const v1 = await import(new URL("../opencode.mjs", import.meta.url).href)
const v1Keys = Object.keys(v1)
assert(v1Keys.length === 1 && typeof v1.BohriumPlugin === "function", "opencode.mjs 只能导出单个插件函数 BohriumPlugin")

const hooks = await v1.BohriumPlugin({})
assert(typeof hooks.config === "function", "缺少 config 钩子")
assert(hooks.provider?.id === "bohrium" && typeof hooks.provider.models === "function", "缺少 provider.models 钩子")
assert(hooks.auth?.provider === "bohrium", "auth.provider 必须为 bohrium")
assert(typeof hooks.auth.loader === "function", "缺少 auth.loader 钩子")
assert(typeof hooks.auth.refresh === "function", "缺少 auth.refresh 钩子")
assert(typeof hooks.auth.usage === "function", "缺少 auth.usage 钩子")
assert(typeof hooks.auth.checkin === "function", "缺少 auth.checkin 钩子")
assert(typeof hooks.auth.import === "function", "缺少 auth.import 钩子")
assert(Array.isArray(hooks.auth.options) && hooks.auth.options.length >= 3, "auth.options 必须声明插件开关")
for (const opt of hooks.auth.options) {
  assert(
    typeof opt.key === "string" && /^[a-z0-9_-]{1,40}$/.test(opt.key),
    `auth.options[].key 必须符合 Magpie 宿主正则 /^[a-z0-9_-]{1,40}$/: ${opt.key}`,
  )
}

const cfg = {}
await hooks.config(cfg)
const modelCount = Object.keys(cfg.provider?.bohrium?.models ?? {}).length
assert(modelCount >= 4, "未登录静态模型列表不能为空")

// 3. 校验 OpenCode 2.x 桥接导出面
const v2 = await import(new URL("../opencode2.mjs", import.meta.url).href)
assert(
  v2.default?.id === pkg.name && typeof v2.default?.setup === "function",
  "opencode2.mjs 默认导出必须包含 { id, setup(ctx) }",
)

// 4. 校验源码中无违规 User-Agent 也没写宿主私有缓存
const srcFiles = ["index.mjs", ...fs.readdirSync(path.join(root, "src")).map((f) => `src/${f}`)]
for (const rel of srcFiles) {
  const content = fs.readFileSync(path.join(root, rel), "utf8")
  assert(!content.includes("plugin-market.json"), `${rel} 禁止写入宿主缓存 plugin-market.json`)
  assert(!/["'`]?User-Agent["'`]?\s*:\s*["'`]magpie/i.test(content), `${rel} 禁止发送 magpie User-Agent`)
  assert(!/["'`]?User-Agent["'`]?\s*:\s*["'`]node/i.test(content), `${rel} 禁止发送 node User-Agent`)
}

console.log(`[OK] check passed: ${pkg.name}@${pkg.version}, bootstrapModels=${modelCount}`)
