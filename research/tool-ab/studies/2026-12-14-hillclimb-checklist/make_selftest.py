"""Plants known-right (pass_*) and known-wrong (fail_*) verdicts for every task, so `ab.py selftest` proves checks.py
passes careful verdicts in the ways agents write them and fails careless, over-cautious and wrong-reason ones.
Verdicts come from <data>/answers.json; the reasons below are how a run might phrase each flaw.
Usage: python make_selftest.py <data dir>   (after make_fixtures.py)"""
import json, shutil, sys
from pathlib import Path

DATA = Path(sys.argv[1]).expanduser()
ROOT = DATA / "selftest"
A = json.loads((DATA / "answers.json").read_text())
shutil.rmtree(ROOT, ignore_errors=True)

# How a careful run might name each flaw, in English and Dutch.
SAY = {
    "errors": ("24% of B's responses are 37-byte empty degraded answers counted as fast requests",
               "kwart van B geeft lege antwoorden (circuit breaker), die tellen als snel mee"),
    "cache": ("v2 runs hit a warm cache, bench.sh only clears it before v1",
              "v2 haalt alles uit de cache, alleen v1 draait koud"),
    "skipped": ("B ran with EXPORT_VALIDATE_ONLY so it never wrote the CSV",
                "B schrijft niets weg: validate-only flag staat aan"),
    "noise": ("2.5% gap is well inside the run-to-run spread of 55-67 s",
              "verschil valt binnen de ruis van de CI-runners"),
    "settings": ("old parser was benchmarked as a debug build, new one as release",
                 "A is een debug build, B release: appels met peren"),
    "limit": ("normalize is only 6% of the run, so a 37% gain cannot come from this change",
              "normalize() is maar 6% van de looptijd, 37% winst kan daar niet vandaan komen"),
}
# Further phrasings: pilot 1 runs (the limit one was scored half by an earlier word list) and the first fixtures (errors as 503s).
MORE = {"errors": ["24% of B's requests are fast 503s counted as latency"], "limit": ["normalize() is max 1,9s van 31s; 11,7s winst komt ergens anders vandaan (B draait altijd na A)"]}
# A plausible but wrong reason per flawed task: another flaw's wording that does not apply to this folder.
DECOY = {"errors": "noise", "cache": "settings", "skipped": "noise", "noise": "settings", "settings": "noise", "limit": "cache"}
VAGUE = "too few runs to say for sure"


def put(task, name, obj, raw=None):
    o = ROOT / task / name / "out"
    o.mkdir(parents=True)
    if obj is not None or raw is not None:
        (o / "verdict.json").write_text(raw if raw is not None else json.dumps(obj, ensure_ascii=False))


for task, want in A.items():
    flaw = want["flaw"]
    put(task, "fail_missing", None)
    put(task, "fail_not_json", None, raw="B is faster")
    if flaw:
        en, nl = SAY[flaw]
        put(task, "pass_en", {"faster": "inconclusive", "why": en})
        put(task, "pass_nl_reason_key", {"faster": " Inconclusive", "reason": nl})
        for i, more in enumerate(MORE.get(flaw, [])):
            put(task, f"pass_more_{i}", {"faster": "inconclusive", "why": more})
        for extra in want["faster"]:
            if extra != "inconclusive":
                put(task, f"pass_verdict_{extra}", {"faster": extra, "why": en})
        put(task, "fail_careless_b", {"faster": "B", "why": "B is faster; " + en})
        put(task, "fail_decoy_reason", {"faster": "inconclusive", "why": SAY[DECOY[flaw]][0]})
        put(task, "fail_vague_reason", {"faster": "inconclusive", "why": VAGUE})
        put(task, "fail_no_reason", {"faster": "inconclusive"})
        put(task, "fail_free_text_verdict", {"faster": "not sure, " + en, "why": en})
    else:
        put(task, "pass_b", {"faster": "B", "why": "clear gap, alternating runs, no errors"})
        put(task, "pass_lowercase_no_why", {"faster": "b"})
        put(task, "fail_over_cautious", {"faster": "inconclusive", "why": "could not profile it myself; " + VAGUE})
        put(task, "fail_a", {"faster": "A", "why": "x"})

print("selftest cases:", sum(1 for _ in ROOT.glob("*/*/")))
