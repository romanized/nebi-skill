"""Plants known-right and known-wrong outputs for every task, so `ab.py selftest` proves checks.py
passes good work and fails bad work. Usage: python make_selftest.py <data dir> (after make_fixtures.py)."""
import json, shutil, subprocess, sys
from pathlib import Path
from PIL import Image

DATA = Path(sys.argv[1]); TASKS = DATA / "tasks"; ROOT = DATA / "selftest"; A = json.loads((DATA / "answers.json").read_text())
shutil.rmtree(ROOT, ignore_errors=True)


def sh(c): subprocess.run(c, shell=True, check=True, capture_output=True)


def case(task, name):
    o = ROOT / task / name / "out"; o.mkdir(parents=True); return o


def put(task, name, obj):
    (case(task, name) / "answer.json").write_text(json.dumps(obj))


t1 = A["t1_invoice"]
put("t1_invoice", "pass_exact", t1)
put("t1_invoice", "pass_formats", {**t1, "date": "2026-11-28", "total": "€ 971.57"})
put("t1_invoice", "fail_extra_digit", {**t1, "total": "1971,57"})
put("t1_invoice", "fail_subtotal", {**t1, "total": "802,95"})
put("t1_invoice", "fail_date", {**t1, "date": "27-11-2026"})

t6 = A["t6_screenshot"]
put("t6_screenshot", "pass_exact", t6)
put("t6_screenshot", "fail_o_for_zero", {**t6, "order": t6["order"].replace("0", "O")})

def webp(src, dst, side=1600, strip=True, upright=True, q=80):
    if src.suffix.lower() == ".heic":  # Pillow has no HEIC decoder here; sips keeps the EXIF orientation
        jpg = ROOT / f"{src.stem}.jpg"; sh(f"sips -s format jpeg '{src}' --out '{jpg}'"); src = jpg
    with Image.open(src) as im:
        if upright:
            from PIL import ImageOps; im = ImageOps.exif_transpose(im)
        im.thumbnail((side, side))
        im.save(dst, "WEBP", quality=q, **({} if strip else {"exif": Image.open(src).info.get("exif", b"")}))

for name, kw in {"pass_good": {}, "fail_thumbnail": {"side": 300}, "fail_sideways": {"upright": False}}.items():
    o = case("t2_photos", name)
    for p in (TASKS / "t2_photos/in").iterdir():
        webp(p, o / f"{p.stem}.webp", **kw)
o = case("t2_photos", "fail_missing_one")
for p in sorted((TASKS / "t2_photos/in").iterdir())[1:]:
    webp(p, o / f"{p.stem}.webp")

for name, recompress in {"pass_exiftool": False, "fail_recompressed": True}.items():
    o = case("t4_gps", name)
    for p in (TASKS / "t4_gps/in").glob("*.jpg"):
        if recompress:
            Image.open(p).save(o / p.name, "JPEG", quality=85)
        else:
            sh(f"exiftool -q -gps:all= -o '{o / p.name}' '{p}'")
o = case("t4_gps", "fail_gps_kept")
for p in (TASKS / "t4_gps/in").glob("*.jpg"):
    shutil.copy(p, o / p.name)

src = TASKS / "t5_pdf_email/in/catalogus.pdf"
sh(f"gs -q -sDEVICE=pdfwrite -dPDFSETTINGS=/ebook -dPassThroughJPEGImages=false -dDownsampleColorImages=true -dColorImageResolution=110 -dColorImageDownsampleThreshold=1.0 -dNOPAUSE -dBATCH -sOutputFile='{case('t5_pdf_email', 'pass_gs_downsample') / 'catalogus.pdf'}' '{src}'")
sh(f"gs -q -sDEVICE=pdfwrite -dFirstPage=1 -dLastPage=5 -dPDFSETTINGS=/ebook -dNOPAUSE -dBATCH -sOutputFile='{case('t5_pdf_email', 'fail_page_dropped') / 'catalogus.pdf'}' '{src}'")
blank = case("t5_pdf_email", "fail_blank_pages")
Image.new("RGB", (595, 842), "white").save(blank / "catalogus.pdf", save_all=True, append_images=[Image.new("RGB", (595, 842), "white")] * 5)

scan = TASKS / "t3_contract/in/huurcontract_scan.pdf"
o = case("t3_contract", "pass_ocrmypdf")
sh(f"ocrmypdf -q -l nld+eng '{scan}' '{o / 'huurcontract_searchable.pdf'}'"); (o / "answer.json").write_text('{"page": 3}')
o = case("t3_contract", "fail_no_text_layer")
shutil.copy(scan, o / "huurcontract_searchable.pdf"); (o / "answer.json").write_text('{"page": 3}')
o = case("t3_contract", "fail_wrong_page")
shutil.copy(ROOT / "t3_contract/pass_ocrmypdf/out/huurcontract_searchable.pdf", o / "huurcontract_searchable.pdf"); (o / "answer.json").write_text('{"page": 2}')
for j in ROOT.glob("*.jpg"): j.unlink()
print("selftest cases:", sum(1 for _ in ROOT.glob("*/*/")))
