#!/usr/bin/env python3
"""Zip the add-on for installation in Blender.

    python3 tools/build_addon.py

Writes dist/texel_tester-<version>.zip with the package at the archive root,
which is what both the legacy add-on installer and the 4.2+ extension
installer expect.
"""

import argparse
import os
import re
import shutil
import zipfile

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PACKAGE = "texel_tester"
EXCLUDE_DIRS = {"__pycache__"}
EXCLUDE_SUFFIXES = (".pyc", ".pyo")


def read_version():
    """Pull the version out of bl_info without importing bpy."""
    init = os.path.join(REPO_ROOT, PACKAGE, "__init__.py")
    with open(init, encoding="utf-8") as handle:
        match = re.search(r'"version":\s*\((\d+),\s*(\d+),\s*(\d+)\)', handle.read())
    if match is None:
        raise SystemExit("could not find a version in bl_info")
    return ".".join(match.groups())


def manifest_version():
    path = os.path.join(REPO_ROOT, PACKAGE, "blender_manifest.toml")
    with open(path, encoding="utf-8") as handle:
        match = re.search(r'^version\s*=\s*"([^"]+)"', handle.read(), re.MULTILINE)
    return match.group(1) if match else None


def iter_files():
    root = os.path.join(REPO_ROOT, PACKAGE)
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in EXCLUDE_DIRS]
        for filename in sorted(filenames):
            if filename.endswith(EXCLUDE_SUFFIXES):
                continue
            path = os.path.join(dirpath, filename)
            yield path, os.path.relpath(path, REPO_ROOT)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--outdir", default=os.path.join(REPO_ROOT, "dist"))
    args = parser.parse_args()

    version = read_version()
    declared = manifest_version()
    if declared is not None and declared != version:
        raise SystemExit(
            f"version mismatch: bl_info says {version}, "
            f"blender_manifest.toml says {declared}"
        )

    shutil.rmtree(args.outdir, ignore_errors=True)
    os.makedirs(args.outdir, exist_ok=True)
    target = os.path.join(args.outdir, f"{PACKAGE}-{version}.zip")

    count = 0
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as archive:
        for path, arcname in iter_files():
            archive.write(path, arcname)
            count += 1

    print(f"wrote {target} ({count} files)")


if __name__ == "__main__":
    main()
