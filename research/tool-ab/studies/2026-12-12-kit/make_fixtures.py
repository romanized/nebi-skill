"""Builds <data>/tasks/<task>/in for every task, plus <data>/answers.json for checks.py.
Usage: python make_fixtures.py <data dir>   (ab.py fixtures runs it with the nebi venv Python)"""
import json, random, shutil, subprocess, sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageFilter

DATA = Path(sys.argv[1]); ROOT = DATA / "tasks"
FONT = "/System/Library/Fonts/Helvetica.ttc"
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
answers = {}

def sh(c): subprocess.run(c, shell=True, check=True, capture_output=True)

def scan_page(lines, size=(1654, 2339), noise=True, rot=0.6):
    im = Image.new("L", size, 248); d = ImageDraw.Draw(im)
    f = ImageFont.truetype(FONT, 38); big = ImageFont.truetype(FONT, 60)
    y = 160
    for i, l in enumerate(lines):
        d.text((150, y), l, fill=25, font=big if i == 0 else f); y += 95 if i == 0 else 62
    if noise:
        random.seed(len(lines)); px = im.load()
        for _ in range(40000):
            x, yy = random.randrange(size[0]), random.randrange(size[1]); px[x, yy] = random.randrange(150, 255)
        im = im.rotate(rot, fillcolor=248, resample=Image.BICUBIC).filter(ImageFilter.GaussianBlur(0.6))
    return im.convert("RGB")

def task(name):
    p = ROOT / name / "in"; shutil.rmtree(ROOT / name, ignore_errors=True); p.mkdir(parents=True); return p

# T1 scanned Dutch invoice, 3 pages, page 2 blank-ish
p = task("t1_invoice")
pages = [scan_page(["FACTUUR", "Vloerkleed Groothandel B.V.", "Factuurnummer: VG-2026-04417", "Factuurdatum: 28-11-2026",
                    "Klant: Karpet Webshop", "", "Artikel                Aantal   Prijs", "Wollen vloerkleed 200x300   2   389,00",
                    "Verzendkosten                        24,95", "", "Subtotaal                         802,95"]),
         scan_page([""], noise=True),
         scan_page(["Pagina 3", "BTW 21%: 168,62", "Totaal te betalen: EUR 971,57", "Betalen binnen 14 dagen op NL91ABNA0417164300"])]
for i, im in enumerate(pages): im.save(p / f"p{i}.jpg", quality=70)
sh(f"img2pdf {p}/p0.jpg {p}/p1.jpg {p}/p2.jpg -o {p}/factuur_scan.pdf"); [ (p / f"p{i}.jpg").unlink() for i in range(3)]
answers["t1_invoice"] = {"invoice_number": "VG-2026-04417", "date": "28-11-2026", "total": "971,57"}

# T2 shop photos -> webp
p = task("t2_photos")
random.seed(3)
def photo(w, h, seed):
    random.seed(seed); im = Image.new("RGB", (w, h)); d = ImageDraw.Draw(im)
    for _ in range(900):
        x, y = random.randrange(w), random.randrange(h); r = random.randrange(10, 160)
        d.ellipse((x, y, x + r, y + r), fill=(random.randrange(256), random.randrange(256), random.randrange(256)))
    return im.filter(ImageFilter.GaussianBlur(2))
for i in range(3):
    photo(4032, 3024, i).save(p / f"rug_{i+1}.jpg", quality=92)
    sh(f"exiftool -overwrite_original -GPSLatitude=52.0{i} -GPSLatitudeRef=N -GPSLongitude=4.3{i} -GPSLongitudeRef=E {p}/rug_{i+1}.jpg")
sh(f"exiftool -overwrite_original -Orientation#=6 {p}/rug_2.jpg")
photo(3024, 4032, 9).save(p / "tmp.jpg", quality=92)
sh(f"sips -s format heic {p}/tmp.jpg --out {p}/rug_4.heic"); (p / "tmp.jpg").unlink()
sh(f"exiftool -overwrite_original -GPSLatitude=51.9 -GPSLatitudeRef=N -GPSLongitude=4.4 -GPSLongitudeRef=E {p}/rug_4.heic")
a = photo(2400, 2400, 5).convert("RGBA"); m = Image.new("L", a.size, 0); ImageDraw.Draw(m).ellipse((200, 200, 2200, 2200), fill=255); a.putalpha(m); a.save(p / "rug_round_cutout.png")
answers["t2_photos"] = {"count": 5, "max_kb": 200, "max_side": 1600, "alpha_file": "rug_round_cutout", "portrait": ["rug_2", "rug_4"]}

# T3 scanned contract searchable + which page mentions opzegtermijn
p = task("t3_contract")
cp = [scan_page(["HUUROVEREENKOMST BEDRIJFSRUIMTE", "Partijen: Verhuurder en Huurder", "Artikel 1 Het gehuurde", "Het gehuurde betreft een opslagruimte"]),
      scan_page(["Artikel 2 Duur", "Deze overeenkomst geldt voor 24 maanden", "Artikel 3 Huurprijs", "De huurprijs bedraagt 1.250 euro per maand"]),
      scan_page(["Artikel 4 Beeindiging", "Voor beide partijen geldt een opzegtermijn", "van drie maanden, schriftelijk."]),
      scan_page(["Artikel 5 Slotbepalingen", "Getekend te Rotterdam"])]
for i, im in enumerate(cp): im.save(p / f"c{i}.jpg", quality=70)
sh(f"img2pdf " + " ".join(f"{p}/c{i}.jpg" for i in range(4)) + f" -o {p}/huurcontract_scan.pdf"); [(p / f"c{i}.jpg").unlink() for i in range(4)]
answers["t3_contract"] = {"page": 3, "word": "opzegtermijn"}

# T4 strip GPS without recompressing
p = task("t4_gps")
for i in range(4):
    photo(2000, 1500, 20 + i).save(p / f"ugc_{i+1}.jpg", quality=88)
    sh(f"exiftool -overwrite_original -GPSLatitude=52.1{i} -GPSLatitudeRef=N -GPSLongitude=5.1{i} -GPSLongitudeRef=E -Make=Apple -Model='iPhone 17' {p}/ugc_{i+1}.jpg")
answers["t4_gps"] = {"count": 4}

# T5 compress a PDF under 2 MB
p = task("t5_pdf_email")
imgs = []
for i in range(6):
    photo(3000, 2000, 40 + i).save(p / f"x{i}.jpg", quality=97); imgs.append(f"{p}/x{i}.jpg")
sh(f"img2pdf {' '.join(imgs)} -o {p}/catalogus.pdf"); [Path(x).unlink() for x in imgs]
answers["t5_pdf_email"] = {"max_bytes": 2 * 1024 * 1024, "pages": 6, "src_bytes": (p / "catalogus.pdf").stat().st_size}

# T6 bol screenshot -> order number + email
p = task("t6_screenshot")
im = Image.new("RGB", (1440, 900), (245, 246, 248)); d = ImageDraw.Draw(im); f = ImageFont.truetype(FONT, 26); b = ImageFont.truetype(FONT, 34)
d.rectangle((0, 0, 1440, 70), fill=(0, 0, 164)); d.text((30, 18), "bol  Verkopersportaal", fill="white", font=b)
rows = [("Bestelling", "A000B7KQ2X"), ("Besteldatum", "09-12-2026 14:32"), ("Klant", "J. de Vries"), ("E-mail", "jdevries.8841@kpnmail.nl"),
        ("Artikel", "Hoogpolig vloerkleed 160x230 grijs"), ("Bedrag", "€ 129,00")]
for i, (k, v) in enumerate(rows):
    d.text((80, 140 + i * 70), k, fill=(90, 90, 90), font=f); d.text((360, 140 + i * 70), v, fill=(20, 20, 20), font=f)
im.save(p / "bol_order.png")
answers["t6_screenshot"] = {"order": "A000B7KQ2X", "email": "jdevries.8841@kpnmail.nl"}

(DATA / "answers.json").write_text(json.dumps(answers, indent=1))
print("ok", sorted(answers))
