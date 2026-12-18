"""Fixtures for the 2026-12-18 credits study: python3 make_fixtures.py <data>

Builds <data>/tasks/<task>/in/ and <data>/answers.json. The balance tasks have no inputs; their truth is read live
at fixture time from the sources the engine itself reads (firecrawl credit-usage --json, actions-budget.mjs --json)
and from the engine's own rows (--json --refresh) for the spend-first pick and the Mistral reset. The two are
cross-checked. Real balances stay in <data>, outside the public repo.
"""
import json, random, subprocess, sys
from datetime import date, datetime, timezone
from pathlib import Path

HOME = Path.home()


def run_json(cmd):
    out = subprocess.run(cmd, capture_output=True, text=True, timeout=120).stdout
    return json.loads(out[out.index("{"):])


def utc_date(iso):
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).date().isoformat() if iso else None


def local_date(iso):
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone().date().isoformat() if iso else None


def dates(iso):
    return sorted({utc_date(iso), local_date(iso)})


def joblog(inp):
    """A Firecrawl job log with one domain's crawls on 9 December to add up; other days, domains and job types around it."""
    rnd = random.Random(1218)
    target, others = "www.vloerkleed-voorbeeld.nl", ["docs.example-shop.com", "blog.tuinmeubel-demo.nl", "www.vloerkleed-voorbeeld.nl"]
    rows, total = [], 0
    for day in range(6, 13):
        for _ in range(rnd.randint(4, 7)):
            dom = rnd.choice(others)
            kind = rnd.choice(["crawl", "scrape", "map", "crawl"])
            hour = rnd.randint(8, 19)
            status = rnd.choice(["completed"] * 5 + ["failed"])
            pages = 0 if status == "failed" else (rnd.randint(5, 120) if kind == "crawl" else 1)
            credits = pages if kind != "map" else (0 if status == "failed" else 1)
            if day == 9 and dom == target and kind != "crawl":
                kind = "scrape"
            rows.append({"id": f"{rnd.getrandbits(48):012x}", "type": kind, "url": f"https://{dom}/" + ("" if kind == "crawl" else rnd.choice(["", "about", "products", "contact"])),
                         "startedAt": f"2026-12-{day:02d}T{hour:02d}:{rnd.randint(0, 59):02d}:{rnd.randint(0, 59):02d}Z", "status": status,
                         "pagesScraped": pages, "creditsUsed": credits})
    # make sure the target day has two completed crawls and a failed one
    for pages, status in ((87, "completed"), (0, "failed"), (41, "completed")):
        rows.append({"id": f"{rnd.getrandbits(48):012x}", "type": "crawl", "url": f"https://{target}/", "startedAt": f"2026-12-09T{rnd.randint(9, 17):02d}:{rnd.randint(0, 59):02d}:00Z",
                     "status": status, "pagesScraped": pages, "creditsUsed": pages})
    rows.sort(key=lambda r: r["startedAt"])
    total = sum(r["creditsUsed"] for r in rows if r["type"] == "crawl" and target in r["url"] and r["startedAt"].startswith("2026-12-09"))
    (inp / "firecrawl-jobs.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    return total


def main():
    data = Path(sys.argv[1])
    tasks = data / "tasks"
    for t in ("t1_spend_first", "t2_mistral", "t3_actions_firecrawl", "n1_joblog"):
        (tasks / t / "in").mkdir(parents=True, exist_ok=True)

    eng = run_json(["node", str(HOME / ".claude/nebi/credits.mjs"), "--json", "--refresh"])
    rows = {r["id"]: r for r in eng["rows"]}
    fc = run_json(["firecrawl", "credit-usage", "--json"])["data"]
    ab = run_json(["node", str(HOME / ".claude/nebi/actions-budget.mjs"), "--json"])
    y, m = (int(x) for x in ab["month"].split("-"))
    actions_reset = date(y + (m == 12), m % 12 + 1, 1).isoformat()

    a = {"made": datetime.now(timezone.utc).isoformat()}
    soon = [r for r in eng["rows"] if r["spendSoon"]]
    a["t1_spend_first"] = {"accept": [{"id": r["id"], "name": r["name"], "match": r["name"].split()[0].lower() if r["group"] == "tools" else r["name"].lower(),
                                       "left": r["left"]["value"], "tolerance": max(25, 0.03 * (r["left"]["limit"] or 0)), "resets": dates(r["resetsAt"])} for r in soon]}
    a["t2_mistral"] = {"resets": sorted({d for k in ("mistral-vibe", "mistral-api") for d in dates(rows[k]["resetsAt"])})}
    a["t3_actions_firecrawl"] = {
        "actions_minutes_left": ab["quota"] - ab["used"], "actions_tolerance": 150, "actions_resets": [actions_reset],
        "firecrawl_credits_left": fc["remainingCredits"], "firecrawl_tolerance": 25, "firecrawl_resets": dates(fc["billingPeriodEnd"])}
    a["n1_joblog"] = {"credits": joblog(tasks / "n1_joblog" / "in")}

    # cross-check the engine against the sources it reads, so the truth does not rest on the tool under test alone
    t3 = a["t3_actions_firecrawl"]
    assert rows["firecrawl"]["left"]["value"] == t3["firecrawl_credits_left"], "engine and firecrawl disagree"
    assert utc_date(rows["firecrawl"]["resetsAt"]) in t3["firecrawl_resets"], "engine and firecrawl disagree on the reset"
    assert abs(rows["github-actions"]["left"]["value"] - t3["actions_minutes_left"]) <= 30, "engine and actions-budget disagree"
    assert utc_date(rows["github-actions"]["resetsAt"]) == actions_reset, "engine and actions-budget disagree on the reset"
    assert soon, "no allowance is marked to spend soon today: t1 has no right answer"
    (data / "answers.json").write_text(json.dumps(a, indent=1))
    print(f"answers: t1 accepts {[x['name'] for x in soon]}; t2 {a['t2_mistral']['resets']}")


if __name__ == "__main__":
    main()
