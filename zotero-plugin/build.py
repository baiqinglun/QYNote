#!/usr/bin/env python3
"""打包 Zotero 插件为 .xpi（manifest.json、bootstrap.js 等置于归档根目录）。

用法：
    python zotero-plugin/build.py

产物：zotero-plugin/qynote-zotero.xpi（输出绝对路径与 SHA256，便于核对是否装的是新包）
"""

from __future__ import annotations

import hashlib
import json
import pathlib
import zipfile

PLUGIN_DIR = pathlib.Path(__file__).resolve().parent
OUT = PLUGIN_DIR / "qynote-zotero.xpi"
# .xpi 内路径必须使用 POSIX 正斜杠（Windows 上亦然）
FILES = [
    "manifest.json",
    "bootstrap.js",
    "prefs.js",
    "icon.png",
    "locale/zh-CN/qynote.ftl",
    "locale/en-US/qynote.ftl",
]


def validate_manifest(manifest_path: pathlib.Path) -> None:
    """校验 manifest.json 符合 Zotero 7–10 插件规范。"""
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception as err:
        raise SystemExit(f"manifest.json 解析失败：{err}") from err

    if not isinstance(data, dict):
        raise SystemExit("manifest.json 根节点必须是对象")
    if data.get("manifest_version") != 2:
        raise SystemExit("manifest.json 的 manifest_version 必须为 2")
    if "id" in data:
        raise SystemExit("manifest.json 不应包含顶层 id（应写在 applications.zotero.id）")

    zotero_app = data.get("applications", {}).get("zotero")
    if not isinstance(zotero_app, dict):
        raise SystemExit("manifest.json 缺少 applications.zotero 对象")
    for key in ("id", "update_url", "strict_min_version", "strict_max_version"):
        value = zotero_app.get(key)
        if not isinstance(value, str) or not value.strip():
            raise SystemExit(f"manifest.json 缺少有效的 applications.zotero.{key}")
    if not zotero_app["update_url"].startswith("https://"):
        raise SystemExit("manifest.json 中 applications.zotero.update_url 必须使用 https://")


def main() -> None:
    missing = [name for name in FILES if not (PLUGIN_DIR / name).exists()]
    if missing:
        raise SystemExit(f"缺少插件文件：{', '.join(missing)}")

    validate_manifest(PLUGIN_DIR / "manifest.json")

    # 固定时间戳，保证同样输入产出同样包（便于校验）
    fixed_time = (2026, 12, 1, 0, 0, 0)
    with zipfile.ZipFile(OUT, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
        for name in FILES:
            arcname = pathlib.PurePosixPath(name).as_posix()
            info = zipfile.ZipInfo(arcname, date_time=fixed_time)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            bundle.writestr(info, (PLUGIN_DIR / name).read_bytes())

    digest = hashlib.sha256(OUT.read_bytes()).hexdigest()
    print(f"已生成：{OUT}")
    print(f"大小  ：{OUT.stat().st_size} 字节")
    print(f"SHA256：{digest}")
    print("提示：安装前请先卸载 Zotero 中旧版 QYNote 插件，再从文件安装本 .xpi。")


if __name__ == "__main__":
    main()
