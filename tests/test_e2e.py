"""端到端真机网关测试：仅在显式开启时运行（会消耗少量光子）。

    $env:BOHRIUM_E2E = '1'; .venv\\Scripts\\python.exe -m pytest tests\\ -q -p no:cacheprovider

前置：已 `magpie plugin add <本目录>` 并登录 bohrium，且 magpie 网关在本机运行。
"""

import os
import sys

import pytest

import selftest

pytestmark = pytest.mark.skipif(
    os.environ.get("BOHRIUM_E2E") != "1",
    reason="端到端测试需设置 BOHRIUM_E2E=1（会真实调用玻尔网关并消耗光子）",
)


def test_selftest_end_to_end(capsys):
    code = selftest.main([])
    out = capsys.readouterr().out
    assert code == 0, out
    assert "✗" not in out
