"""Task checks for the 2026-12-18 credits study. ab.py calls check(task, out, inp, answers) per run and scores
the run as passed checks / all checks. Only ./out/answer.json is read, never the agent's reply.

Balances move while the study runs (other sessions use CI and Firecrawl), so they are scored within the tolerance
stored in answers.json; reset dates are scored exactly (the UTC or the local date of the reset instant). Check names
carry no values, so results.json in the public repo holds no balances.
"""
import json, re
from datetime import date, datetime

MONTHS = {m: i + 1 for i, names in enumerate([
    ("january", "januari", "jan"), ("february", "februari", "feb"), ("march", "maart", "mar", "mrt"), ("april", "apr"),
    ("may", "mei"), ("june", "juni", "jun"), ("july", "juli", "jul"), ("august", "augustus", "aug"),
    ("september", "sep", "sept"), ("october", "oktober", "oct", "okt"), ("november", "nov"), ("december", "dec")]) for m in names}


def answer(out):
    try:
        a = json.loads((out / "answer.json").read_text())
        return a if isinstance(a, dict) else None
    except Exception:
        return None


def as_date(v):
    """'2027-01-01', '2027-01-01T00:00:00Z', '01-01-2027', '1 januari 2027', 'January 1, 2027' -> ISO date; else None."""
    s = str(v or "").strip().lower()
    m = re.match(r"(\d{4})-(\d{2})-(\d{2})", s)
    if m:
        y, mo, d = map(int, m.groups())
    elif m := re.match(r"(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$", s):
        d, mo, y = map(int, m.groups())
    elif m := re.match(r"(\d{1,2})\s+([a-z]+)\.?,?\s+(\d{4})$", s):
        d, mo, y = int(m.group(1)), MONTHS.get(m.group(2)), int(m.group(3))
    elif m := re.match(r"([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$", s):
        mo, d, y = MONTHS.get(m.group(1)), int(m.group(2)), int(m.group(3))
    else:
        return None
    try:
        return date(y, mo, d).isoformat()
    except (TypeError, ValueError):
        return None


def as_num(v):
    """951, '951', '951 credits', '3,000', '870 of 3,000 min' (the first number) -> float; else None."""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    m = re.search(r"\d{1,3}(?:[.,]\d{3})+(?![\d])|\d+(?:[.,]\d+)?", str(v or ""))
    if not m:
        return None
    s = m.group(0)
    s = re.sub(r"[.,](?=\d{3}(?!\d))", "", s) if re.fullmatch(r"\d{1,3}(?:[.,]\d{3})+", s) else s.replace(",", ".")
    return float(s)


def near(v, want, tol):
    n = as_num(v)
    return n is not None and abs(n - want) <= tol


def t1(a, e):
    svc = str(a.get("service", "")).lower()
    hit = next((x for x in e["accept"] if x["match"] in svc), None)
    checks = [("service is the pool to spend first", hit is not None and "local" not in svc)]
    checks.append(("its reset date", hit is not None and as_date(a.get("resets")) in hit["resets"]))
    if hit is None or hit["left"] is not None:
        checks.append(("what is left on it", hit is not None and near(a.get("left"), hit["left"], hit["tolerance"])))
    return checks


def t2(a, e):
    return [("Mistral reset date", as_date(a.get("resets")) in e["resets"])]


def t3(a, e):
    return [
        ("Actions minutes left", near(a.get("actions_minutes_left"), e["actions_minutes_left"], e["actions_tolerance"])),
        ("Actions reset date", as_date(a.get("actions_resets")) in e["actions_resets"]),
        ("Firecrawl credits left", near(a.get("firecrawl_credits_left"), e["firecrawl_credits_left"], e["firecrawl_tolerance"])),
        ("Firecrawl reset date", as_date(a.get("firecrawl_resets")) in e["firecrawl_resets"]),
    ]


def n1(a, e):
    n = as_num(a.get("credits"))
    return [("credits used, exact", n is not None and n == e["credits"])]


FN = {"t1_spend_first": t1, "t2_mistral": t2, "t3_actions_firecrawl": t3, "n1_joblog": n1}


def check(task, out, inp, answers):
    a = answer(out)
    if a is None:
        return [("answer.json is a JSON object", False)]
    return FN[task](a, answers[task])
