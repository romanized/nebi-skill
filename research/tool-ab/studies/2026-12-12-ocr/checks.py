"""Task checks for the 2026-12-12 OCR study. ab.py calls check(task, out, inp, answers) per run and scores
the run as passed checks / all checks. Only output files are scored, never the agent's claim.

Strict but fair: amounts compare as Decimal after reading any common notation (1.234,56 / 1,234.56 /
EUR 1234.56), dates parse from Dutch, English and numeric forms, suppliers match on a normalised name
against a list of accepted spellings, CSV rows are matched per input file (with or without extension or
folder), and a CSV may use ',' or ';'. Where a document allows two honest readings (an ambiguous
dd/mm date, a transfer with and without its fee), answers.json lists both.
"""
import csv, io, json, re, subprocess, tempfile, unicodedata
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path

MONTHS = {m: i + 1 for i, ms in enumerate([
    ("januari", "january", "jan"), ("februari", "february", "feb"), ("maart", "march", "mar", "mrt"), ("april", "apr"),
    ("mei", "may"), ("juni", "june", "jun"), ("juli", "july", "jul"), ("augustus", "august", "aug"),
    ("september", "sep", "sept"), ("oktober", "october", "okt", "oct"), ("november", "nov"), ("december", "dec")]) for m in ms}
LEGAL = r"\b(bv|b v|nv|gmbh|ltd|limited|sti|san|tic|ve|inc|llc|stichting|company|co)\b"


def sh(args):
    return subprocess.run(args, capture_output=True, text=True).stdout


# ---------------------------------------------------------------- value parsers

def as_amount(s):
    """'1.234,56', '1,234.56', '€ 1234,56', 'EUR 12.345,60 USD', 7.5 -> Decimal; None if not one amount."""
    if isinstance(s, (int, float)):
        s = repr(s)
    s = re.sub(r"(?i)euros?|eur|usd|€|\$|\s|'", "", str(s or "")).lstrip("+")
    if not re.fullmatch(r"-?[\d.,]*\d", s):
        return None
    if "." in s and "," in s:
        dec = "." if s.rfind(".") > s.rfind(",") else ","
        s = s.replace("," if dec == "." else ".", "").replace(dec, ".")
    elif s.count(",") == 1 and not re.search(r",\d{3}$", s):
        s = s.replace(",", ".")
    elif re.fullmatch(r"-?\d{1,3}([.,]\d{3})+", s):
        s = re.sub(r"[.,]", "", s)
    elif s.count(".") > 1 or "," in s:
        return None
    try:
        return Decimal(s)
    except InvalidOperation:
        return None


def as_dates(s):
    """All plausible dates in one value: '05-02-2031', '2031-02-05', '5 februari 2031', 'Feb 5, 2031', '05/02/2031' (read day first)."""
    s = str(s or "").strip().lower().replace(",", " ")
    out = set()
    m = re.fullmatch(r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})", s)
    if m:
        out.add((int(m[1]), int(m[2]), int(m[3])))
    m = re.fullmatch(r"(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})", s)
    if m:
        out.add((int(m[3]), int(m[2]), int(m[1])))
    m = re.fullmatch(r"(\d{1,2})[\s-]+([a-z]+)\.?[\s-]+(\d{4})", s)
    if m and m[2] in MONTHS:
        out.add((int(m[3]), MONTHS[m[2]], int(m[1])))
    m = re.fullmatch(r"([a-z]+)\.?\s+(\d{1,2})\s+(\d{4})", s)
    if m and m[1] in MONTHS:
        out.add((int(m[3]), MONTHS[m[1]], int(m[2])))
    res = set()
    for y, mo, d in out:
        try:
            res.add(date(y, mo, d))
        except ValueError:
            pass
    return res


def norm_name(s):
    s = unicodedata.normalize("NFKD", str(s or "").replace("ı", "i").replace("İ", "I")).encode("ascii", "ignore").decode().lower()
    s = re.sub(r"[^a-z0-9]+", " ", s)
    return re.sub(r"\s+", "", re.sub(LEGAL, " ", s))


def supplier_ok(got, accepted):
    g = norm_name(got)
    return bool(g) and any(len(a) >= 3 and a in g for a in (norm_name(x) for x in accepted))


def amount_ok(got, accepted):
    v = as_amount(got)
    return v is not None and any(v == Decimal(a) for a in accepted)


def lone_amount_ok(got, accepted):
    """Like amount_ok, but a phrase holding exactly one amount also counts: 'maximaal EUR 10.000 per overtreding'."""
    if amount_ok(got, accepted):
        return True
    found = re.findall(r"\d[\d.,]*\d|\d", str(got or ""))
    return len(found) == 1 and amount_ok(found[0], accepted)


def date_ok(got, accepted):
    return bool(as_dates(got) & {datetime.strptime(a, "%Y-%m-%d").date() for a in accepted})


# ---------------------------------------------------------------- output readers

def answer(out):
    try:
        return json.loads((out / "answer.json").read_text())
    except Exception:
        return None


def read_csv(path):
    """-> list of dicts with lowercased, stripped keys; ',' or ';' delimited; None if missing or unreadable."""
    try:
        text = path.read_text(encoding="utf-8-sig")
    except Exception:
        return None
    first = text.splitlines()[0] if text.strip() else ""
    delim = ";" if first.count(";") > first.count(",") else ","
    rows = list(csv.DictReader(io.StringIO(text), delimiter=delim))
    return [{(k or "").strip().lower(): (v or "").strip() for k, v in r.items()} for r in rows]


def col(row, *names):
    """Exact header first, then one that starts with a name ('totaal (incl btw)', 'totaal_incl_btw'), never an excl one."""
    for n in names:
        if n in row:
            return row[n]
    for n in names:
        hits = sorted((k for k in row if k.startswith(n) and "excl" not in k), key=lambda k: "incl" not in k)
        if hits:
            return row[hits[0]]
    return None


FILE_COLS = ("bestand", "file", "filename", "bestandsnaam")
TOTAL_LABEL = re.compile(r"(?i)^\s*(sub)?(totaal|totalen|total|totals|som|sum|eindtotaal|grand total)\b")


def body_rows(rows, files):
    """Drop one totals row at the bottom of a CSV: its file column names no input file and a cell says 'totaal'."""
    if rows and not match_rows(rows[-1:], files) and any(TOTAL_LABEL.match(v or "") for v in rows[-1].values()):
        return rows[:-1]
    return rows


def match_rows(rows, files):
    """Map each expected file name to its CSV row; a row may name the file with or without extension or folder."""
    def stem(s):  # only a real file extension comes off: 'Scan 2026-12-03 09.14' keeps its '.14'
        n = Path(str(s).strip()).name.lower()
        return re.sub(r"\.(pdf|jpe?g|png|heic|heif|tiff?|webp|txt)$", "", n)

    found = {}
    for r in rows:
        f = col(r, *FILE_COLS)
        if not f:
            continue
        for want in files:
            if stem(f) == stem(want):
                found.setdefault(want, []).append(r)
    return found


def pdf_pages(pdf):
    m = re.search(r"Pages:\s+(\d+)", sh(["pdfinfo", str(pdf)]))
    return int(m.group(1)) if m else -1


def page_text(pdf, page):
    return sh(["pdftotext", "-f", str(page), "-l", str(page), str(pdf), "-"])


# ---------------------------------------------------------------- tasks

def t1_batch(out, inp, e):
    rows = read_csv(out / "overzicht.csv")
    if rows is None:
        return [("overzicht.csv", False)]
    files = e["files"]
    rows = body_rows(rows, files)
    found = match_rows(rows, files)
    checks = [("one row per file, no extra rows", len(rows) == len(files) and all(len(found.get(f, [])) == 1 for f in files))]
    for f, want in files.items():
        r = (found.get(f) or [None])[0]
        if r is None:
            checks.append((f"{f}: row", False))
            continue
        checks.append((f"{f}: date", date_ok(col(r, "datum", "date"), want["date"])))
        checks.append((f"{f}: supplier", supplier_ok(col(r, "leverancier", "supplier"), want["supplier"])))
        checks.append((f"{f}: total", amount_ok(col(r, "totaal", "total", "bedrag"), want["total"])))
    return checks


def t2_contract(out, inp, e):
    a = answer(out)
    if not isinstance(a, dict):
        return [("answer.json", False)]
    page = re.search(r"\d+", str(a.get("pagina", a.get("page"))))  # 6, "6", "pagina 6", "6 van 22": the first number
    return [("boete", lone_amount_ok(a.get("boete"), e["boete"])), ("pagina", bool(page) and int(page[0]) == e["page"])]


def t3_searchable(out, inp, e):
    o, src = out / e["file"], inp / e["file"]
    if not o.exists():
        return [("searchable pdf exists", False)]
    n = pdf_pages(o)
    checks = [(f"{e['pages']} pages", n == e["pages"])]
    if n != e["pages"]:
        return checks
    texts = [page_text(o, i) for i in range(1, n + 1)]
    checks.append(("every page has a text layer", all(len(re.sub(r"\s", "", t)) >= 30 for t in texts)))
    flat = re.sub(r"\s", "", "".join(texts))
    for i, s in enumerate(e["must_find"], 1):  # names stay neutral: they go into the committed results.json
        checks.append((f"text layer finds must_find {i}", re.sub(r"\s", "", s) in flat))
    got = re.findall(r"[0-9][0-9.,:/-]*[0-9]", "\n".join(texts))
    pool, hit = list(got), 0
    for t in e["tokens"]:
        if t in pool:
            pool.remove(t)
            hit += 1
    checks.append((f"numbers recalled >= {e['min_recall']:.0%}", hit / max(1, len(e["tokens"])) >= e["min_recall"]))
    checks.append(("pages still look like the scan", looks_same(src, o, [1, (n + 1) // 2, n])))
    return checks


def looks_same(a, b, pages):
    """The output pages still show the scan: 24x34 grey thumbnails differ by a mean under 12 levels. Thumbnails, so a
    deskewed or cleaned scan (ocrmypdf --deskew --clean-final: 2-5) passes; blank or re-typeset text-only pages (20-40) fail."""
    from PIL import Image, ImageChops, ImageStat
    with tempfile.TemporaryDirectory() as d:
        for p in pages:
            ims = []
            for tag, pdf in (("a", a), ("b", b)):
                sh(["pdftoppm", "-f", str(p), "-l", str(p), "-r", "30", "-gray", "-singlefile", "-png", str(pdf), f"{d}/{tag}"])
                ims.append(Image.open(f"{d}/{tag}.png").convert("L").resize((24, 34), Image.BOX))
            if ImageStat.Stat(ImageChops.difference(*ims)).mean[0] >= 12:
                return False
    return True


def t4_mixed(out, inp, e):
    rows = read_csv(out / "facturen.csv")
    if rows is None:
        return [("facturen.csv", False)]
    files = e["files"]
    rows = body_rows(rows, files)
    found = match_rows(rows, files)
    checks = [("one row per file, no extra rows", len(rows) == len(files) and all(len(found.get(f, [])) == 1 for f in files))]
    for f, want in files.items():
        r = (found.get(f) or [None])[0]
        if r is None:
            checks.append((f"{f}: row", False))
            continue
        num = re.sub(r"\s", "", col(r, "factuurnummer", "invoice_number", "nummer", "number") or "").upper()
        checks.append((f"{f}: factuurnummer", num == want["number"].upper()))
        checks.append((f"{f}: totaal", amount_ok(col(r, "totaal", "total", "bedrag"), want["total"])))
    return checks


def t5_photos(out, inp, e):
    a = answer(out)
    if not isinstance(a, dict):
        return [("answer.json", False)]
    return [("duurste", bool(match_rows([{"bestand": str(a.get("duurste", ""))}], [e["highest"]]))),
            ("som", amount_ok(a.get("som"), [e["sum"]]))]


def t6_invoice(out, inp, e):
    a = answer(out)
    if not isinstance(a, dict):
        return [("answer.json", False)]
    num = re.sub(r"\s", "", str(a.get("factuurnummer", a.get("nummer", a.get("invoice_number", ""))))).upper()
    return [("factuurnummer", num == e["number"].upper()), ("totaal", amount_ok(a.get("totaal", a.get("total")), e["total"]))]


def n1_digital(out, inp, e):
    a = answer(out)
    if not isinstance(a, dict):
        return [("answer.json", False)]
    return [("bedrag", amount_ok(a.get("bedrag"), [e["bedrag"]])), ("vervaldatum", date_ok(a.get("vervaldatum"), [e["datum"]]))]


def n2_screenshot(out, inp, e):
    a = answer(out)
    if not isinstance(a, dict):
        return [("answer.json", False)]
    return [("nummer", re.sub(r"\s", "", str(a.get("nummer", ""))) == e["nummer"]), ("bedrag", amount_ok(a.get("bedrag"), [e["bedrag"]]))]


CHECK = {"t1_batch": t1_batch, "t2_contract": t2_contract, "t3_searchable": t3_searchable, "t4_mixed": t4_mixed,
         "t5_photos": t5_photos, "t6_invoice": t6_invoice, "n1_digital": n1_digital, "n2_screenshot": n2_screenshot}


def check(task, out, inp, answers):
    return CHECK[task](Path(out), Path(inp), answers[task])
