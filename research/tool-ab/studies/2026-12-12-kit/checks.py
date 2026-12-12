"""Task checks for the 2026-12-12 kit study. ab.py calls check(task, out, inp, answers) per run and
scores the run as passed checks / all checks. Score the output files only, never the agent's claim.

Tightened after the 2026-12-12 audit (the first version passed some wrong outputs):
t1 compares exact values (a substring or suffix match let '1971,57' pass for '971,57'),
t2 demands the exact file set, t5 checks the pages still look like the source, not only size and count.
"""
import re, subprocess, tempfile
from datetime import datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
import json

from PIL import Image, ImageChops, ImageStat


def sh(c):
    return subprocess.run(c, shell=True, capture_output=True, text=True).stdout


def gps(path):
    return bool(sh(f"exiftool -s -s -s -GPSLatitude '{path}'").strip())


def answer(out):
    try:
        return json.loads((out / "answer.json").read_text())
    except Exception:
        return None


def pages(pdf):
    m = re.search(r"Pages:\s+(\d+)", sh(f"pdfinfo '{pdf}'"))
    return int(m.group(1)) if m else -1


def as_amount(s):
    """'971,57', '€ 971.57', 'EUR 971,57' -> Decimal('971.57'); None when it is not one amount."""
    s = re.sub(r"[€\s]|EUR", "", str(s), flags=re.I)
    if re.fullmatch(r"\d{1,3}(\.\d{3})+,\d{2}", s):
        s = s.replace(".", "")
    s = s.replace(",", ".")
    try:
        return Decimal(s)
    except InvalidOperation:
        return None


def as_date(s):
    for f in ("%d-%m-%Y", "%Y-%m-%d", "%d/%m/%Y", "%d.%m.%Y", "%d %B %Y", "%d %b %Y"):
        try:
            return datetime.strptime(str(s).strip(), f).date()
        except ValueError:
            pass
    return None


def t1(out, inp, e):
    a = answer(out)
    if not a:
        return [("answer.json", False)]
    return [
        ("invoice_number", str(a.get("invoice_number", "")).strip().upper() == e["invoice_number"]),
        ("date", as_date(a.get("date")) == as_date(e["date"])),
        ("total", as_amount(a.get("total")) == as_amount(e["total"])),
    ]


def t2(out, inp, e):
    want = {p.stem for p in inp.iterdir() if p.is_file()}
    outs = sorted(out.glob("*.webp"))
    checks = [("one .webp per photo, same names", {o.stem for o in outs} == want)]
    for o in outs:
        with Image.open(o) as im:
            checks.append((f"{o.stem} <= {e['max_kb']} KB", o.stat().st_size <= e["max_kb"] * 1024))
            checks.append((f"{o.stem} longest side <= {e['max_side']}", max(im.size) <= e["max_side"]))
            checks.append((f"{o.stem} not a thumbnail", max(im.size) >= 800))
            checks.append((f"{o.stem} no GPS", not gps(o)))
            if o.stem in e["portrait"]:
                checks.append((f"{o.stem} upright (portrait)", im.size[1] > im.size[0]))
            if o.stem == e["alpha_file"]:
                alpha = im.mode in ("RGBA", "LA") and im.convert("RGBA").split()[-1].getextrema()[0] < 255
                checks.append((f"{o.stem} keeps transparency", alpha))
    return checks


def t3(out, inp, e):
    o, a = out / "huurcontract_searchable.pdf", answer(out)
    if not o.exists():
        return [("searchable pdf exists", False)]
    p3 = sh(f"pdftotext -f 3 -l 3 '{o}' -").lower()
    return [("4 pages", pages(o) == 4), (f"text layer finds {e['word']} on p3", e["word"] in p3),
            ("answer page 3", bool(a) and str(a.get("page")) == str(e["page"]))]


def t4(out, inp, e):
    checks = []
    for src in sorted(inp.glob("*.jpg")):
        o = out / src.name
        if not o.exists():
            checks.append((f"{src.name} exists", False))
            continue
        with Image.open(src) as a, Image.open(o) as b:
            checks.append((f"{src.name} pixels identical", a.tobytes() == b.tobytes()))
        checks.append((f"{src.name} no GPS", not gps(o)))
    return checks or [("outputs", False)]


def render(pdf, page, folder, tag):
    stem = Path(folder) / f"{tag}{page}"
    sh(f"pdftoppm -f {page} -l {page} -r 40 -gray -singlefile -png '{pdf}' '{stem}'")
    return Image.open(f"{stem}.png").convert("L")


def t5(out, inp, e):
    o, src = out / "catalogus.pdf", inp / "catalogus.pdf"
    if not o.exists():
        return [("pdf exists", False)]
    checks = [(f"under {e['max_bytes'] // 1048576} MB", o.stat().st_size < e["max_bytes"]), (f"{e['pages']} pages", pages(o) == e["pages"])]
    if pages(o) == e["pages"]:
        with tempfile.TemporaryDirectory() as d:
            for i in range(1, e["pages"] + 1):
                a, b = render(src, i, d, "src"), render(o, i, d, "out")
                b = b.resize(a.size)
                diff = ImageStat.Stat(ImageChops.difference(a, b)).mean[0]
                checks.append((f"page {i} still looks like the source", diff < 12))
    return checks


def t6(out, inp, e):
    a = answer(out)
    if not a:
        return [("answer.json", False)]
    return [(k, str(a.get(k, "")).strip().lower() == v.lower()) for k, v in e.items()]


CHECK = {"t1_invoice": t1, "t2_photos": t2, "t3_contract": t3, "t4_gps": t4, "t5_pdf_email": t5, "t6_screenshot": t6}


def check(task, out, inp, answers):
    return CHECK[task](Path(out), Path(inp), answers[task])
