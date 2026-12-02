#!/usr/bin/env python3
"""Build per-browser packages of the extension.

    python3 scripts/build.py            # all browsers
    python3 scripts/build.py firefox    # just one

Writes dist/<browser>/ (load unpacked from here) and dist/<browser>.zip
(upload to the store). manifest.json in the repo root is the Chrome
manifest; the Firefox and Safari ones are derived from it here.
"""
import copy
import json
import shutil
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
FILES = [
    "background.js",
    "ratings.js",
    "content-script.js",
    "page-hook.js",
    "wcq-parser.js",
    "icon128.png",
    "LICENSE",
]

# Firefox needs a stable add-on ID. Change it before your first upload to
# addons.mozilla.org if you publish under your own name; keep it after.
GECKO_ID = "{21cac3b6-d322-4b0d-b137-2b38ff2ec43b}"


def chrome(m):
    return m


def firefox(m):
    # Firefox runs MV3 background code as an event page, not a service worker.
    m["background"] = {"scripts": ["background.js"], "type": "module"}
    m["browser_specific_settings"] = {
        "gecko": {
            "id": GECKO_ID,
            "strict_min_version": "128.0",
            # Required for new AMO listings. The extension sends nothing anywhere.
            "data_collection_permissions": {"required": ["none"]},
        }
    }
    return m


def safari(m):
    # Safari supports MV3 with a non-persistent background page.
    m["background"] = {"scripts": ["background.js"], "type": "module", "persistent": False}
    return m


TARGETS = {"chrome": chrome, "firefox": firefox, "safari": safari}


def build(name):
    base = json.loads((ROOT / "manifest.json").read_text())
    manifest = TARGETS[name](copy.deepcopy(base))

    out = DIST / name
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir(parents=True)
    for f in FILES:
        shutil.copy2(ROOT / f, out / f)
    # Third-party libraries, shipped unmodified with their licences.
    shutil.copytree(ROOT / "vendor", out / "vendor")
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")

    archive = DIST / f"{name}.zip"
    archive.unlink(missing_ok=True)
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
        for p in sorted(out.rglob("*")):
            if p.is_file():
                z.write(p, p.relative_to(out).as_posix())
    print(f"built {out.relative_to(ROOT)}/ and {archive.relative_to(ROOT)}")


if __name__ == "__main__":
    names = sys.argv[1:] or list(TARGETS)
    for n in names:
        if n not in TARGETS:
            sys.exit(f"unknown target {n!r}; choose from {', '.join(TARGETS)}")
        build(n)
