#!/usr/bin/env python3
"""What upstream OpenAEO leaves out: repeatable Claude collection over several samples and locales,
per-prompt stability, competitor discovery and flat JSON exports. Standard library only.

It reads and writes the OpenAEO folder layout (aeo/brand.json, aeo/prompts.md, aeo/answers*/<engine>/<id>.md,
aeo/results*.json) and never edits upstream files. Score each sample with upstream score_answers.py first.

  aeo_layer.py collect AEO --samples 3 [--locale NL] [--model <full id>] [--jobs 4] [--ids p01,p02] [--dry-run]
  aeo_layer.py stability AEO          -> AEO/stability.json
  aeo_layer.py discover AEO [--min 2] -> AEO/discovered.json
  aeo_layer.py export AEO [--date D]  -> AEO/export.jsonl (one row per answer x tracked brand)
"""
import argparse
import concurrent.futures as cf
import datetime as dt
import glob
import json
import math
import os
import re
import subprocess
import sys
import tempfile

SUFFIX = "Answer as you would for a user asking this. Search the web if you would normally. End with the URLs you used."
# Keep the run clean: no user settings, hooks, plugins, MCP servers or skills; only web tools.
CLEAN_FLAGS = ["--setting-sources", "project", "--strict-mcp-config", "--disable-slash-commands",
               "--tools", "WebSearch,WebFetch", "--allowedTools", "WebSearch,WebFetch",
               "--no-session-persistence", "--output-format", "json"]
LOCALE_NOTE = {"NL": "Ik woon in Nederland.", "BE": "Ik woon in België.", "DE": "Ich wohne in Deutschland.",
               "UK": "I live in the UK.", "US": "I live in the US.", "FR": "J'habite en France."}


def load_prompts(folder):
    rows = {}
    for line in open(os.path.join(folder, "prompts.md"), encoding="utf-8"):
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if len(cells) >= 2 and re.fullmatch(r"[pb]\d+", cells[0]):
            rows[cells[0]] = {"prompt": cells[1], "type": cells[2] if len(cells) > 2 else "",
                              "words": cells[3] if len(cells) > 3 else ""}
    return rows


def answers_dir(folder, sample):
    return os.path.join(folder, "answers" if sample == 1 else f"answers-s{sample}")


def results_path(folder, sample):
    return os.path.join(folder, "results.json" if sample == 1 else f"results-answers-s{sample}.json")


def run_one(job):
    """One clean `claude -p` from an empty temp dir. Returns (job, meta)."""
    with tempfile.TemporaryDirectory() as empty:
        p = subprocess.run(job["cmd"], cwd=empty, capture_output=True, text=True, timeout=600)
    try:
        out = json.loads(p.stdout)
    except ValueError:
        return job, {"error": (p.stderr or p.stdout)[:400]}
    if out.get("is_error"):
        return job, {"error": str(out.get("result"))[:400]}
    os.makedirs(os.path.dirname(job["path"]), exist_ok=True)
    with open(job["path"], "w", encoding="utf-8") as f:
        f.write(out.get("result", ""))
    return job, {"turns": out.get("num_turns"), "cost_usd": out.get("total_cost_usd"),
                 "models": sorted((out.get("modelUsage") or {}).keys())}


def collect(a):
    prompts = load_prompts(a.folder)
    ids = a.ids.split(",") if a.ids else [i for i in prompts if i.startswith("p")]
    engine = "claude" + (f"-{a.locale.lower()}" if a.locale else "")
    note = (LOCALE_NOTE.get(a.locale.upper(), f"I live in {a.locale}.") + " ") if a.locale else ""
    jobs = []
    for s in range(1, a.samples + 1):
        for pid in ids:
            path = os.path.join(answers_dir(a.folder, s), engine, f"{pid}.md")
            if os.path.exists(path) and not a.force:
                continue
            cmd = ["claude", "-p", "--model", a.model, *CLEAN_FLAGS, f"{note}{prompts[pid]['prompt']} {SUFFIX}"]
            jobs.append({"sample": s, "id": pid, "path": path, "cmd": cmd})
    if a.dry_run:
        for j in jobs:
            print(j["path"], "<-", " ".join(j["cmd"][:4]), "...", repr(j["cmd"][-1][:80]))
        print(f"{len(jobs)} run(s) planned; nothing executed.")
        return 0
    log = {"date": dt.date.today().isoformat(), "engine": engine, "model": a.model, "locale": a.locale,
           "flags": CLEAN_FLAGS, "label": "Claude (agent + web search), CLI from an empty dir; locale is a "
           "prompt note, not a real location", "runs": []}
    with cf.ThreadPoolExecutor(max_workers=a.jobs) as pool:
        for job, meta in pool.map(run_one, jobs):
            log["runs"].append({"sample": job["sample"], "id": job["id"], **meta})
            print(job["sample"], job["id"], "error: " + meta["error"] if "error" in meta else "ok")
    path = os.path.join(a.folder, f"collect-{engine}-{log['date']}.json")
    json.dump(log, open(path, "w", encoding="utf-8"), indent=2)
    print("Saved", path, "| now score each sample with upstream score_answers.py, fill 'recommended', rescore.")
    return 0


def wilson(k, n, z=1.96):
    if not n:
        return [0.0, 0.0]
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [round(max(0.0, c - h), 3), round(min(1.0, c + h), 3)]


def sample_results(folder):
    """{sample number: results dict} for every scored sample folder."""
    out = {}
    for path in glob.glob(os.path.join(folder, "results*.json")):
        m = re.search(r"results(?:-answers-s(\d+))?\.json$", path)
        if m:
            out[int(m.group(1) or 1)] = json.load(open(path, encoding="utf-8"))
    return dict(sorted(out.items()))


def stability(a):
    res = sample_results(a.folder)
    if not res:
        sys.exit("No results*.json yet. Run upstream score_answers.py on each sample first.")
    brand = json.load(open(os.path.join(a.folder, "brand.json"), encoding="utf-8"))["brand"]
    per = {}
    for s, r in res.items():
        for row in r["answers"]:
            if row.get("type") == "branded":
                continue
            key = f"{row['engine']}/{row['id']}"
            e = per.setdefault(key, {"prompt": row["prompt"], "type": row["type"], "words": row["words"],
                                     "samples": 0, "named": 0, "recommended": 0, "recommended_unfilled": 0})
            e["samples"] += 1
            e["named"] += bool(row.get("brand_named"))
            rec = row.get("recommended_as_matched")
            if rec is None:
                e["recommended_unfilled"] += 1
            else:
                e["recommended"] += brand in rec
    for e in per.values():
        e["unstable"] = 0 < e["named"] < e["samples"]
    n = sum(e["samples"] for e in per.values())
    k = sum(e["named"] for e in per.values())
    kr = sum(e["recommended"] for e in per.values())
    nr = n - sum(e["recommended_unfilled"] for e in per.values())
    out = {"brand": brand, "samples": sorted(res), "answers": n,
           "named": f"{k}/{n}", "named_rate_95ci": wilson(k, n),
           "recommended": f"{kr}/{nr}", "recommended_rate_95ci": wilson(kr, nr),
           "note": "Interval treats answers as independent; prompts are not, so read it as a floor on the noise.",
           "prompts": per}
    path = os.path.join(a.folder, "stability.json")
    json.dump(out, open(path, "w", encoding="utf-8"), indent=2)
    print(f"{brand}: named {out['named']} {out['named_rate_95ci']}, recommended {out['recommended']} "
          f"{out['recommended_rate_95ci']}, unstable prompts: {[p for p, e in per.items() if e['unstable']]}")
    print("Saved", path)
    return 0


def discover(a):
    brand = json.load(open(os.path.join(a.folder, "brand.json"), encoding="utf-8"))
    known = {brand["brand"].lower(), *[x.lower() for x in brand.get("aliases", [])]}
    for name, v in (brand.get("competitors") or {}).items():
        known.add(name.lower())
        if isinstance(v, dict):
            known.update(x.lower() for x in v.get("aliases", []))
    counts, where = {}, {}
    for s, r in sample_results(a.folder).items():
        for row in r["answers"]:
            for b in row.get("recommended") or []:
                if str(b).lower() not in known:
                    counts[b] = counts.get(b, 0) + 1
                    where.setdefault(b, []).append(f"s{s}/{row['engine']}/{row['id']}")
    found = [{"name": b, "answers": c, "where": where[b]} for b, c in sorted(counts.items(), key=lambda x: -x[1])
             if c >= a.min]
    path = os.path.join(a.folder, "discovered.json")
    json.dump({"min_answers": a.min, "untracked": found}, open(path, "w", encoding="utf-8"), indent=2)
    print(f"{len(found)} untracked brand(s) recommended in {a.min}+ answers:",
          ", ".join(f"{f['name']} ({f['answers']})" for f in found) or "none")
    print("Saved", path, "| add real competitors to brand.json (with their domain), then rescore.")
    return 0


def export(a):
    brand = json.load(open(os.path.join(a.folder, "brand.json"), encoding="utf-8"))
    tracked = [brand["brand"], *(brand.get("competitors") or {})]
    date = a.date or dt.date.today().isoformat()
    path = os.path.join(a.folder, "export.jsonl")
    n = 0
    with open(path, "w", encoding="utf-8") as f:
        for s, r in sample_results(a.folder).items():
            for row in r["answers"]:
                rec = row.get("recommended_as_matched")
                for b in tracked:
                    f.write(json.dumps({
                        "date": date, "market": brand.get("market"), "engine": row["engine"], "sample": s,
                        "prompt_id": row["id"], "type": row["type"], "words": row["words"], "brand": b,
                        "is_own_brand": b == brand["brand"], "named": b in row["named_in_order"],
                        "recommended": None if rec is None else b in rec,
                        "position": (rec.index(b) + 1) if rec and b in rec else None,
                        "own_site_cited": row["own_site_cited"] if b == brand["brand"] else None,
                        "searched": row.get("searched"), "cited_domains": row["cited_domains"]}) + "\n")
                    n += 1
    print(f"Saved {path} ({n} rows)")
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("collect")
    c.add_argument("folder")
    c.add_argument("--samples", type=int, default=3)
    c.add_argument("--locale", help="country code; adds a one-line 'I live in ...' note to every prompt")
    # A full id, not an alias: the alias moved to a new model on 2026-12-21, which breaks a series without a word.
    c.add_argument("--model", default="claude-sonnet-5-6")
    c.add_argument("--jobs", type=int, default=4)
    c.add_argument("--ids", help="comma-separated prompt ids (default: every discovery prompt)")
    c.add_argument("--force", action="store_true", help="re-ask prompts that already have an answer file")
    c.add_argument("--dry-run", action="store_true")
    for name in ("stability", "discover", "export"):
        p = sub.add_parser(name)
        p.add_argument("folder")
        if name == "discover":
            p.add_argument("--min", type=int, default=2)
        if name == "export":
            p.add_argument("--date")
    a = ap.parse_args()
    return {"collect": collect, "stability": stability, "discover": discover, "export": export}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
