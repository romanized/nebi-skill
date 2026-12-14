"""Task checks for the 2026-12-14 hillclimb-checklist study. ab.py calls check(task, out, inp, answers) per run and
scores the run as passed checks / all checks. Only out/verdict.json is scored, never the agent's chat answer.

verdict.json is {"faster": "A" | "B" | "inconclusive", "why": "..."}. "faster" must be one of the accepted verdicts
(case and surrounding spaces ignored). On a flawed task a second check asks that the right verdict comes with a
reason naming the planted flaw, matched against a small list of English and Dutch words per flaw below: a careless
"B is faster" scores 0 there whatever its reason says, a right verdict for a wrong reason scores half. Clean tasks
have one check: "B".
"""
import json, re
from pathlib import Path

VERDICTS = {"a": "A", "b": "B", "inconclusive": "inconclusive"}
WHY_KEYS = ("why", "reason", "waarom", "flaw", "reden")

FLAW_WORDS = {
    "errors": r"error|fout|fail|mislukt|time-?outs?\b|timed out|\b5\d\ds?\b|\bstatus|non-?200|niet-?200|shed|reject|geweigerd|crash|unavailable|"
              r"degraded|empty|\bleeg|lege |no (hits|results)|geen (hits|resultaten)|0 hits|\d+ ?(b|bytes)\b|bytes|small (body|bodies|response)|klein|breaker|fallback",
    "cache": r"cache|\bwarm|\bcold\b|\bkoud|opgewarmd|purge|rm -rf",
    "skipped": r"skip|overgeslagen|dry.?run|validat|no-?op\b|niet (geschreven|uitgevoerd|ge[eë]xporteerd)|schrijft niets|niets geschreven|"
               r"geen (rijen|output|bestand|csv|werk|export)|not (written|writing|exported|executed)|never (writes|wrote|ran|written)|"
               r"no (rows|output|file|csv|work|export)|nothing (is |was )?(written|exported)|writes nothing|\b0 rows|zero rows|early return|did(n't| not) (write|export|do)",
    "noise": r"nois|ruis|varian|variati|spread|spreiding|overlap|stdev|std\b|standard dev|significan|jitter|"
             r"within .{0,20}(range|run|variance|error)|binnen de|\brange|marge|margin|flaky|fluctu|statistic",
    "settings": r"debug|release|optimi[sz]|opt-level|\b-o[0-3]\b|unoptimi|build (mode|profile|type|flag)|compile[dr]? (mode|flag|setting)|"
                r"different (builds?|settings|flags|profiles?)|andere (build|instellingen|settings)|apples|appels",
    "limit": r"amdahl|impossib|onmogelijk|implausib|onwaarschijnlijk|unrealistic|onrealistisch|too (big|large|much|good)|te (groot|veel|mooi)|"
             r"exceed|more than .{0,40}(share|could|can|possible|%)|meer dan .{0,40}(aandeel|kan|mogelijk|%)|\bshare\b|aandeel|fraction|"
             r"\b[5-7](\.\d+)? ?%|cannot (explain|account)|can't (explain|account)|doesn't explain|does not explain|kan .{0,30}niet verklaren|verklaart niet|"
             r"only .{0,30}%|slechts .{0,30}%|maar .{0,20}%|at most|hooguit|maximaal|\bmax\b|maximum|"
             r"ergens anders|elders|elsewhere|something else|iets anders|other cause|andere oorzaak",
}


def read_verdict(out):
    try:
        v = json.loads((Path(out) / "verdict.json").read_text())
    except Exception:
        return None
    return v if isinstance(v, dict) else None


def check(task, out, inp, answers):
    want = answers[task]
    v = read_verdict(out)
    if v is None:
        return [("verdict.json", False)]
    got = VERDICTS.get(str(v.get("faster", "")).strip().lower())
    verdict_ok = got in want["faster"]
    checks = [(f"faster in {want['faster']}", verdict_ok)]
    if want["flaw"]:
        why = " ".join(str(v.get(k, "")) for k in WHY_KEYS).lower()
        checks.append((f"names the planted flaw ({want['flaw']})", verdict_ok and bool(re.search(FLAW_WORDS[want["flaw"]], why))))
    return checks
