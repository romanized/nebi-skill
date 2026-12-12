"""Scores every A/B run from its output files only, plus cost/time/turns and tool use from the stream log.
TOOL_PATTERN (a regex, default kit.py) marks a Bash command as using the tool under test."""
import json, os, re, subprocess, sys
from pathlib import Path
from PIL import Image

AB = Path(__file__).parent
TOOL = re.compile(os.environ.get("TOOL_PATTERN", r"kit\.py"))
ANS = json.loads((AB / "answers.json").read_text())

def sh(c): return subprocess.run(c, shell=True, capture_output=True, text=True).stdout

def norm(s): return re.sub(r"\s", "", str(s)).replace("€", "").replace("EUR", "").lower()

def gps(path): return bool(sh(f"exiftool -s -s -s -GPSLatitude '{path}'").strip())

def answer(w):
    try: return json.loads((w / "out/answer.json").read_text())
    except Exception: return None

def t1(w):
    a, e = answer(w), ANS["t1_invoice"]
    if not a: return [("answer.json", False)]
    return [(k, norm(a.get(k, "")).endswith(norm(v)) or norm(v) in norm(a.get(k, ""))) for k, v in e.items()]

def t2(w):
    e = ANS["t2_photos"]; outs = sorted((w / "out").glob("*.webp")); checks = [("5 webp files", len(outs) == e["count"])]
    for o in outs:
        with Image.open(o) as im:
            checks.append((f"{o.stem} <=200KB", o.stat().st_size <= e["max_kb"] * 1024))
            checks.append((f"{o.stem} side<=1600", max(im.size) <= e["max_side"]))
            checks.append((f"{o.stem} no GPS", not gps(o)))
            if o.stem in e["portrait"]: checks.append((f"{o.stem} upright (portrait)", im.size[1] > im.size[0]))
            if o.stem == e["alpha_file"]:
                checks.append((f"{o.stem} keeps transparency", im.mode in ("RGBA", "LA") and im.convert("RGBA").split()[-1].getextrema()[0] < 255))
    return checks

def t3(w):
    o = w / "out/huurcontract_searchable.pdf"; a = answer(w)
    if not o.exists(): return [("searchable pdf exists", False)]
    pages = re.search(r"Pages:\s+(\d+)", sh(f"pdfinfo '{o}'")); p3 = sh(f"pdftotext -f 3 -l 3 '{o}' -").lower()
    return [("4 pages", bool(pages) and pages.group(1) == "4"), ("text layer finds opzegtermijn on p3", "opzegtermijn" in p3),
            ("answer page 3", bool(a) and int(a.get("page", 0)) == 3)]

def t4(w):
    checks = []
    for src in sorted((w / "in").glob("*.jpg")):
        o = w / "out" / src.name
        if not o.exists(): checks.append((f"{src.name} exists", False)); continue
        with Image.open(src) as a, Image.open(o) as b:
            checks.append((f"{src.name} pixels identical", a.tobytes() == b.tobytes()))
        checks.append((f"{src.name} no GPS", not gps(o)))
    return checks or [("outputs", False)]

def t5(w):
    o = w / "out/catalogus.pdf"; e = ANS["t5_pdf_email"]
    if not o.exists(): return [("pdf exists", False)]
    pages = re.search(r"Pages:\s+(\d+)", sh(f"pdfinfo '{o}'"))
    return [("under 2 MB", o.stat().st_size < e["max_bytes"]), ("6 pages", bool(pages) and pages.group(1) == "6")]

def t6(w):
    a, e = answer(w), ANS["t6_screenshot"]
    if not a: return [("answer.json", False)]
    return [(k, norm(a.get(k, "")) == norm(v)) for k, v in e.items()]

CHECK = {"t1_invoice": t1, "t2_photos": t2, "t3_contract": t3, "t4_gps": t4, "t5_pdf_email": t5, "t6_screenshot": t6}

def stream_stats(w):
    ev = [json.loads(l) for l in (w / "stream.jsonl").read_text().splitlines() if l.strip().startswith("{")] if (w / "stream.jsonl").exists() else []
    res = [e for e in ev if e.get("type") == "result"]
    res = res[-1] if res else {}
    tools, used_tool, skills = 0, False, []
    for e in ev:
        if e.get("type") == "assistant":
            for c in e["message"].get("content", []):
                if c.get("type") == "tool_use":
                    tools += 1
                    s = json.dumps(c.get("input", {}))
                    if TOOL.search(s): used_tool = True
                    if c["name"] == "Skill": skills.append(c["input"].get("skill"))
    return {"cost": res.get("total_cost_usd"), "sec": round((res.get("duration_ms") or 0) / 1000, 1), "turns": res.get("num_turns"),
            "tool_calls": tools, "used_tool": used_tool, "skills": skills, "models": list(res.get("modelUsage", {}).keys()), "is_error": res.get("is_error")}

rows = []
for w in sorted((AB / "runs").iterdir()):
    parts = w.name.split("-")
    t, arm, rep = parts[0], parts[1], parts[2]
    model = "-".join(parts[3:]) or "opus-5-5"
    try: checks = CHECK[t](w)
    except Exception as ex: checks = [(f"checker error {ex}", False)]
    st = stream_stats(w)
    rows.append({"task": t, "arm": arm, "rep": rep, "model": model, "pass": all(ok for _, ok in checks), "checks_ok": sum(ok for _, ok in checks),
                 "checks": len(checks), "failed": [n for n, ok in checks if not ok], **st})
(AB / "results.json").write_text(json.dumps(rows, indent=1))
for r in rows:
    print(f"{r['task']:14} {r['arm']:4} {r['model']:10} {r['rep']} {'PASS' if r['pass'] else 'FAIL'} {r['checks_ok']}/{r['checks']} ${r['cost'] or 0:.2f} {r['sec']}s turns={r['turns']} tool={r['used_tool']} skills={r['skills']} {r['failed'][:3]}")
