# -*- coding: utf-8 -*-
"""Fetch + prune the pinned drawio webapp into public/drawio/ (offline editor assets).

Usage:
    python scripts/fetch_drawio.py            # download, prune, write public/drawio/
    python -I scripts/fetch_drawio.py         # isolated mode (recommended; stdlib only)

What it does:
1. Downloads the pinned drawio release's ``draw.war`` (the official webapp archive,
   a plain zip) into a fresh temporary directory. GitHub is tried first, then the
   ``drawio/drawio`` release path (same asset, official repo alias) as fallback.
   ``DRAWIO_WAR_URL`` env var overrides both for restricted networks.
2. Safely extracts the archive (zip-slip guarded; extraction targets stay inside
   the temp dir).
3. Prunes everything the embedded editor does not need:
   - war container metadata (META-INF/, WEB-INF/)
   - Service Worker assets (service-worker.js*, workbox-*.js*) - the runtime
     registration in app.min.js is failure-tolerant ("catch"-guarded), a 404 is
     logged and ignored
   - alternative app bundles not used by the embedded editor (integrate/viewer*)
   - development-only sources (js/diagramly/, js/grapheditor/, shapes/, mxgraph/,
     connect/) - they are already bundled inside app.min.js in production
   - junk for embedded offline use (plugins/, templates/, monday-app-association.json,
     video/, demo/ when present)
   - language packs: keeps English (dia.txt) + Simplified/Traditional Chinese
     (dia_zh.txt / dia_zh-tw.txt), drops the other ~50 languages (~13 MB)
4. Writes the result to ``<repo root>/public/drawio/`` and prints a summary.

The output is gitignored (public/drawio/ in .gitignore) - rerun this script after
cloning, or via ``npm run setup:drawio``.
"""

import os
import re
import shutil
import sys
import tempfile
import zipfile
from pathlib import Path
from urllib.request import Request, urlopen

# Pinned stable official release (war asset verified to contain the full webapp).
DRAWIO_VERSION = "v32.8.2"

RELEASE_URLS = [
    f"https://github.com/jgraph/drawio/releases/download/{DRAWIO_VERSION}/draw.war",
    f"https://github.com/drawio/drawio/releases/download/{DRAWIO_VERSION}/draw.war",
]

REPO_ROOT = Path(__file__).resolve().parent.parent
OUTPUT_DIR = REPO_ROOT / "public" / "drawio"

# ---------------------------------------------------------------- prune rules

# Exact top-level paths to drop (war container metadata, SW, integration junk,
# dev-only sources, and design-listed dirs that may or may not exist per release).
PRUNE_EXACT = {
    "META-INF",
    "WEB-INF",
    "service-worker.js",
    "service-worker.js.map",
    "monday-app-association.json",
    # design.md §2: video / demo 目录按存在即删
    "video",
    "demo",
}

# Glob-ish patterns to drop (matched against each entry path).
PRUNE_PATTERNS = [
    r"^workbox-.*\.js(\.map)?$",          # service worker runtime chunks
    r"^plugins(/|$)",                     # demo/opt-in plugins (embedded app never loads them)
    r"^templates(/|$)",                   # template gallery (~16.5 MB, unused in embed mode)
    r"^shapes(/|$)",                      # dev shape sources (bundled in app.min.js)
    r"^mxgraph/src(/|$)",                 # mxGraph dev sources; mxgraph/css common.css is
                                          # runtime-required (editor layout) — keep the rest
    r"^connect(/|$)",                     # Confluence reader helper
    r"^js/diagramly(/|$)",                # dev app sources (bundled in app.min.js)
    r"^js/grapheditor(/|$)",              # dev grapheditor sources (bundled in app.min.js)
    r"^js/integrate\.min\.js$",           # Confluence Cloud app bundle
    r"^js/viewer(-static)?\.min\.js$",    # third-party embedding viewer bundles
    r"^js/embed\.dev\.js$",
    r"^resources/(?!dia\.txt$|dia_zh(-tw)?\.txt$).*",  # keep en + zh + zh-TW only
    r"\.map$",                            # source maps
]

PRUNE_RES = [re.compile(p) for p in PRUNE_PATTERNS]

# Defensive strip of any inline Service Worker registration snippet in index.html
# (no-op for v32.8.2, whose registration lives failure-tolerantly in app.min.js).
SW_SCRIPT_RE = re.compile(
    r"<script\b[^>]*>[^<]*serviceWorker\s*\.\s*register[^<]*</script\s*>", re.S
)


def should_prune(rel_path: str) -> bool:
    parts = rel_path.split("/")
    if parts[0] in PRUNE_EXACT:
        return True
    for pattern in PRUNE_RES:
        if pattern.search(rel_path):
            return True
    return False


def download_war(dest: Path) -> str:
    """Download draw.war to dest; returns the URL that worked."""
    candidates = []
    override = os.environ.get("DRAWIO_WAR_URL")
    if override:
        candidates.append(override)
    candidates.extend(RELEASE_URLS)
    last_error = None
    for url in candidates:
        try:
            print(f"下载 {url} …")
            request = Request(url, headers={"User-Agent": "qynote-fetch-drawio/1.0"})
            with urlopen(request, timeout=600) as response:
                if response.status != 200:
                    raise OSError(f"HTTP {response.status}")
                with open(dest, "wb") as handle:
                    shutil.copyfileobj(response, handle)
            return url
        except Exception as error:  # noqa: BLE001 - report and try next mirror
            last_error = error
            print(f"  失败：{error}")
    raise SystemExit(f"所有下载源均不可用（最后错误：{last_error}）")


def safe_extract(war_path: Path, dest_dir: Path) -> None:
    """Zip-slip guarded extraction of the (untrusted) war archive."""
    with zipfile.ZipFile(war_path) as archive:
        root = dest_dir.resolve()
        for member in archive.infolist():
            if member.is_dir():
                continue
            target = (dest_dir / member.filename).resolve()
            if not str(target).startswith(str(root) + os.sep):
                raise SystemExit(f"归档包含越界路径，已中止：{member.filename}")
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(member) as source, open(target, "wb") as handle:
                shutil.copyfileobj(source, handle)


def prune_dir(root: Path) -> tuple[int, int]:
    """Apply prune rules in place; returns (removed files, removed bytes)."""
    removed_files = 0
    removed_bytes = 0
    for path in sorted(root.rglob("*"), reverse=True):
        if not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        if should_prune(rel):
            removed_bytes += path.stat().st_size
            removed_files += 1
            path.unlink()
    # 清理因删除产生的空目录
    for path in sorted((p for p in root.rglob("*") if p.is_dir()), reverse=True):
        try:
            path.rmdir()
        except OSError:
            pass  # 非空，保留
    return removed_files, removed_bytes


def strip_service_worker_registration(root: Path) -> bool:
    index = root / "index.html"
    if not index.is_file():
        return False
    html = index.read_text(encoding="utf-8", errors="replace")
    cleaned, count = SW_SCRIPT_RE.subn("", html)
    if count > 0:
        index.write_text(cleaned, encoding="utf-8")
    return count > 0


def directory_stats(root: Path) -> tuple[int, int]:
    files = 0
    total = 0
    for path in root.rglob("*"):
        if path.is_file():
            files += 1
            total += path.stat().st_size
    return files, total


def main() -> None:
    print(f"QYNote drawio 离线资源获取：pin {DRAWIO_VERSION}")
    with tempfile.TemporaryDirectory(prefix="qynote-drawio-") as tmp:
        tmp_dir = Path(tmp)
        war_path = tmp_dir / "draw.war"
        used_url = download_war(war_path)
        extract_dir = tmp_dir / "webapp"
        extract_dir.mkdir()
        safe_extract(war_path, extract_dir)

        removed_files, removed_bytes = prune_dir(extract_dir)
        sw_stripped = strip_service_worker_registration(extract_dir)

        index_html = extract_dir / "index.html"
        if not index_html.is_file():
            raise SystemExit("归档中未找到 index.html，裁剪结果不可用")

        if OUTPUT_DIR.exists():
            shutil.rmtree(OUTPUT_DIR)
        OUTPUT_DIR.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(extract_dir, OUTPUT_DIR)

    files, total = directory_stats(OUTPUT_DIR)
    print()
    print(f"下载源：{used_url}")
    print(f"版本：{DRAWIO_VERSION}")
    print(f"裁剪：移除 {removed_files} 个文件 / {removed_bytes / 1e6:.1f} MB"
          + ("（含 index.html 内 SW 注册片段）" if sw_stripped else ""))
    print(f"输出：{OUTPUT_DIR}")
    print(f"结果：{files} 个文件，{total / 1e6:.1f} MB")
    if not (OUTPUT_DIR / "resources" / "dia_zh.txt").is_file():
        print("警告：缺少中文语言资源 resources/dia_zh.txt")


if __name__ == "__main__":
    sys.exit(main())
