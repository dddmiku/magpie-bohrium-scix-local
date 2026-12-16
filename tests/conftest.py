"""pytest 公共配置：把 scripts/ 放进导入路径，并定位 Node 运行时。"""

import os
import shutil
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

def find_node():
    """定位 Node 运行时：BOHRIUM_NODE 环境变量 > PATH 上的 node。"""
    override = os.environ.get("BOHRIUM_NODE")
    if override and Path(override).is_file():
        return override
    return shutil.which("node")


@pytest.fixture(scope="session")
def node():
    exe = find_node()
    if not exe:
        pytest.skip("未找到 Node 运行时（可用 BOHRIUM_NODE 指定）")
    return exe
