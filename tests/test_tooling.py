"""开发脚本与 Node 套件的冒烟测试：selftest 辅助函数、抓包脚本脱敏，以及把 Node 离线套件纳入 pytest 一次跑完。"""

import subprocess
from pathlib import Path

import pytest

import cdp_capture
import selftest


# ---------- selftest 辅助函数 -------------------------------------------------------------------------------------


def test_parse_sse_skips_comments_done_and_garbage():
    text = (
        ": heartbeat\n\n"
        'data: {"choices":[{"delta":{"content":"P"}}]}\n\n'
        "data: not-json\n\n"
        'data: {"choices":[{"delta":{"content":"ONG"}}]}\n\n'
        "data: [DONE]\n\n"
    )
    assert selftest.parse_sse(text) == [
        {"choices": [{"delta": {"content": "P"}}]},
        {"choices": [{"delta": {"content": "ONG"}}]},
    ]


def test_stream_text_collects_content_reasoning_and_tool_names():
    chunks = [
        {"choices": [{"delta": {"content": None, "reasoning_content": "think "}}]},
        {"choices": [{"delta": {"content": "Hel"}}]},
        {"choices": [{"delta": {"content": "lo", "tool_calls": [{"function": {"name": "ping"}}]}}]},
        {"choices": [{"delta": {"tool_calls": [{"function": {"name": "ping"}}, {"function": {"name": "pong"}}]}}]},
    ]
    content, reasoning, tools = selftest.stream_text(chunks)
    assert content == "Hello"
    assert reasoning == "think "
    assert tools == ["ping", "pong"], "同一工具名只记一次，且保持首次出现顺序"


def test_gateway_address_prefers_env_override():
    env = {"MAGPIE_ADDR": "127.0.0.1:9999"}
    assert selftest.gateway_address({"running": True, "addr": "127.0.0.1:3425"}, env=env) == "127.0.0.1:9999"
    assert selftest.gateway_address('{"running": true, "addr": "127.0.0.1:3425"}') == "127.0.0.1:3425"


def test_gateway_address_refuses_stopped_gateway():
    with pytest.raises(RuntimeError, match="未运行"):
        selftest.gateway_address({"running": False, "addr": "127.0.0.1:3425"})


def test_find_plugin_entry_matches_by_id_or_directory():
    data = {
        "providers": [
            {"id": "workbuddy", "spec": "/path/to/other"},
            {"id": "bohrium", "spec": "/path/to/magpie-bohrium-scix"},
        ]
    }
    assert selftest.find_plugin_entry(data)["id"] == "bohrium"
    # 纯按目录名匹配（通过 spec 字段）
    by_dir = {"providers": [{"id": "custom-id", "spec": "/opt/plugins/magpie-bohrium-scix"}]}
    assert selftest.find_plugin_entry(by_dir)["id"] == "custom-id"
    assert selftest.find_plugin_entry({"providers": [{"id": "zcode", "spec": "x"}]}) is None


def test_find_account_and_photon_left():
    data = [
        {"agent": "codex", "windows": [{"name": "30 days", "display": "1 / 2"}]},
        {"agent": "bohrium", "windows": [{"name": "总可用光子", "display": "2 / 19,000 光子（剩 18,998）"}]},
    ]
    assert selftest.photons_left(selftest.find_account(data)) == 18998
    assert selftest.photons_left({"windows": [{"name": "光子余额", "display": "1 光子"}]}) is None, "取不到时返回 None，不伪造"


# ---------- 抓包脚本脱敏 -------------------------------------------------------------------------------------------


def test_redact_keeps_only_token_edges():
    token = "eyJ" + "a" * 30 + "." + "b" * 20 + ".sig"
    out = cdp_capture.redact(f"Bearer {token}")
    assert token not in out
    assert out.startswith("Bearer eyJaaaaaa") and out.endswith("sig")


def test_redact_headers_only_touches_secret_headers():
    out = cdp_capture.redact_headers(
        {
            "authorization": "Bearer eyJ" + "a" * 30,
            "cookie": "session_id=raw-non-jwt-secret-value-123456",
            "content-type": "application/json",
        }
    )
    assert out["content-type"] == "application/json"
    assert "a" * 30 not in out["authorization"]
    assert "raw-non-jwt-secret-value-123456" not in out["cookie"]


# ---------- Node 套件与合规检查 ------------------------------------------------------------------------------------

ROOT = Path(selftest.__file__).resolve().parent.parent


def _run_node(node, *args):
    proc = subprocess.run(
        [node, *args],
        cwd=ROOT,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=300,
    )
    return proc.returncode, proc.stdout + proc.stderr


def test_contract_check_script(node):
    code, output = _run_node(node, "scripts/check.mjs")
    assert code == 0, output
    assert "[OK] check passed" in output


def test_node_offline_suite(node):
    code, output = _run_node(node, "--test", "tests/plugin.test.mjs")
    assert code == 0, output
    assert "fail 0" in output
