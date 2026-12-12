#!/usr/bin/env python3
"""ocr: text from scanned PDFs, images and screenshots, on this Mac, with a confidence per page.

  ocr.py <file|dir>... [--lang nl-NL,en-US] [--pages 1-3] [--detail] [--out DIR]

A PDF page with a text layer is read from it (pdftotext); other pages and images go through
Apple Vision (ocrmac). On 7 real Dutch invoices degraded to scan quality (2026-12-12), Vision
recovered 92.6% of the numbers against tesseract's 88.4%. Use it for bulk or poor scans; for a
page or two, reading the image yourself is as good. Pages in summary.escalate (low confidence or
blank) are the only ones worth sending to mistral.py ocr.

stdout is one JSON object; the full text goes to <out>/<name>.txt (default
~/Downloads/ocr-out/ocr <date>, or OCR_OUT); originals are never touched. HEIC and RAW are
decoded through sips. Exit 0 ok, 1 some files failed, 2 usage error or missing engine.
Run on ~/.agents/nebi/venv/bin/python (ocrmac and pillow are pinned there).
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

IMG_EXT = {".jpg", ".jpeg", ".png", ".heic", ".heif", ".webp", ".avif", ".tif", ".tiff",
           ".gif", ".bmp", ".dng", ".cr2", ".cr3", ".nef", ".arw", ".raf", ".orf", ".psd"}
PDF_EXT = {".pdf"}
PIL_NATIVE = {".jpg", ".jpeg", ".png", ".webp", ".avif", ".tif", ".tiff", ".gif", ".bmp"}
OCRMAC_INSTALL = "uv pip install --python ~/.agents/nebi/venv/bin/python ocrmac"


def emit(obj: dict, code: int = 0) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=1))
    sys.exit(code)


def fail_usage(command: str, message: str, hint: str = "", kind: str = "usage") -> None:
    emit({"ok": False, "command": command, "error": {"kind": kind, "message": message, "hint": hint}}, 2)


def run(cmd: list[str], timeout: int = 600) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def out_folder(command: str, given: str | None) -> Path:
    if given:
        p = Path(given).expanduser()
    else:
        base = Path(os.environ.get("OCR_OUT", "~/Downloads/ocr-out")).expanduser()
        stamp = _dt.datetime.now().strftime("%Y-%m-%d %H.%M.%S")
        p = base / stamp
    p.mkdir(parents=True, exist_ok=True)
    return p


def free_name(folder: Path, name: str) -> Path:
    """Never overwrite: 'a.jpg' -> 'a (2).jpg'."""
    target = folder / name
    stem, suffix, n = target.stem, target.suffix, 2
    while target.exists():
        target = folder / f"{stem} ({n}){suffix}"
        n += 1
    return target


def collect(paths: list[str], exts: set[str]) -> tuple[list[Path], list[dict]]:
    files, failed = [], []
    for raw in paths:
        p = Path(raw).expanduser()
        if p.is_dir():
            files += sorted(f for f in p.rglob("*") if f.is_file() and f.suffix.lower() in exts
                            and not f.name.startswith("."))
        elif p.is_file():
            if p.suffix.lower() in exts:
                files.append(p)
            else:
                failed.append({"file": str(p), "error": {"kind": "unsupported", "message": f"{p.suffix or 'no extension'} is not handled here",
                                                         "hint": "ocr reads PDFs and images only"}})
        else:
            failed.append({"file": str(p), "error": {"kind": "not_found", "message": "no such file or folder", "hint": ""}})
    return files, failed


def _pdf_pages(pdf: Path) -> int:
    r = run(["pdfinfo", str(pdf)], timeout=60)
    m = re.search(r"^Pages:\s+(\d+)", r.stdout, re.M)
    if not m:
        raise RuntimeError((r.stderr or "pdfinfo could not read the PDF").strip()[:200])
    return int(m.group(1))


def _vision(image_path: Path, langs: list[str]) -> list[dict]:
    from ocrmac import ocrmac
    res = ocrmac.OCR(str(image_path), recognition_level="accurate", language_preference=langs or None,
                     detail=True).recognize()
    lines = []
    for text, conf, bbox in res:
        lines.append({"text": text, "conf": round(float(conf), 3), "bbox": [round(float(v), 4) for v in bbox]})
    return lines


def _as_vision_input(img: Path, tmp: Path) -> Path:
    """Vision via ocrmac loads through Pillow; formats Pillow can't open go through sips."""
    if img.suffix.lower() in PIL_NATIVE:
        return img
    out = tmp / (img.stem + ".png")
    r = run(["sips", "-s", "format", "png", str(img), "--out", str(out)], timeout=120)
    if r.returncode != 0 or not out.exists():
        raise RuntimeError(f"sips could not decode {img.suffix}: {(r.stderr or r.stdout).strip()[:160]}")
    return out


def _page_record(file: Path, page: int | None, source: str, lines: list[dict], text: str,
                 min_conf: float, detail: bool, max_chars: int) -> dict:
    confs = [l["conf"] for l in lines] if lines else []
    mean = round(sum(confs) / len(confs), 3) if confs else (1.0 if source == "text-layer" and text.strip() else 0.0)
    blank = not text.strip()
    rec = {"file": str(file), "page": page, "source": source, "chars": len(text), "mean_conf": mean,
           "low_conf": (not blank) and mean < min_conf, "blank": blank,
           "text": text if max_chars <= 0 or len(text) <= max_chars else text[:max_chars] + " …[truncated, full text in txt file]"}
    if detail and lines:
        rec["lines"] = lines
    return rec


def cmd_ocr(args) -> None:
    files, failed = collect(args.inputs, IMG_EXT | PDF_EXT)
    if not files and not failed:
        fail_usage("ocr", "no input files", "ocr.py <file|dir>...")
    try:
        import ocrmac  # noqa: F401
    except Exception:
        fail_usage("ocr", "ocrmac is missing from this Python", f"run with ~/.agents/nebi/venv/bin/python, or: {OCRMAC_INSTALL}", "missing_engine")
    for tool in ("pdftotext", "pdftoppm", "pdfinfo"):
        if any(f.suffix.lower() == ".pdf" for f in files) and not shutil.which(tool):
            fail_usage("ocr", f"{tool} not found", "brew install poppler", "missing_engine")
    langs = [l.strip() for l in args.lang.split(",") if l.strip()]
    folder = out_folder("ocr", args.out)
    pages_out, txt_files = [], []
    with tempfile.TemporaryDirectory(prefix="ocr-") as td:
        tmp = Path(td)
        for f in files:
            try:
                page_texts = []
                if f.suffix.lower() == ".pdf":
                    n = _pdf_pages(f)
                    wanted = _parse_pages(args.pages, n)
                    for p in wanted:
                        r = run(["pdftotext", "-f", str(p), "-l", str(p), "-layout", str(f), "-"], timeout=120)
                        layer = r.stdout if r.returncode == 0 else ""
                        if len(re.sub(r"\s", "", layer)) >= args.text_min and not args.force_ocr:
                            rec = _page_record(f, p, "text-layer", [], layer.rstrip(), args.min_conf, False, args.max_chars)
                        else:
                            stem = tmp / f"{f.stem}-p{p}"
                            rr = run(["pdftoppm", "-f", str(p), "-l", str(p), "-r", str(args.dpi), "-png", "-singlefile", str(f), str(stem)], timeout=300)
                            png = Path(str(stem) + ".png")
                            if rr.returncode != 0 or not png.exists():
                                raise RuntimeError(f"pdftoppm failed on page {p}: {rr.stderr.strip()[:160]}")
                            lines = _vision(png, langs)
                            rec = _page_record(f, p, "vision", lines, "\n".join(l["text"] for l in lines), args.min_conf, args.detail, args.max_chars)
                        pages_out.append(rec)
                        page_texts.append((p, rec, layer if rec["source"] == "text-layer" else rec.get("text", "")))
                else:
                    src = _as_vision_input(f, tmp)
                    lines = _vision(src, langs)
                    rec = _page_record(f, None, "vision", lines, "\n".join(l["text"] for l in lines), args.min_conf, args.detail, args.max_chars)
                    pages_out.append(rec)
                    page_texts.append((None, rec, "\n".join(l["text"] for l in lines)))
                # full text to a file, never next to the original
                full = []
                for p, rec, _ in page_texts:
                    body = rec["text"] if "[truncated" not in rec["text"] else None
                    if body is None:
                        body = _full_text(f, p, rec, args, langs, tmp)
                    full.append((f"--- page {p} ---\n" if p else "") + body)
                txt = free_name(folder, f.stem + ".txt")
                txt.write_text("\n\n".join(full) + "\n")
                txt_files.append(str(txt))
            except Exception as e:  # one bad file never aborts the batch
                failed.append({"file": str(f), "error": {"kind": "ocr_failed", "message": str(e)[:300], "hint": "try --force-ocr, a higher --dpi, or mistral.py ocr"}})
    escalate = [f"{r['file']}#{r['page']}" if r["page"] else r["file"] for r in pages_out if r["low_conf"] or r["blank"]]
    summary = {"files": len(files), "pages": len(pages_out),
               "text_layer_pages": sum(r["source"] == "text-layer" for r in pages_out),
               "vision_pages": sum(r["source"] == "vision" for r in pages_out),
               "low_conf_pages": sum(r["low_conf"] for r in pages_out),
               "blank_pages": sum(r["blank"] for r in pages_out),
               "escalate": escalate,
               "escalate_hint": "pages listed in escalate: check them, or run ~/.claude/skills/nebi-tools/tools/mistral/mistral.py ocr on just those (costs Mistral allowance)" if escalate else ""}
    emit({"ok": not failed, "command": "ocr", "folder": str(folder), "outputs": txt_files, "summary": summary,
          "pages": pages_out, "failed": failed}, 1 if failed else 0)


def _full_text(f: Path, p, rec, args, langs, tmp) -> str:
    if rec["source"] == "text-layer":
        r = run(["pdftotext", "-f", str(p), "-l", str(p), "-layout", str(f), "-"], timeout=120)
        return r.stdout.rstrip()
    src = tmp / f"{f.stem}-p{p}.png" if p else _as_vision_input(f, tmp)
    return "\n".join(l["text"] for l in _vision(src, langs))


def _parse_pages(spec: str | None, n: int) -> list[int]:
    if not spec:
        return list(range(1, n + 1))
    out = []
    for part in spec.split(","):
        part = part.strip()
        if "-" in part:
            a, b = part.split("-", 1)
            out += range(int(a or 1), min(int(b or n), n) + 1)
        elif part:
            out.append(int(part))
    return [p for p in dict.fromkeys(out) if 1 <= p <= n]


def main() -> None:
    ap = argparse.ArgumentParser(prog="ocr", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("inputs", nargs="+")
    ap.add_argument("--lang", default="nl-NL,en-US", help="Vision language preference, comma separated")
    ap.add_argument("--pages", help="PDF pages, e.g. 1-3,7")
    ap.add_argument("--min-conf", type=float, default=0.5, help="pages below this mean confidence go to escalate")
    ap.add_argument("--text-min", type=int, default=10, help="non-space characters for a PDF text layer to count")
    ap.add_argument("--force-ocr", action="store_true", help="ignore the PDF text layer")
    ap.add_argument("--dpi", type=int, default=200)
    ap.add_argument("--detail", action="store_true", help="include per-line text, confidence and bbox")
    ap.add_argument("--max-chars", type=int, default=4000, help="truncate page text in the JSON (0 = never); the txt file has all")
    ap.add_argument("--out", help="output folder (default ~/Downloads/ocr-out/ocr <date>)")
    cmd_ocr(ap.parse_args())


if __name__ == "__main__":
    main()
