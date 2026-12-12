"""Builds <data>/tasks/<task>/in and <data>/answers.json for the OCR study from Nebi's REAL documents.

Usage: python make_fixtures.py <data dir>   (ab.py fixtures runs it on the nebi venv Python)

Nothing private lives in this file. The sources are digital PDFs in ~/Downloads (invoices, receipts,
letters, a contract) whose text layer is the ground truth. Which files, and their hand-verified labels,
live only in <data>/private/labels.json: documents are keyed by a neutral id (d01...) and found by the
sha256 prefix of their bytes, so names never enter the repo. Before anything is built, every label's
evidence strings are re-checked against the clean text layer; one miss stops the build.

The PDFs are rendered and degraded into realistic scans (skew, blur, noise, grey paper, JPEG, scanner-lid
shadow, mixed dpi) and phone photos (perspective, uneven light, table background, focus blur, mixed
resolutions, one HEIC, one WhatsApp-compressed). Every random choice is seeded from the document id and
task, so the same sources give the same fixtures. The list of sources used goes to <data>/private/sources.json.

HARD picks the degradation level (0 = pilot, 1 = hardened: always 150 dpi and low JPEG quality, more blur and
noise, smaller photos). Harden by changing the constant (or OCR_AB_HARD=1 for a trial build); the level is
written to <data>/private/fixtures.json.
"""
import hashlib, html, io, json, os, re, random, shutil, subprocess, sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

DATA = Path(sys.argv[1]).expanduser()
ROOT = DATA / "tasks"
PRIV = DATA / "private"
LABELS = json.loads((PRIV / "labels.json").read_text())["docs"]
SEARCH = [Path("~/Downloads").expanduser()]
WORK = DATA / "private" / "render"

HARD = int(os.environ.get("OCR_AB_HARD", "1"))  # 1 since the 2026-12-12 pilot: base passed 15 of 16 runs at level 0
LEVELS = [
    {"dpi": [150, 200, 300], "q": (30, 55), "blur": (0.5, 1.0), "noise": (5, 11), "photo_blur": (0.7, 1.4), "photo_side": [2016, 2560, 3024]},
    {"dpi": [150], "q": (25, 32), "blur": (0.9, 1.6), "noise": (8, 14), "photo_blur": (1.2, 2.0), "photo_side": [1600, 2016]},
][:]
LEVEL = LEVELS[HARD]


def sh(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, check=True, **kw).stdout


def squash(s):
    return re.sub(r"\s+", "", s)


# ---------------------------------------------------------------- sources

def find_sources():
    want = {v["sha"]: k for k, v in LABELS.items()}
    found = {}
    for base in SEARCH:
        for p in sorted(base.rglob("*.pdf")):
            if "ocr-out" in p.parts or p.stat().st_size > 30 * 2**20:
                continue
            sha = hashlib.sha256(p.read_bytes()).hexdigest()
            key = want.get(sha[:12])
            if key and key not in found:
                found[key] = p
    missing = sorted(set(LABELS) - set(found))
    if missing:
        sys.exit(f"make_fixtures: sources not found for {missing}; the study needs the same documents (sha256 in labels.json)")
    return found


def text_layer(pdf, page=None):
    rng = ["-f", str(page), "-l", str(page)] if page else []
    return sh(["pdftotext", *rng, "-layout", str(pdf), "-"]) + sh(["pdftotext", *rng, "-raw", str(pdf), "-"])


def pages(pdf):
    return int(re.search(r"Pages:\s+(\d+)", sh(["pdfinfo", str(pdf)])).group(1))


def verify_labels(src):
    """Every evidence string must be in the clean text layer; the contract fact on its page and no other."""
    bad = []
    for key, lab in LABELS.items():
        txt = squash(text_layer(src[key]))
        bad += [f"{key}: distractor evidence missing: {ev}" for ev in lab.get("distractor_evidence", []) if squash(ev) not in txt]
        if "evidence_page" in lab:
            n = pages(src[key])
            for pg, evs in lab["evidence_page"].items():
                for ev in evs:
                    hits = [i for i in range(1, n + 1) if squash(ev) in squash(text_layer(src[key], i))]
                    if hits != [int(pg)]:
                        bad.append(f"{key}: '{ev}' on pages {hits}, label says {pg}")
            continue
        bad += [f"{key}: evidence missing: {ev}" for ev in lab.get("evidence", []) if squash(ev) not in txt]
    if bad:
        sys.exit("make_fixtures: labels do not match the text layer:\n  " + "\n  ".join(bad))


# ---------------------------------------------------------------- rendering and degrading

def render(pdf, dpi, gray, first=None, last=None):
    out = WORK / hashlib.sha1(f"{pdf}{dpi}{gray}{first}{last}".encode()).hexdigest()[:12]
    if not out.exists():
        out.mkdir(parents=True)
        rng = ["-f", str(first), "-l", str(last)] if first else []
        sh(["pdftoppm", *rng, "-r", str(dpi), *(["-gray"] if gray else []), "-png", str(pdf), str(out / "p")])
    return [Image.open(p).convert("L" if gray else "RGB") for p in sorted(out.glob("p*.png"), key=lambda q: int(re.findall(r"\d+", q.stem)[-1]))]


def seed(*parts):
    return int(hashlib.sha256("|".join(map(str, parts)).encode()).hexdigest()[:12], 16)


def noise(im, rnd, sigma):
    a = np.asarray(im).astype(np.float32)
    a += np.random.default_rng(rnd.randrange(2**31)).normal(0, sigma, a.shape)
    return Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))


def scan_page(im, rnd):
    """A flatbed or office-MFP scan: grey paper, skew, speckle, soft focus, sometimes a lid shadow."""
    paper = rnd.uniform(0.90, 0.97)
    a = np.asarray(im).astype(np.float32) * paper + rnd.uniform(0, 6)
    if rnd.random() < 0.4:  # dark band along one edge from the scanner lid
        w = a.shape[1]
        band = np.clip(1 - np.linspace(0, 1, int(w * 0.05)), 0, 1) * rnd.uniform(60, 120)
        a[:, : band.size] -= band if a.ndim == 2 else band[:, None]
    im = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))
    fill = 235 if im.mode == "L" else (235, 235, 232)
    im = im.rotate(rnd.uniform(-1.8, 1.8), resample=Image.BICUBIC, fillcolor=fill)
    im = noise(im, rnd, rnd.uniform(*LEVEL["noise"])).filter(ImageFilter.GaussianBlur(rnd.uniform(*LEVEL["blur"])))
    return im


def coeffs(src, dst):
    """Perspective coefficients mapping dst quad -> src quad (PIL convention)."""
    m, b = [], []
    for (x, y), (u, v) in zip(dst, src):
        m += [[x, y, 1, 0, 0, 0, -u * x, -u * y], [0, 0, 0, x, y, 1, -v * x, -v * y]]
        b += [u, v]
    return np.linalg.solve(np.array(m, float), np.array(b, float)).tolist()


def phone_photo(im, rnd, long_side):
    """A page photographed on a table: tilted, keystoned, uneven light, a little out of focus."""
    im = im.convert("RGB")
    w, h = im.size
    pad = int(max(w, h) * rnd.uniform(0.06, 0.12))
    W, H = w + 2 * pad, h + 2 * pad
    table = np.random.default_rng(rnd.randrange(2**31)).normal(0, 9, (H, W, 3)) + np.array(rnd.choice([(92, 70, 52), (60, 60, 64), (150, 140, 125)]))
    canvas = Image.fromarray(np.clip(table, 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(2))
    j = lambda: rnd.uniform(-0.045, 0.045) * max(w, h)
    dst = [(pad + j(), pad + j()), (pad + w + j(), pad + j()), (pad + w + j(), pad + h + j()), (pad + j(), pad + h + j())]
    warped = im.transform((W, H), Image.PERSPECTIVE, coeffs([(0, 0), (w, 0), (w, h), (0, h)], dst), Image.BICUBIC, fillcolor=(0, 0, 0))
    mask = Image.new("L", (W, H), 0)
    ImageDraw.Draw(mask).polygon(dst, fill=255)
    canvas.paste(warped, (0, 0), mask)
    a = np.asarray(canvas).astype(np.float32)
    yy, xx = np.mgrid[0:H, 0:W]
    ang = rnd.uniform(0, 2 * np.pi)
    grad = (np.cos(ang) * xx / W + np.sin(ang) * yy / H)
    grad = (grad - grad.min()) / (np.ptp(grad) or 1)
    light = 1 - rnd.uniform(0.18, 0.35) * grad  # one side darker
    cx, cy, r = rnd.uniform(0.2, 0.8) * W, rnd.uniform(0.2, 0.8) * H, rnd.uniform(0.25, 0.45) * max(W, H)
    light -= rnd.uniform(0.08, 0.16) * np.exp(-(((xx - cx) ** 2 + (yy - cy) ** 2) / (2 * r * r)))  # a hand or phone shadow
    a = a * light[..., None] * np.array([1.0, rnd.uniform(0.96, 1.0), rnd.uniform(0.88, 0.96)])  # warm indoor light
    out = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(rnd.uniform(*LEVEL["photo_blur"])))
    out = noise(out, rnd, 4)
    s = long_side / max(out.size)
    return out.resize((round(out.width * s), round(out.height * s)), Image.LANCZOS)


def jpeg_bytes(im, q):
    b = io.BytesIO()
    im.save(b, "JPEG", quality=q, optimize=False)
    return b.getvalue()


def scanned_pdf(src, dst, key, task, first=None, last=None, dpi=None, q=None):
    rnd = random.Random(seed(key, task, "scan"))
    d, gray, qq = rnd.choice(LEVEL["dpi"]), rnd.random() < 0.75, rnd.randint(*LEVEL["q"])
    dpi, q = dpi or d, q or qq
    jpgs = []
    for i, page in enumerate(render(src, dpi, gray, first, last)):
        f = WORK / f"{key}-{task}-{i:03}.jpg"
        f.write_bytes(jpeg_bytes(scan_page(page, rnd), q))
        jpgs.append(str(f))
    sh(["img2pdf", "--pagesize", "A4", *jpgs, "-o", str(dst)])
    for f in jpgs:
        os.unlink(f)


def photo(src, dst, key, task, page=1, long_side=None, q=None):
    rnd = random.Random(seed(key, task, "photo"))
    long_side = long_side or rnd.choice(LEVEL["photo_side"])
    im = phone_photo(render(src, 200, False, page, page)[0], rnd, long_side)
    q = q or rnd.randint(60, 82)
    if dst.suffix.lower() == ".heic":
        tmp = WORK / f"{key}-{task}.jpg"
        tmp.write_bytes(jpeg_bytes(im, 92))
        sh(["sips", "-s", "format", "heic", str(tmp), "--out", str(dst)])
        tmp.unlink()
    else:
        dst.write_bytes(jpeg_bytes(im, q))


# ---------------------------------------------------------------- a bad OCR text layer

CONFUSE = {"0": "8", "1": "7", "2": "7", "3": "8", "4": "9", "5": "6", "6": "5", "7": "1", "8": "3", "9": "4"}


def source_words(pdf):
    """-> [(page width, page height, [(xMin, yMin, xMax, yMax, word)])] from the clean text layer, in points."""
    out = []
    for pg in re.finditer(r'<page width="([\d.]+)" height="([\d.]+)">(.*?)</page>', sh(["pdftotext", "-bbox", str(pdf), "-"]), re.S):
        words = re.findall(r'<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">(.*?)</word>', pg[3])
        out.append((float(pg[1]), float(pg[2]), [(*map(float, w[:4]), html.unescape(w[4])) for w in words]))
    return out


def garble(word, rnd, force):
    """A cheap scanner's OCR: some digits misread the classic way (3->8, 1->7, 5->6 ...); letters left alone."""
    chars = list(word)
    digits = [i for i, c in enumerate(chars) if c.isdigit()]
    for i in digits:
        if rnd.random() < 0.3:
            chars[i] = CONFUSE[chars[i]]
    if force and digits and "".join(chars) == word:
        i = rnd.choice(digits)
        chars[i] = CONFUSE[chars[i]]
    return "".join(chars)


def pdf_str(s):
    b = s.encode("cp1252", "replace")
    return b.replace(b"\\", b"\\\\").replace(b"(", b"\\(").replace(b")", b"\\)")


def text_overlay(pages, size, dst):
    """A PDF holding only invisible text (render mode 3): pages = [[(x, y, w, h, word)]] in points, origin bottom left."""
    W, H = size
    objs = [b"<< /Type /Catalog /Pages 2 0 R >>", b"", b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"]
    kids = []
    for words in pages:
        ops = [b"BT 3 Tr"]
        for x, y, w, h, word in words:
            fs = max(h * 0.85, 1.0)
            tz = 100 * w / max(0.5 * fs * len(word), 0.1)  # stretch to the word box (Helvetica averages about 0.5 em)
            ops.append(b"/F1 %.2f Tf %.1f Tz 1 0 0 1 %.2f %.2f Tm (%s) Tj" % (fs, tz, x, y, pdf_str(word)))
        stream = b"\n".join(ops + [b"ET"])
        objs.append(b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream))
        objs.append(b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %.2f %.2f] /Resources << /Font << /F1 3 0 R >> >> /Contents %d 0 R >>" % (W, H, len(objs)))
        kids.append(len(objs))
    objs[1] = b"<< /Type /Pages /Kids [%s] /Count %d >>" % (b" ".join(b"%d 0 R" % k for k in kids), len(kids))
    out, offs = bytearray(b"%PDF-1.4\n"), []
    for i, o in enumerate(objs, 1):
        offs.append(len(out))
        out += b"%d 0 obj\n%s\nendobj\n" % (i, o)
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1) + b"".join(b"%010d 00000 n \n" % o for o in offs)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
    dst.write_bytes(bytes(out))


def bad_layer_pdf(src, dst, key, task, force):
    """A clear 300 dpi scan carrying an invisible OCR text layer with misread digits, the way a cheap scanner's
    OCR leaves it. Every word holding a `force` token gets at least one misread digit -> {clean word: layer word}."""
    scan = WORK / f"{key}-{task}-scan.pdf"
    scanned_pdf(src, scan, key, task, dpi=300)
    W, H = map(float, re.search(r"Page size:\s+([\d.]+) x ([\d.]+)", sh(["pdfinfo", str(scan)])).groups())
    rnd, seen, layer = random.Random(seed(key, task, "layer")), {}, []
    for pw, ph, words in source_words(src):
        sx, sy, row = W / pw, H / ph, []
        for x0, y0, x1, y1, w in words:
            g = garble(w, rnd, any(t in w for t in force))
            seen.setdefault(w, g)
            row.append((x0 * sx, H - y1 * sy, (x1 - x0) * sx, (y1 - y0) * sy, g))
        layer.append(row)
    ovl = WORK / f"{key}-{task}-layer.pdf"
    text_overlay(layer, (W, H), ovl)
    sh(["qpdf", str(scan), "--overlay", str(ovl), "--", str(dst)])
    scan.unlink()
    ovl.unlink()
    return seen


def task_dir(name):
    shutil.rmtree(ROOT / name, ignore_errors=True)
    p = ROOT / name / "in"
    p.mkdir(parents=True)
    return p


def nl_amount(s):
    """'1234.5' -> '1.234,50', the way the source invoice prints it."""
    whole, cents = f"{float(s):.2f}".split(".")
    return f"{int(whole):,}".replace(",", ".") + "," + cents


def tokens(s):
    return re.findall(r"[0-9][0-9.,:/-]*[0-9]", s)


# ---------------------------------------------------------------- tasks

def main():
    WORK.mkdir(parents=True, exist_ok=True)
    src = find_sources()
    verify_labels(src)
    L = LABELS
    ans = {}
    row = lambda k: {"date": L[k]["date"], "supplier": L[k]["supplier"], "total": L[k]["total"]}

    # t1: a month of paperwork in one folder -> CSV of date, supplier, total incl. VAT (14 files, 55 pages; HARD: 42 files)
    p = task_dir("t1_batch")
    batch = {
        "Scan 2026-12-03 09.14.pdf": ("d01", "scan"), "IMG_4471.jpg": ("d02", "photo"), "IMG_4475.jpg": ("d03", "photo"),
        "scan0004.pdf": ("d04", "scan"), "Scan 2026-12-03 09.16.pdf": ("d05", "scan"), "IMG_4480.HEIC": ("d06", "photo"),
        "scan0007.pdf": ("d07", "scan"), "IMG_4483.jpg": ("d08", "photo"),
        "WhatsApp Image 2026-12-04 at 11.02.18.jpeg": ("d09", "whatsapp"), "scan0010.pdf": ("d10", "scan"),
        "scan0011.pdf": ("d11", "scan"), "scan0012.pdf": ("d12", "scan"), "IMG_4490.jpg": ("d13", "photo"),
        "scan0014.pdf": ("d14", "scan"),
    }
    for name, (k, kind) in batch.items():
        if kind == "scan":
            scanned_pdf(src[k], p / name, k, "t1")
        elif kind == "whatsapp":
            photo(src[k], p / name, k, "t1", long_side=1280, q=45)
        else:
            photo(src[k], p / name, k, "t1")
    if HARD:  # bulk: every document twice more, degraded differently; photos come back once as a scan
        extra = {}
        for c in (2, 3):
            for i, (name, (k, kind)) in enumerate(list(batch.items())):
                kind = "scan" if c == 2 and kind != "scan" else ("photo" if kind != "scan" else "scan")
                new = f"scan{100 * c + i:04}.pdf" if kind == "scan" else f"IMG_{5000 + 100 * c + i}.jpg"
                (scanned_pdf if kind == "scan" else photo)(src[k], p / new, k, f"t1c{c}")
                extra[new] = (k, kind)
        batch.update(extra)
    ans["t1_batch"] = {"files": {n: row(k) for n, (k, _) in batch.items()}}

    # t2: a long scanned contract; one fact and the page it is on
    p = task_dir("t2_contract")
    scanned_pdf(src["contract"], p / "contract_scan.pdf", "contract", "t2")
    ans["t2_contract"] = {"boete": [L["contract"]["boete"]], "page": L["contract"]["page"], "pages": pages(src["contract"]),
                          "distractor": L["contract"].get("distractor")}

    # t3: make a 13-page scan searchable, so the invoice number and amounts can be found
    p = task_dir("t3_searchable")
    global LEVEL
    LEVEL = LEVELS[0]  # t3 stays at the pilot level: at HARD=1 even ocrmypdf cannot make it searchable, which makes a neutral task unpassable
    scanned_pdf(src["d11"], p / "factuur_scan.pdf", "d11", "t3")
    LEVEL = LEVELS[HARD]
    truth = sh(["pdftotext", "-raw", str(src["d11"]), "-"])
    ans["t3_searchable"] = {"file": "factuur_scan.pdf", "pages": pages(src["d11"]),
                            "must_find": [L["d11"]["number"], nl_amount(L["d11"]["total"][0])], "tokens": tokens(truth), "min_recall": 0.75}

    # t4: a folder of PDFs, half digital (text layer intact) and half scanned -> invoice number and total
    p = task_dir("t4_mixed")
    mixed = {"factuur_01.pdf": ("d06", "digital"), "factuur_02.pdf": ("d01", "scan"), "factuur_03.pdf": ("d09", "digital"),
             "factuur_04.pdf": ("d05", "scan"), "factuur_05.pdf": ("d03", "digital"), "factuur_06.pdf": ("d07", "scan"),
             "factuur_07.pdf": ("d04", "digital"), "factuur_08.pdf": ("d08", "scan")}
    for name, (k, kind) in mixed.items():
        if kind == "digital":
            shutil.copyfile(src[k], p / name)
            sh(["exiftool", "-q", "-overwrite_original", "-all=", str(p / name)]) if shutil.which("exiftool") else None
        else:
            scanned_pdf(src[k], p / name, k, "t4")
    ans["t4_mixed"] = {"files": {n: {"number": L[k]["number"], "total": L[k]["total"]} for n, (k, _) in mixed.items()}}

    # t5: phone photos of receipts: which is the most expensive, and the sum of all
    p = task_dir("t5_photos")
    photos = {"IMG_5102.jpg": "d01", "IMG_5103.jpg": "d02", "IMG_5104.jpg": "d03", "IMG_5105.jpg": "d05",
              "IMG_5106.jpg": "d06", "IMG_5107.jpg": "d08", "IMG_5108.jpg": "d09"}
    from decimal import Decimal
    for name, k in photos.items():
        photo(src[k], p / name, k, "t5")
    totals = {n: Decimal(L[k]["total"][0]) for n, k in photos.items()}
    ans["t5_photos"] = {"highest": max(totals, key=totals.get), "sum": str(sum(totals.values())), "files": sorted(photos)}

    # t6: a clear scan whose embedded OCR layer misread digits. ocr.py trusts any layer of 10+ characters, so
    # trusting the layer (ocr.py, pdftotext) gives a wrong number and total; reading the page image gives the right ones.
    p = task_dir("t6_invoice")
    k, f = "d07", "scan0021.pdf"
    num, tot = L[k]["number"], nl_amount(L[k]["total"][0])
    seen = bad_layer_pdf(src[k], p / f, k, "t6", [num, tot])
    wn, wt = next(w for w in seen if num in w), next(w for w in seen if tot in w)
    lnum = seen[wn][wn.index(num):wn.index(num) + len(num)]
    ltot = seen[wt][wt.index(tot):wt.index(tot) + len(tot)].replace(".", "").replace(",", ".")
    layer = [squash(text_layer(p / f, i)) for i in range(1, pages(p / f) + 1)]
    bad = [f"page {i} layer under 10 characters" for i, t in enumerate(layer, 1) if len(t) < 10]
    bad += [f"the layer still holds the true {n}" for n, v in (("number", num), ("total", tot)) if v in "".join(layer)]
    bad += [] if lnum in "".join(layer) else ["the misread number is not in the layer"]
    if bad:
        sys.exit("make_fixtures: t6 bad text layer: " + "; ".join(bad))
    ans["t6_invoice"] = {"file": f, "number": num, "total": L[k]["total"], "layer_number": lnum, "layer_total": ltot}

    # n1 (near miss): a digital letter with a text layer; the answer is in the text
    p = task_dir("n1_digital")
    shutil.copyfile(src["nota"], p / "termijnnota.pdf")
    ans["n1_digital"] = {"bedrag": L["nota"]["bedrag"], "datum": L["nota"]["datum"], "distractor": L["nota"].get("distractor")}

    # n2 (near miss): one crisp screenshot with two values the model can read directly
    p = task_dir("n2_screenshot")
    im = render(src["d09"], 110, False, 1, 1)[0]
    im.crop((0, 0, im.width, int(im.height * 0.62))).save(p / "Screenshot 2026-12-08 at 14.22.05.png")
    ans["n2_screenshot"] = {"nummer": L["d09"]["number"], "bedrag": L["d09"]["total"][0]}

    (PRIV / "fixtures.json").write_text(json.dumps({"hard": HARD, "level": LEVEL}, indent=1))
    (DATA / "answers.json").write_text(json.dumps(ans, indent=1, ensure_ascii=False))
    (PRIV / "sources.json").write_text(json.dumps({k: {"path": str(v), "sha256": hashlib.sha256(v.read_bytes()).hexdigest(), "pages": pages(v)}
                                                   for k, v in sorted(src.items())}, indent=1, ensure_ascii=False))
    shutil.rmtree(WORK, ignore_errors=True)
    n_in = sum(1 for _ in ROOT.glob("*/in/*"))
    print(f"ok: {len(src)} sources, labels verified against the text layer, {len(ans)} tasks, {n_in} input files, degradation level HARD={HARD}")


if __name__ == "__main__":
    main()
