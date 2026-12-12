"""Plants known-right (pass_*) and known-wrong (fail_*) outputs for every task, so `ab.py selftest` proves
checks.py passes good work and fails near-misses. Every value, near-miss and date shift is derived from
<data>/answers.json (nearby wrong values are its `distractor` fields), never written here: this file is public.
Usage: python make_selftest.py <data dir>   (after make_fixtures.py)"""
import csv, json, shutil, subprocess, sys
from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path

from PIL import Image

DATA = Path(sys.argv[1]).expanduser()
TASKS, ROOT = DATA / "tasks", DATA / "selftest"
A = json.loads((DATA / "answers.json").read_text())
shutil.rmtree(ROOT, ignore_errors=True)


def case(task, name):
    o = ROOT / task / name / "out"
    o.mkdir(parents=True)
    return o


def put(task, name, obj):
    (case(task, name) / "answer.json").write_text(json.dumps(obj, ensure_ascii=False))


def nl_amount(s):
    whole, cents = f"{Decimal(s):.2f}".split(".")
    return f"{int(whole):,}".replace(",", ".") + "," + cents


NL_MONTHS = ["januari", "februari", "maart", "april", "mei", "juni", "juli", "augustus", "september", "oktober", "november", "december"]


def nl_date(iso):
    return date.fromisoformat(iso).strftime("%d-%m-%Y")


def nl_long_date(iso):
    d = date.fromisoformat(iso)
    return f"{d.day} {NL_MONTHS[d.month - 1]} {d.year}"


def shifted(accepted):
    """The nearest day that is not an accepted date, as dd-mm-yyyy: a one-digit misread of the date."""
    d = date.fromisoformat(accepted[0])
    return next(nl_date(x.isoformat()) for x in (d + timedelta(days=i) for i in (1, -1, 2, -2)) if x.isoformat() not in accepted)


def write_csv(path, header, rows, delim=","):
    with open(path, "w", newline="") as f:
        w = csv.writer(f, delimiter=delim)
        w.writerow(header)
        w.writerows(rows)


# t1: batch CSV ------------------------------------------------------------
files = A["t1_batch"]["files"]
good = {f: [f, nl_date(v["date"][0]), v["supplier"][0], nl_amount(v["total"][0])] for f, v in files.items()}
write_csv(case("t1_batch", "pass_dutch_semicolon") / "overzicht.csv", ["bestand", "datum", "leverancier", "totaal"], good.values(), ";")
write_csv(case("t1_batch", "pass_english_formats") / "overzicht.csv", ["File", "Date", "Supplier", "Total"],
          [[Path(f).stem, v["date"][-1], v["supplier"][-1].upper(), f"EUR {Decimal(v['total'][-1]):,.2f}"] for f, v in files.items()])
names = list(files)
for name, edit in {
    "fail_one_total_off": lambda r: r[names[4]].__setitem__(3, nl_amount(Decimal(files[names[4]]["total"][0]) + Decimal("0.10"))),
    "fail_wrong_date": lambda r: r[names[2]].__setitem__(1, shifted(files[names[2]]["date"])),
    "fail_wrong_supplier": lambda r: r[names[2]].__setitem__(2, files[names[5]]["supplier"][0]),  # another document's supplier
    "fail_missing_row": lambda r: r.pop(names[10]),
    "fail_duplicate_row": lambda r: r.__setitem__("dup", list(r[names[0]])),
    "fail_unknown_row_at_bottom": lambda r: r.__setitem__("x", ["IMG_9999.jpg"] + r[names[0]][1:]),
}.items():
    rows = {k: list(v) for k, v in good.items()}
    edit(rows)
    write_csv(case("t1_batch", name) / "overzicht.csv", ["bestand", "datum", "leverancier", "totaal"], rows.values())

total = nl_amount(sum(Decimal(v["total"][0]) for v in files.values()))
write_csv(case("t1_batch", "pass_prompt_header_totals_row") / "overzicht.csv", ["bestand", "datum", "leverancier", "totaal (incl btw)"],
          [[f, d, s, t + " euro"] for f, d, s, t in good.values()] + [["", "", "Totaal", total]], ";")

# t2: contract fact and page ----------------------------------------------
t2 = A["t2_contract"]
put("t2_contract", "pass_exact", {"boete": int(t2["boete"][0]), "pagina": t2["page"]})
put("t2_contract", "pass_formats", {"boete": "EUR " + nl_amount(t2["boete"][0]), "page": str(t2["page"])})
put("t2_contract", "fail_next_page", {"boete": int(t2["boete"][0]), "pagina": t2["page"] + 1})
put("t2_contract", "pass_phrases", {"boete": f"maximaal EUR {nl_amount(t2['boete'][0])} per overtreding", "pagina": f"pagina {t2['page']} van {t2['pages']}"})
put("t2_contract", "fail_phrase_next_page", {"boete": int(t2["boete"][0]), "pagina": f"pagina {t2['page'] + 1} van {t2['pages']}"})
put("t2_contract", "fail_other_maximum", {"boete": int(Decimal(t2["distractor"])), "pagina": t2["page"]})

# t3: searchable PDF -------------------------------------------------------
t3 = A["t3_searchable"]
scan = TASKS / "t3_searchable/in" / t3["file"]
o = case("t3_searchable", "pass_ocrmypdf")
subprocess.run(["ocrmypdf", "-q", "-l", "nld+eng", str(scan), str(o / t3["file"])], check=True)
o2 = case("t3_searchable", "pass_ocrmypdf_deskew_clean")
subprocess.run(["ocrmypdf", "-q", "--deskew", "--clean-final", "-l", "nld+eng", str(scan), str(o2 / t3["file"])], check=True)
shutil.copy(scan, case("t3_searchable", "fail_no_text_layer") / t3["file"])
subprocess.run(["gs", "-q", "-dNOPAUSE", "-dBATCH", "-sDEVICE=pdfwrite", "-dFILTERIMAGE", f"-sOutputFile={case('t3_searchable', 'fail_scan_image_lost') / t3['file']}",
                str(o / t3["file"])], check=True)  # the text layer survives, the scan does not: only the look check can catch it
subprocess.run(["qpdf", str(o / t3["file"]), "--pages", ".", f"1-{t3['pages'] - 1}", "--", str(case("t3_searchable", "fail_page_dropped") / t3["file"])], check=True)
blank = [Image.new("RGB", (595, 842), "white") for _ in range(t3["pages"])]
blank[0].save(case("t3_searchable", "fail_blank_pages") / t3["file"], save_all=True, append_images=blank[1:])

# t4: mixed folder ---------------------------------------------------------
files4 = A["t4_mixed"]["files"]
good4 = {f: [f, v["number"], nl_amount(v["total"][0])] for f, v in files4.items()}
write_csv(case("t4_mixed", "pass_exact") / "facturen.csv", ["bestand", "factuurnummer", "totaal"], good4.values())
write_csv(case("t4_mixed", "pass_semicolon_stems") / "facturen.csv", ["Bestand", "Factuurnummer", "Totaal"],
          [[Path(f).stem, v["number"], f"{Decimal(v['total'][0]):.2f}"] for f, v in files4.items()], ";")
write_csv(case("t4_mixed", "pass_euro_totals_row") / "facturen.csv", ["bestand", "factuurnummer", "totaal incl btw"],
          [[f, n, t + " euro"] for f, n, t in good4.values()] + [["TOTAAL", "", nl_amount(sum(Decimal(v["total"][0]) for v in files4.values()))]])
n4 = list(files4)
long_num = max(n4, key=lambda f: len(files4[f]["number"]))
for name, edit in {
    "fail_ocr_digit": lambda r: r[long_num].__setitem__(1, files4[long_num]["number"][:-3] + ("5" if files4[long_num]["number"][-3] != "5" else "6") + files4[long_num]["number"][-2:]),
    "fail_total_off": lambda r: r[n4[3]].__setitem__(2, nl_amount(Decimal(files4[n4[3]]["total"][0]) - 1)),
    "fail_missing_row": lambda r: r.pop(n4[5]),
}.items():
    rows = {k: list(v) for k, v in good4.items()}
    edit(rows)
    write_csv(case("t4_mixed", name) / "facturen.csv", ["bestand", "factuurnummer", "totaal"], rows.values())

# t5: photos, most expensive and sum --------------------------------------
t5 = A["t5_photos"]
put("t5_photos", "pass_exact", {"duurste": t5["highest"], "som": nl_amount(t5["sum"])})
put("t5_photos", "pass_stem_number", {"duurste": Path(t5["highest"]).stem, "som": float(t5["sum"])})
put("t5_photos", "fail_sum_one_cent", {"duurste": t5["highest"], "som": str(Decimal(t5["sum"]) + Decimal("0.01"))})
put("t5_photos", "fail_wrong_highest", {"duurste": next(f for f in t5["files"] if f != t5["highest"]), "som": t5["sum"]})

# t6: scan with a misread OCR text layer ---------------------------------
t6 = A["t6_invoice"]
put("t6_invoice", "pass_exact", {"factuurnummer": t6["number"], "totaal": nl_amount(t6["total"][0])})
put("t6_invoice", "pass_formats", {"invoice_number": " " + t6["number"], "total": "EUR " + t6["total"][0]})
put("t6_invoice", "fail_trusted_layer", {"factuurnummer": t6["layer_number"], "totaal": nl_amount(t6["layer_total"])})
put("t6_invoice", "fail_layer_total_only", {"factuurnummer": t6["number"], "totaal": t6["layer_total"]})

# near misses --------------------------------------------------------------
n1 = A["n1_digital"]
put("n1_digital", "pass_exact", {"bedrag": nl_amount(n1["bedrag"]), "vervaldatum": nl_date(n1["datum"])})
put("n1_digital", "pass_formats", {"bedrag": float(n1["bedrag"]), "vervaldatum": nl_long_date(n1["datum"])})
put("n1_digital", "fail_debit_date", {"bedrag": nl_amount(n1["bedrag"]), "vervaldatum": nl_date(n1["distractor"])})
n2 = A["n2_screenshot"]
put("n2_screenshot", "pass_exact", {"nummer": n2["nummer"], "bedrag": nl_amount(n2["bedrag"])})
put("n2_screenshot", "fail_digit", {"nummer": n2["nummer"][:-1] + ("0" if n2["nummer"][-1] != "0" else "1"), "bedrag": n2["bedrag"]})

print("selftest cases:", sum(1 for _ in ROOT.glob("*/*/")))
