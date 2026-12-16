"""离线冒烟测试：包清单一致性、导出面文件、源码合规规则与文档命令是否与实际安装面吻合。"""

import json
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
SRC_FILES = ["index.mjs", *(f"src/{p.name}" for p in sorted((ROOT / "src").glob("*.mjs")))]


def read(rel):
    return (ROOT / rel).read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def pkg():
    return json.loads(read("package.json"))


def test_package_manifest_is_coherent(pkg):
    assert pkg["name"] == "@magpie-community/opencode-bohrium-auth"
    assert pkg["type"] == "module"
    assert pkg["main"] == "./opencode.mjs"
    assert pkg["exports"]["."] == "./opencode2.mjs"
    assert pkg["engines"]["node"].endswith("22") or ">=" in pkg["engines"]["node"]


def test_every_shipped_file_exists(pkg):
    for entry in pkg["files"]:
        assert (ROOT / entry).exists(), f"package.json files 列出了不存在的 {entry}"
    assert "src/" in pkg["files"]
    assert "tests/" not in pkg["files"] and "scripts/" not in pkg["files"], "开发文件不应随包发布"


def test_registry_entry_declares_provider(pkg):
    reg = json.loads(read("registry-entry.json"))
    assert reg["package"] == pkg["name"]
    assert reg["providers"] == ["bohrium"]
    assert set(reg["summary"]) == {"zh", "en"}
    assert reg["summary"]["zh"] and reg["summary"]["en"]


def test_magpie_block_has_icon_and_summary(pkg):
    assert pkg["magpie"]["icon"].startswith("data:image/png;base64,")
    assert pkg["magpie"]["name"] == "玻尔·科学空间"
    assert set(pkg["magpie"]["summary"]) == {"zh", "en"}


@pytest.mark.parametrize("rel", SRC_FILES)
def test_source_hygiene(rel):
    content = read(rel)
    assert "plugin-market.json" not in content, f"{rel} 不得写入宿主缓存 plugin-market.json"
    assert not re.search(r"""["'`]?User-Agent["'`]?\s*:\s*["'`]magpie""", content, re.I), f"{rel} 不得发送 magpie UA"
    assert not re.search(r"""["'`]?User-Agent["'`]?\s*:\s*["'`]node""", content, re.I), f"{rel} 不得发送 node UA"


def test_outbound_headers_never_duplicate_underscored_names():
    """回归：出站请求头必须以大小写不敏感的方式合并（曾导致上游 400 unsupported Content-Type）。"""
    content = read("src/constants.mjs")
    assert "headers.set(" in content, "buildUpstreamHeaders 应通过 Headers.set 逐项写入"
    assert "new Headers(extra)" not in content, "new Headers(obj) 会把同名异大小写键合并成 'a, b'"
