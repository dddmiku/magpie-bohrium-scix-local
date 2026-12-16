"""端到端真机网关自检：通过已安装的 magpie 与本插件，验证「安装 → 登录 → 模型目录 → 额度 → 推理 → 工具调用 → 多模态 → 错误映射」全链路。

用法（需已 `magpie plugin add <本目录>` 并登录 bohrium）：
    python scripts/selftest.py [--model bohrium/dsflash-high] [--image-model bohrium/kimi-k3] [--skip-image] [--json]

只用标准库，不读取任何凭据文件：CLI 走 `magpie` 子命令，推理请求发往本机网关回环地址
（`magpie status --json` 给出，或 MAGPIE_ADDR=host:port）。任何一步失败则退出码为 1。
"""

import argparse
import base64
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

PROVIDER = "bohrium"
PLUGIN_DIR_NAME = "magpie-bohrium-scix"
DEFAULT_MODEL = "bohrium/dsflash-high"
DEFAULT_IMAGE_MODEL = "bohrium/kimi-k3"
CLI_TIMEOUT = 240

# 1x1 红色 PNG，用于多模态直传冒烟（不依赖外部图片文件）
_1X1_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="
)


# ---------- 基础设施 -----------------------------------------------------------------------------------------------


def find_magpie():
    """定位 magpie 可执行文件（Windows 上是 magpie.com）。"""
    exe = os.environ.get("MAGPIE_BIN") or shutil.which("magpie")
    if not exe:
        raise FileNotFoundError("未找到 magpie 可执行文件（可用 MAGPIE_BIN 指定）")
    return exe


def run_magpie(args, timeout=CLI_TIMEOUT):
    """运行一条 magpie 子命令，返回 (退出码, stdout, stderr)。stdin 关闭以免交互提示挂起。"""
    proc = subprocess.run(
        [find_magpie(), *args],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
    return proc.returncode, proc.stdout, proc.stderr


def gateway_address(status_json, env=None):
    """从 `magpie status --json` 解析网关 host:port；MAGPIE_ADDR 优先。"""
    env = os.environ if env is None else env
    override = (env.get("MAGPIE_ADDR") or "").strip()
    if override:
        return override
    data = json.loads(status_json) if isinstance(status_json, str) else (status_json or {})
    if not data.get("running"):
        raise RuntimeError("magpie 网关未运行（magpie status 显示 running=false）")
    addr = (data.get("addr") or "").strip()
    if not addr:
        raise RuntimeError("magpie status 未给出网关地址")
    return addr


def parse_sse(text):
    """把 SSE 文本解析为 data 载荷列表：忽略注释行与 [DONE]，无法解析的行跳过。"""
    out = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if not payload or payload == "[DONE]":
            continue
        try:
            out.append(json.loads(payload))
        except ValueError:
            continue
    return out


def stream_text(chunks):
    """拼接流式分片中的正文（content）与思维链（reasoning_content），并收集工具调用名。"""
    content, reasoning, tools = [], [], []
    for chunk in chunks:
        for choice in chunk.get("choices") or []:
            delta = choice.get("delta") or {}
            if isinstance(delta.get("content"), str):
                content.append(delta["content"])
            if isinstance(delta.get("reasoning_content"), str):
                reasoning.append(delta["reasoning_content"])
            for call in delta.get("tool_calls") or []:
                name = ((call.get("function") or {}).get("name") or "").strip()
                if name and name not in tools:
                    tools.append(name)
    return "".join(content), "".join(reasoning), tools


def post_gateway(addr, path, body, timeout=180):
    """向本机网关发送 JSON POST，返回 (状态码, 响应文本)。绕过系统代理，回环地址直连。"""
    url = f"http://{addr}{path}"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        method="POST",
        headers={"Content-Type": "application/json", "Accept": "application/json"},
    )
    try:
        with opener.open(req, timeout=timeout) as res:
            return res.status, res.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as err:
        return err.code, err.read().decode("utf-8", "replace")


def find_plugin_entry(plugin_list_json):
    """在 `magpie plugin list --json` 的 providers 中找到本插件（按目录名）登记的 bohrium 提供方。"""
    data = json.loads(plugin_list_json) if isinstance(plugin_list_json, str) else plugin_list_json
    for item in (data or {}).get("providers") or []:
        if not isinstance(item, dict):
            continue
        source = str(item.get("source") or item.get("path") or item.get("plugin") or item.get("spec") or "")
        if str(item.get("id") or item.get("provider") or "") == PROVIDER or source.endswith(PLUGIN_DIR_NAME):
            return item
    return None


def find_account(accounts_json):
    """在 `magpie accounts --json` 中找到 bohrium 的账号条目（agent 形如 plugin:bohrium）。"""
    data = json.loads(accounts_json) if isinstance(accounts_json, str) else accounts_json
    for item in data or []:
        if isinstance(item, dict) and PROVIDER in str(item.get("agent") or ""):
            return item
    return None


def photons_left(account):
    """从账号条目的主窗口 display 中读取剩余光子数（取不到返回 None，不伪造）。"""
    for window in (account or {}).get("windows") or []:
        if window.get("name") == "总可用光子":
            display = str(window.get("display") or "")
            marker = display.rfind("剩 ")
            if marker >= 0:
                digits = "".join(ch for ch in display[marker + 2 :] if ch.isdigit())
                if digits:
                    return int(digits)
    return None


# ---------- 自检步骤 -----------------------------------------------------------------------------------------------


class Report:
    def __init__(self):
        self.steps = []

    def add(self, name, ok, detail=""):
        self.steps.append({"step": name, "ok": bool(ok), "detail": detail})
        mark = "✓" if ok else "✗"
        print(f"  {mark} {name}" + (f"  · {detail}" if detail else ""), flush=True)
        return ok

    @property
    def failed(self):
        return [s for s in self.steps if not s["ok"]]


def step_plugin_registered(report):
    code, out, err = run_magpie(["plugin", "list", "--json"])
    if code != 0:
        return report.add("插件已通过 magpie plugin add 安装", False, f"magpie plugin list 退出码 {code}: {err.strip()[-200:]}")
    entry = find_plugin_entry(out)
    if not entry:
        return report.add("插件已通过 magpie plugin add 安装", False, "plugin list 中未找到 bohrium 提供方")
    return report.add("插件已通过 magpie plugin add 安装", True, f"提供方 {PROVIDER} 已登记")


def step_models(report):
    """拉取实时模型目录，返回模型 id 列表（失败返回空列表）。"""
    code, out, err = run_magpie(["provider", "models", PROVIDER])
    if code != 0:
        report.add("实时模型目录拉取", False, f"退出码 {code}: {err.strip()[-200:]}")
        return []
    models = [line.split()[0] for line in out.splitlines() if line.strip().startswith(f"{PROVIDER}/")]
    if not models:
        report.add("实时模型目录拉取", False, "未列出任何 bohrium/<model>")
        return []
    report.add("实时模型目录拉取", True, f"{len(models)} 个: {', '.join(m.split('/', 1)[1] for m in models)}")
    return models


def query_account():
    """读取 bohrium 的账号额度条目（不含报告行）；CLI 失败或未登录时返回 None。"""
    code, out, err = run_magpie(["accounts", "--json"])
    if code != 0:
        return None
    try:
        return find_account(out)
    except ValueError:
        return None


def step_usage(report, account):
    """校验账号额度分桶；返回传入的 account（便于调用方复用读数）。"""
    if not account:
        report.add("光子额度分桶查询", False, "accounts 中未找到 bohrium 账号（是否已登录？）")
        return None
    names = [w.get("name") for w in account.get("windows") or []]
    left = photons_left(account)
    detail = f"{account.get('plan')} · 剩 {left} 光子" if left is not None else str(account.get("plan"))
    ok = "总可用光子" in names
    report.add("光子额度分桶查询", ok, detail + ("" if ok else " · 缺少主窗口「总可用光子」"))
    return account


def step_provider_test(report):
    code, out, _ = run_magpie(["provider", "test", PROVIDER], timeout=300)
    line = next((ln.strip() for ln in out.splitlines() if "chat" in ln), "")
    return report.add("magpie provider test 连通性探针", code == 0 and "✓" in line, line)


def step_stream_chat(report, addr, model):
    status, text = post_gateway(
        addr,
        "/v1/chat/completions",
        {"model": model, "stream": True, "messages": [{"role": "user", "content": "只回复一个单词：PONG"}]},
    )
    content, reasoning, _ = stream_text(parse_sse(text))
    ok = status == 200 and content.strip() != ""
    return report.add("流式对话（SSE 透传）", ok, f"HTTP {status} · 正文 {len(content)} 字 · 思维链 {len(reasoning)} 字")


def step_tiny_probe(report, addr, model):
    """小额 max_tokens 探针：插件应抬升下限并压低推理档位，保证正文不为空。"""
    status, text = post_gateway(
        addr,
        "/v1/chat/completions",
        {
            "model": model,
            "stream": False,
            "max_tokens": 16,
            "messages": [{"role": "user", "content": "只回复一个单词：PONG"}],
        },
    )
    try:
        content = (json.loads(text).get("choices") or [{}])[0].get("message", {}).get("content") or ""
    except ValueError:
        content = ""
    return report.add("小额探针防截断（max_tokens=16）", status == 200 and content.strip() != "", f"HTTP {status} · 正文 {len(content.strip())} 字")


def step_tool_call(report, addr, model):
    tools = [
        {
            "type": "function",
            "function": {
                "name": "get_weather",
                "description": "查询指定城市的天气",
                "parameters": {
                    "type": "object",
                    "properties": {"city": {"type": "string"}},
                    "required": ["city"],
                },
            },
        }
    ]
    for attempt in range(2):
        status, text = post_gateway(
            addr,
            "/v1/chat/completions",
            {
                "model": model,
                "stream": True,
                "tools": tools,
                "tool_choice": {"type": "function", "function": {"name": "get_weather"}},
                "messages": [{"role": "user", "content": "北京今天天气怎么样？请调用工具查询。"}],
            },
        )
        _, _, names = stream_text(parse_sse(text))
        if status == 200 and "get_weather" in names:
            return report.add("原生工具调用（流式 tool_calls）", True, f"第 {attempt + 1} 次命中 get_weather")
    return report.add("原生工具调用（流式 tool_calls）", False, f"HTTP {status} · 收到工具 {names or '无'}")


def step_bad_request(report, addr, model):
    status, text = post_gateway(addr, "/v1/chat/completions", {"model": model, "messages": []})
    try:
        message = json.loads(text).get("error", {}).get("message", "")
    except ValueError:
        message = text[:120]
    return report.add("非法请求映射为 400", status == 400, f"HTTP {status} · {message[:80]}")


def step_image(report, addr, model):
    data_url = "data:image/png;base64," + base64.b64encode(_1X1_PNG).decode("ascii")
    status, text = post_gateway(
        addr,
        "/v1/chat/completions",
        {
            "model": model,
            "stream": False,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "这张图片是什么颜色？只回答颜色名。"},
                        {"type": "image_url", "image_url": {"url": data_url}},
                    ],
                }
            ],
        },
    )
    try:
        content = (json.loads(text).get("choices") or [{}])[0].get("message", {}).get("content") or ""
    except ValueError:
        content = ""
    ok = status == 200 and content.strip() != ""
    return report.add("多模态图片直传（image_url）", ok, f"HTTP {status} · 正文 {len(content.strip())} 字")


def main(argv=None):
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description="玻尔·科学空间 Magpie 插件端到端网关自检")
    parser.add_argument("--model", default=DEFAULT_MODEL, help=f"文本对话使用的模型（默认 {DEFAULT_MODEL}）")
    parser.add_argument("--image-model", default=DEFAULT_IMAGE_MODEL, help="多模态测试使用的模型")
    parser.add_argument("--skip-image", action="store_true", help="跳过多模态图片测试")
    parser.add_argument("--json", action="store_true", help="结束时额外输出 JSON 结果")
    args = parser.parse_args(argv)

    report = Report()
    started = time.time()
    print(f"玻尔·科学空间 Magpie 插件端到端自检  {time.strftime('%Y-%m-%d %H:%M:%S')}", flush=True)

    addr = ""
    if step_plugin_registered(report):
        step_models(report)
        before = step_usage(report, query_account())
        step_provider_test(report)

        code, out, err = run_magpie(["status", "--json"])
        try:
            addr = gateway_address(out) if code == 0 else ""
        except (RuntimeError, ValueError) as error:
            addr = ""
            report.add("本机网关可达", False, str(error))
        if addr:
            report.add("本机网关可达", True, addr)
        elif code != 0:
            report.add("本机网关可达", False, err.strip()[-200:])

        if addr:
            step_stream_chat(report, addr, args.model)
            step_tiny_probe(report, addr, args.model)
            step_tool_call(report, addr, args.model)
            step_bad_request(report, addr, args.model)
            if not args.skip_image:
                step_image(report, addr, args.image_model)
            after = query_account()
            left_before, left_after = photons_left(before), photons_left(after)
            if left_before is not None and left_after is not None:
                spent = left_before - left_after
                # 网关的额度读数可能是缓存值：读数没变时如实说明，不把「未变化」说成「消耗 0」
                detail = (
                    f"{left_before} → {left_after}（本次自检消耗 {spent} 光子）"
                    if spent > 0
                    else f"{left_before} → {left_after}（读数未变化；小额请求消耗可能低于读数精度或网关读数为缓存值）"
                )
                report.add("光子消耗核算", True, detail)
            else:
                report.add("光子消耗核算", False, "未能读取前后光子余额")

    failed = report.failed
    print(f"\n{len(report.steps) - len(failed)}/{len(report.steps)} 步通过 · 用时 {time.time() - started:.1f}s", flush=True)
    if args.json:
        print(json.dumps({"ok": not failed, "steps": report.steps}, ensure_ascii=False, indent=2))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
