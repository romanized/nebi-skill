"""Fixture tests for ocr.py. Builds every input at runtime in a temp folder (nothing binary in the repo).

Run: bash ~/.claude/skills/nebi-tools/tools/ocr/tests/run.sh   (from any folder outside the repo)
Each check prints PASS/FAIL; the last line is the count. Exit 1 on any failure.
"""
from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path

OCR = Path(__file__).resolve().parent.parent / "ocr.py"
PY = sys.executable
FONT = "/System/Library/Fonts/Helvetica.ttc"
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
results: list[tuple[bool, str]] = []


def check(ok: bool, name: str, detail: str = "") -> None:
    results.append((bool(ok), name))
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"  :: {detail}"))


def ocr(*args: str) -> tuple[int, dict]:
    r = subprocess.run([PY, str(OCR), *args], capture_output=True, text=True, timeout=600)
    try:
        return r.returncode, json.loads(r.stdout)
    except json.JSONDecodeError:
        return r.returncode, {"_raw": r.stdout[-400:], "_err": r.stderr[-400:]}


def sh(cmd: str) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=600)


def text_image(path: Path, lines: list[str], size=(1400, 600)) -> None:
    from PIL import Image, ImageDraw, ImageFont
    im = Image.new("RGB", size, "white")
    d = ImageDraw.Draw(im)
    f = ImageFont.truetype(FONT, 48)
    for i, line in enumerate(lines):
        d.text((60, 60 + i * 90), line, fill="black", font=f)
    im.save(path)


def build(tmp: Path) -> dict:
    from PIL import Image
    fx = {}
    # 1. a digital PDF with a real text layer (HTML printed by Chrome)
    html = tmp / "digital.html"
    html.write_text("<html><body style='font:24px Helvetica'><h1>Factuur 2026-118</h1><p>Totaal te betalen: 149,95 euro</p>"
                    "<p style='page-break-before:always'>Pagina twee met tekst.</p></body></html>")
    fx["digital_pdf"] = tmp / "digital.pdf"
    sh(f"{shlex.quote(CHROME)} --headless --no-pdf-header-footer --print-to-pdf={shlex.quote(str(fx['digital_pdf']))} {shlex.quote(str(html))}")
    # 2. a scanned PDF (image only) with a blank second page
    scan_png = tmp / "scan.png"
    text_image(scan_png, ["Pakbon voor Karpet bestelling", "Ordernummer 55821", "Bedankt voor uw aankoop"])
    blank_png = tmp / "blank.png"
    Image.new("RGB", (1400, 600), "white").save(blank_png)
    fx["scanned_pdf"] = tmp / "scanned.pdf"
    sh(f"img2pdf {shlex.quote(str(scan_png))} {shlex.quote(str(blank_png))} -o {shlex.quote(str(fx['scanned_pdf']))}")
    # 3. an image with text, and the same as HEIC
    fx["text_png"] = tmp / "label.png"
    text_image(fx["text_png"], ["Retourlabel PostNL", "3STEST1234567"])
    fx["text_heic"] = tmp / "label.heic"
    sh(f"sips -s format heic {shlex.quote(str(fx['text_png']))} --out {shlex.quote(str(fx['text_heic']))}")
    return fx


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="ocr-test-") as td:
        tmp = Path(td)
        fx = build(tmp)
        out = tmp / "out"
        before = {k: Path(v).stat().st_mtime for k, v in fx.items()}

        # --- ocr ---
        code, o = ocr(str(fx["digital_pdf"]), "--out", str(out / "ocr1"))
        s = o.get("summary", {})
        check(code == 0 and s.get("pages") == 2 and s.get("vision_pages") == 0, "digital PDF uses the text layer, never Vision", json.dumps(s))
        check("149,95" in json.dumps(o.get("pages", []), ensure_ascii=False), "digital PDF text is returned")
        code, o = ocr(str(fx["scanned_pdf"]), "--out", str(out / "ocr2"))
        s = o.get("summary", {})
        pages = o.get("pages", [])
        check(code == 0 and s.get("vision_pages") == 2, "scanned PDF goes to Vision", json.dumps(s))
        check(pages and "55821" in pages[0].get("text", ""), "scanned PDF text is recognised (order number)", pages[0].get("text", "")[:200] if pages else "")
        check(len(pages) > 1 and pages[1]["blank"] and any(e.endswith("#2") for e in s.get("escalate", [])), "blank scanned page is flagged and listed for escalation", json.dumps(s))
        txts = o.get("outputs", [])
        check(txts and Path(txts[0]).exists() and Path(txts[0]).parent == out / "ocr2", "full text saved in the out folder, not beside the original")
        code, o = ocr(str(fx["text_heic"]), "--detail", "--out", str(out / "ocr3"))
        p0 = (o.get("pages") or [{}])[0]
        check(code == 0 and "PostNL" in p0.get("text", "") and p0.get("lines"), "HEIC image OCR through sips, with line detail", json.dumps(p0)[:300])
        code, o = ocr(str(tmp / "missing.pdf"), str(fx["text_png"]), "--out", str(out / "ocr4"))
        check(code == 1 and len(o.get("failed", [])) == 1 and len(o.get("pages", [])) == 1, "a missing file fails alone; the batch continues", json.dumps(o.get("failed")))

        after = {k: Path(v).stat().st_mtime for k, v in fx.items()}
        check(before == after, "originals are never modified")

    passed = sum(ok for ok, _ in results)
    print(f"{passed}/{len(results)} passed")
    sys.exit(0 if passed == len(results) else 1)


if __name__ == "__main__":
    main()
