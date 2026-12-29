#!/usr/bin/env python3
"""Collect Markdown docs into docs/ so MkDocs can serve them.

The canonical source of these files stays where it is (GitHub/PyPI read the
root README of each repo). MkDocs only builds files inside docs_dir, so we copy
the relevant ones in before building. The copies are git-ignored.

Sources:
  * this repo (recording plugin): CHANGELOG.md, Nematostella_circadian_cycle.md
  * the analysis plugin (napari-hdf5-activity): README + guides
  * the LSFT plugin (napari-lsft): README + demo asset, the assembly guides
    of the LSFT adapter and the galvo box with their renders and print files,
    the pin reference, the firmware README and the troubleshooting page

Each external repo location is resolved in this order:
  1. env var ANALYSIS_REPO / LSFT_REPO (used by the CI workflow)
  2. ../napari-hdf5-activity / ../napari-lsft  (sibling checkout)

Run before `mkdocs serve` or `mkdocs build`:

    python scripts/sync_docs.py
"""
from __future__ import annotations

import os
import posixpath
import re
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT / "docs"

LOCAL_MAPPING = {
    "CHANGELOG.md": "changelog.md",
    "Nematostella_circadian_cycle.md": "circadian.md",
}

# Markdown pages from the analysis repo -> docs/analysis/<name>
ANALYSIS_MAPPING = {
    "docs/USER_GUIDE.md": "user-guide.md",
    "docs/CIRCADIAN_ANALYSIS.md": "circadian-analysis.md",
    "EXTENDED_ANALYSIS.md": "extended-analysis.md",
    "PERFORMANCE_OPTIMIZATIONS.md": "performance.md",
    "AVI_INTEGRATION_README.md": "avi-integration.md",
}

# Non-markdown assets copied verbatim (link targets referenced by the pages)
ANALYSIS_ASSETS = {
    "docs/entrainment_protocol.txt": "entrainment_protocol.txt",
    "docs/entrainment_protocol_EN.txt": "entrainment_protocol_EN.txt",
}

# Images the LSFT README shows (copied next to the page)
LSFT_ASSETS = {
    "examples/lsft_nema_hd_anim.gif": "lsft_nema_hd_anim.gif",
    "docs/test_scene.png": "test_scene.png",
}

_LSFT_BLOB = "https://github.com/s1alknau/napari-lsft/blob/main/"
_LSFT_TREE = "https://github.com/s1alknau/napari-lsft/tree/main/"

# Further LSFT pages, laid out like the Recording Plugin section:
#   napari-lsft path                  -> docs/lsft/<page>
LSFT_PAGES = {
    "hardware/COMPONENTS.md": "components.md",
    "README.md": "index.md",
    "TROUBLESHOOTING.md": "troubleshooting.md",
    "hardware/lsft-adapter/README.md": "adapter.md",
    "hardware/galvo-box/README.md": "hardware.md",
    "firmware/PINOUT.md": "pinout.md",
    "firmware/README.md": "firmware.md",
}
# Links between those pages stay on the site; the 3D-printed parts page
# (docs/lsft/3d-printed-parts.md, kept in this repo) serves the STL files.
LSFT_PAGE_LINKS = {
    **LSFT_PAGES,
    "hardware/lsft-adapter/stl/": "3d-printed-parts.md",
    "hardware/galvo-box/stl/": "3d-printed-parts.md",
}
# Folders with renders (images/) and print files (stl/) of the assembly guides
LSFT_HARDWARE = ("hardware/lsft-adapter", "hardware/galvo-box")
LSFT_STL = "STL"

_LINK = re.compile(r"\]\(([^)\s]+)\)")


def rewrite_lsft_links(text: str, src_rel: str) -> str:
    """Point repo-relative links of a napari-lsft page at the site or GitHub.

    Links to another synced page stay on the site, the guide's renders are
    copied next to it, and everything else (source files, folders) goes to
    the file on GitHub, so nothing dangles on the site.
    """
    base = posixpath.dirname(src_rel)

    def fix(m: re.Match) -> str:
        target = m.group(1)
        if re.match(r"^(https?:|mailto:|#)", target):
            return m.group(0)
        path, _, anchor = target.partition("#")
        # "Step 8 — Centre" is #step-8--centre on GitHub, #step-8-centre here
        site_anchor = "#" + re.sub(r"-{2,}", "-", anchor) if anchor else ""
        anchor = f"#{anchor}" if anchor else ""
        full = posixpath.normpath(posixpath.join(base, path))
        if base in LSFT_HARDWARE and path.startswith("images/"):
            name = posixpath.basename(base)
            return f"](images/{name}/{path[len('images/'):]})"
        if full in LSFT_ASSETS:
            return f"]({LSFT_ASSETS[full]})"
        if path.endswith("/"):
            full += "/"
        if full in LSFT_PAGE_LINKS:
            return f"]({LSFT_PAGE_LINKS[full]}{site_anchor})"
        if full.endswith("/"):
            return f"]({_LSFT_TREE}{full.rstrip('/')})"
        return f"]({_LSFT_BLOB}{full}{anchor})"

    return _LINK.sub(fix, text)

# Text rewrites applied to the copied analysis markdown (in order):
#  - point internal links at the renamed pages in docs/analysis/
#  - the Chi2 periodogram (Sokolove & Bushell 1978) is not Fisher's method,
#    so drop "Fisher/" from the heading, TOC entry and its anchor link.
LINK_REWRITES = [
    ("../EXTENDED_ANALYSIS.md", "extended-analysis.md"),
    ("EXTENDED_ANALYSIS.md", "extended-analysis.md"),
    ("../PERFORMANCE_OPTIMIZATIONS.md", "performance.md"),
    ("PERFORMANCE_OPTIMIZATIONS.md", "performance.md"),
    ("../AVI_INTEGRATION_README.md", "avi-integration.md"),
    ("AVI_INTEGRATION_README.md", "avi-integration.md"),
    ("docs/CIRCADIAN_ANALYSIS.md", "circadian-analysis.md"),
    ("CIRCADIAN_ANALYSIS.md", "circadian-analysis.md"),
    ("docs/USER_GUIDE.md", "user-guide.md"),
    ("USER_GUIDE.md", "user-guide.md"),
    ("../README.md", "index.md"),
    # Example plots referenced by EXTENDED_ANALYSIS.md live at docs/images/extended/
    # in the analysis repo; on the site the page sits in docs/analysis/, so point
    # at the copies synced to docs/analysis/images/extended/.
    ("docs/images/extended/", "images/extended/"),
    ("#fisherchi-periodogram", "#chi2-periodogram"),
    ("Fisher/Chi² Periodogram", "Chi² Periodogram"),
    ("Fisher/Chi² periodogram", "Chi² periodogram"),
]


def resolve_analysis_repo():
    env = os.environ.get("ANALYSIS_REPO")
    candidates = []
    if env:
        candidates.append(Path(env))
    candidates.append(ROOT.parent / "napari-hdf5-activity")
    for c in candidates:
        if c.is_dir():
            return c
    return None


def resolve_lsft_repo():
    env = os.environ.get("LSFT_REPO")
    candidates = []
    if env:
        candidates.append(Path(env))
    candidates.append(ROOT.parent / "napari-lsft")
    for c in candidates:
        if c.is_dir():
            return c
    return None


def copy(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dst)
    print(f"copied {src.name} -> {dst.relative_to(ROOT)}")


def copy_markdown_with_rewrites(src: Path, dst: Path, rewrites=LINK_REWRITES) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    text = src.read_text(encoding="utf-8")
    for old, new in rewrites:
        text = text.replace(old, new)
    dst.write_text(text, encoding="utf-8")
    print(f"copied {src.name} -> {dst.relative_to(ROOT)} (links rewritten)")


def main() -> None:
    DOCS.mkdir(exist_ok=True)

    for src_name, dst_name in LOCAL_MAPPING.items():
        src = ROOT / src_name
        if not src.exists():
            print(f"WARNING: {src_name} not found, skipping")
            continue
        copy(src, DOCS / dst_name)

    analysis_repo = resolve_analysis_repo()
    if analysis_repo is None:
        print("WARNING: analysis repo (napari-hdf5-activity) not found; "
              "set ANALYSIS_REPO or place it next to this repo.")
    else:
        print(f"analysis repo: {analysis_repo}")
        for src_rel, dst_name in ANALYSIS_MAPPING.items():
            src = analysis_repo / src_rel
            if not src.exists():
                print(f"WARNING: {src_rel} not found in analysis repo, skipping")
                continue
            copy_markdown_with_rewrites(src, DOCS / "analysis" / dst_name)

        for src_rel, dst_name in ANALYSIS_ASSETS.items():
            src = analysis_repo / src_rel
            if not src.exists():
                print(f"WARNING: {src_rel} not found in analysis repo, skipping")
                continue
            copy(src, DOCS / "analysis" / dst_name)

        # Example plots embedded in EXTENDED_ANALYSIS.md (docs/images/extended/*.png)
        ext_img_src = analysis_repo / "docs" / "images" / "extended"
        if ext_img_src.is_dir():
            for img in sorted(ext_img_src.glob("*.png")):
                copy(img, DOCS / "analysis" / "images" / "extended" / img.name)

    lsft_repo = resolve_lsft_repo()
    if lsft_repo is None:
        print("NOTE: LSFT repo (napari-lsft) not found; skipping LSFT page "
              "(set LSFT_REPO or place it next to this repo). This is expected "
              "if the repo is still private and CI could not check it out.")
    else:
        print(f"lsft repo: {lsft_repo}")
        for src_rel, dst_name in LSFT_ASSETS.items():
            src = lsft_repo / src_rel
            if not src.exists():
                print(f"WARNING: {src_rel} not found in LSFT repo, skipping")
                continue
            copy(src, DOCS / "lsft" / dst_name)

        for src_rel, dst_name in LSFT_PAGES.items():
            src = lsft_repo / src_rel
            if not src.exists():
                print(f"WARNING: {src_rel} not found in LSFT repo, skipping")
                continue
            dst = DOCS / "lsft" / dst_name
            text = rewrite_lsft_links(src.read_text(encoding="utf-8"), src_rel)
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_text(text, encoding="utf-8")
            print(f"copied {src_rel} -> {dst.relative_to(ROOT)} (links rewritten)")

        for folder in LSFT_HARDWARE:
            src = lsft_repo / folder
            for img in sorted((src / "images").glob("*.*")):  # png, webp
                copy(img, DOCS / "lsft" / "images" / src.name / img.name)
            for stl in sorted((src / "stl").glob("*.stl")):
                copy(stl, DOCS / "lsft" / LSFT_STL / stl.name)


if __name__ == "__main__":
    main()
