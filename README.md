# 玻尔·科学空间（Bohrium Science Space）Magpie 插件

将本机「[玻尔·科学空间](https://www.bohrium.com)」（`com.bohrium.scix`）接入 [Magpie](https://usemagpie.ai) 与 OpenCode，符合 `@magpie-community` 社区插件规范。

- **包名**：`@magpie-community/opencode-bohrium-auth`
- **Provider ID**：`bohrium`
- **显示名称**：`玻尔·科学空间`

---

## 本地版说明（0.1.0-local.1）

本仓库是 `Yakap168/magpie-bohrium-scix` 的本地 fork，修复了玻尔客户端 0.11.8 协议升级后的两个问题：

- `POST /llm/chat/completions` 与 `/llm/responses` 现在会带上 `?tag=shrimp-brain-v2`；
- 每个请求生成 `X-SciX-Execution`（base64url JSON，含 `scenario: "local_agent"`、`purpose: "agent"`、`version: 1` 与一组 UUID），解决上游 `400 invalid request` 与无执行上下文时的 128 KB 兜底 `413`。

插件以本地路径安装时 Magpie 不会自动更新覆盖（`autoUpdate: "off"`）。

---

## 核心特性

1. **隔离窗口扫码 / 网页登录与多账号防串号**
   - 默认提供「隔离窗口扫码 / 网页登录」入口：每次点击登录自动创建一次性独立 Chromium 配置目录（`--user-data-dir`）并启动本地回环安全页（`127.0.0.1`），内嵌玻尔官方登录组件（支持微信扫码、手机验证码、邮箱、账号密码、CARSI 高校联盟、企业版、Apple 登录）。
   - 绝不读取或污染日常 Chrome / Edge 会话，添加第 2、第 3 个账号不会串回旧号；即使不同账号昵称相同，仍以 `昵称 (uid)` 唯一区分。
   - 同时支持**一键只读导入本机「玻尔·科学空间」客户端登录态**（自动扫描 `%LOCALAPPDATA%\com.bohrium.scix\.cookies` / macOS `Application Support` / Linux `.local/share`）、**粘贴 `brmToken`** 与 `magpie accounts import bohrium <file>` 批量文件导入。
   - **自动无感续期**：基于 `/platform-gateway/v1/account/refresh_token` 提前续期 90 天 RS256 JWT（单飞去重 + OpenCode SDK `{ path: { id }, body }` 持久化）。实测续期不会吊销原桌面端令牌，桌面客户端可同时在线。

2. **实时模型拉取、权限预检与光子倍率标注**
   - 实时请求 Sigma 科学空间目录 `/bohrapi/v1/sigma-search/api/v1/scix/llm/models?tag=shrimp-brain-v2`。
   - 并发调用 `/llm/billing/preflight` 逐模型核验当前账号权限，自动剔除无权限、禁用及默认隐藏项。
   - 如实标注每个模型的**光子倍率**（写入 Magpie 原生 `rate` 字段及 `tag` 徽章，如 `0.3x 光子`、`1x 光子`、`2x 光子`）、真实上下文窗口（`1M` / `1.05M`）、最大输出长度与推理强度档位（`low` / `high` / `max`）。

3. **原生工具调用、推理流透传与多模态 / 全局 Vision 协同（重点兼容 DeepSeek Harness / Antigravity 等 Agent 客户端）**
   - 原生透传 OpenAI Chat Completions 流式 SSE 与非流式请求、工具调用（`tools` / `strict` JSON Schema / 对象与字符串 `tool_choice` / `delta.tool_calls`）以及思维链流（`reasoning_content`）。
   - **Agent 框架专项兼容（如 DeepSeek Harness / Antigravity / OpenCode）**：
     - 自动将 `minimal` / `medium` / `xhigh` 等推理强度折算为目标模型真实支持的最近档位，并读取 `x-magpie-effort` 头；
     - 对推理模型的小额 `max_tokens` 探针请求自动抬升安全下限，防止 `reasoning_tokens` 耗尽配额导致空正文；
     - 按账号隔离缓存并回填多轮工具调用中的 `reasoning_content`，自动剥离 `cache_control` 等非标准字段，并将工具返回的截图拆分为紧邻的多模态消息；
     - 可选开启网关侧「适配客户端框架身份提示词」开关。
   - **多模态分流**：目录声明支持 `image` 的多模态模型（如 `kimi-k3`、`kimi-k3.1-pro`）原生直传图片（兼容 `image_url`、`input_image`、Anthropic `base64` 图片）；纯文本模型（如 `dsflash-high`、`dspro-high`）如实声明 `input: ["text"]`，自动走 **Magpie 全局 Vision** 识图兜底。

4. **订阅等级、光子分桶、智能号池切换与签到**
   - 汇总 `/platform-gateway/v1/benefits/quota/info`、`/platform-gateway/v1/membership/info`、`/bohrapi/v1/account/user/integral` 与 `/brm/v1/wallet/info`：
     - 主窗口「总可用光子」直接驱动 Magpie 多账号池智能路由（光子耗尽时 `used=100%`，请求侧遇到 `insufficient_balance` / 光子不足自动转 `429 + Retry-After` 立即切到号池下一账号）；
     - 折叠区（`aside: true`）展示「会员周期光子」「赠送/加油包光子」「机构共享光子」明细桶。
   - 实现 `auth.checkin`：
     - **CARSI 高校登录账号**：自动检查并领取每日专属 **300 光子**（`/bohrapi/v1/account/user/integral_receive?eventSubject=carsiLogin`）；
     - **首次登录客户端福利**：自动幂等核验并补领客户端首次光子奖励；
     - **普通非 CARSI 账号**：因玻尔网页端普适每日 200 光子签到已下线，如实返回 `ineligible` 说明原因，绝不伪造领取结果。

---

## 安装与使用

```bash
# 1. 从 GitHub 或本地克隆目录安装插件
magpie plugin add github:Yakap168/magpie-bohrium-scix
# 或从本地目录安装：
# magpie plugin add /path/to/magpie-bohrium-scix

# 2. 登录账号（可选：隔离窗口扫码登录 / 导入本机客户端登录态 / 粘贴 brmToken）
magpie plugin login bohrium            # 交互选择登录方式
magpie plugin login bohrium 2          # 直接选第 2 种：只读导入本机客户端当前账号，不弹窗

# 3. 查看实时拉取的模型目录、测试连通性与查询光子额度
magpie provider bohrium                # 该提供方的实时模型列表（即 bohrium/<model>）
magpie provider test bohrium           # 发一条极小的真实对话请求验证全链路
magpie accounts --json                 # 「总可用光子 / 会员周期光子 / 赠送光子」分桶
```

> `magpie models` 接受的是**agent** 名（如 `magpie models codex`），不是 provider 名；查 provider 的模型请用 `magpie provider <id>` 或 `magpie provider models <id>`。

多账号号池：重复执行 `magpie plugin login bohrium`（或在 Magpie 界面点击「添加账号」），选择「隔离窗口扫码 / 网页登录」即可安全添加多个玻尔账号，Magpie 会根据剩余光子自动轮询与故障切换。

---

## 插件选项（Plugin Options）

| 选项 Key | 中文名称 | 默认值 | 说明 |
|---|---|---|---|
| `low_multiplier_only` | 仅标准及低倍率模型（≤ 1x 光子） | `false` | 只列出 ≤ 1x 光子倍率的模型（如 `0.3x` `dsflash-high`、`1x` `dspro-high`），并在本地拦截 > 1x 请求 |
| `include_hidden_models` | 显示平台内部别名模型 | `false` | 同时列出当前账号有权限调用的内部别名模型（如 `standard`、`advanced`、`vision`） |
| `adapt_harness_prompt` | 适配客户端框架身份提示词 | `false` | 隐去系统提示词中 `Antigravity` / `DeepSeek Harness` 的自报身份行，保留全部业务指令、路径与工具 |

---

## 开发与测试

需要 Node.js >= 22（核心插件零外部 npm 依赖），Python 3.10+（仅用于可选的 pytest 与端到端自检脚本）。三层测试全部零残留：

```bash
# 1. 插件导出契约与官方 UA 合规检查 + Node 离线单元测试（纯离线，不打网络）
npm run check
npm test

# 2. Python pytest 冒烟测试（离线，可选）
# 建议使用独立虚拟环境（uv 或 python -m venv）安装 requirements.txt 后运行：
PYTHONDONTWRITEBYTECODE=1 PYTHONUTF8=1 pytest tests/ -q -p no:cacheprovider

# 3. 端到端真机网关自检（需已通过 magpie plugin add 安装并登录 bohrium，会消耗少量光子）
python scripts/selftest.py
# 或并入 pytest 一起跑（默认跳过，避免误耗光子）：
BOHRIUM_E2E=1 PYTHONDONTWRITEBYTECODE=1 PYTHONUTF8=1 pytest tests/ -q -p no:cacheprovider
```

### 支持的环境变量

| 环境变量 | 说明 |
|---|---|
| `BOHRIUM_SCIX_COOKIES` | 指定桌面客户端 `.cookies` 文件路径（覆盖默认平台路径） |
| `BOHRIUM_LOGIN_BROWSER` | 指定隔离窗口使用的 Chromium 系浏览器可执行文件路径 |
| `BOHRIUM_NO_ISOLATED_WINDOW` / `MAGPIE_NO_OPEN` | 设为 `1` 时禁用自动弹出隔离窗口，仅输出本地登录 URL |
| `BOHRIUM_NODE` | 测试时指定 Node.js >= 22 可执行文件路径（默认取 `PATH` 中的 `node`） |
| `MAGPIE_BIN` | `scripts/selftest.py` 使用的 `magpie` 可执行文件路径 |
| `MAGPIE_ADDR` | 覆盖本机 Magpie 网关地址（`host:port`，默认读取 `magpie status --json`） |

---

## 免责声明与许可

- 本项目为非官方社区插件，与玻尔（Bohrium / 深势科技）无官方隶属关系，请遵守平台服务条款并合理使用自有账号。
- 基于 [MIT License](./LICENSE) 开源。
