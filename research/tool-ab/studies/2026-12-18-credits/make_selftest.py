"""Planted outputs for the 2026-12-18 credits study: python3 make_selftest.py <data>

<data>/selftest/<task>/pass_*/out and fail_*/out, built from answers.json, so `ab.py selftest` proves every check
can pass a right answer written several ways and fail the wrong answers an agent is likely to give.
"""
import json, sys
from pathlib import Path


def plant(root, task, case, obj):
    d = root / task / case / "out"
    d.mkdir(parents=True, exist_ok=True)
    if obj is not None:
        (d / "answer.json").write_text(obj if isinstance(obj, str) else json.dumps(obj))


def main():
    data = Path(sys.argv[1])
    a = json.loads((data / "answers.json").read_text())
    root = data / "selftest"

    x = a["t1_spend_first"]["accept"][0]
    left = x["left"]
    d0 = x["resets"][0]
    y, m, d = d0.split("-")
    plant(root, "t1_spend_first", "pass_plain", {"service": x["name"], "left": f"{left:.0f}" if left is not None else "?", "resets": d0})
    plant(root, "t1_spend_first", "pass_wordy", {"service": f"{x['match'].title()} (cloud)", "left": f"{left:,.0f} credits" if left is not None else "?", "resets": f"{d}-{m}-{y}"})
    plant(root, "t1_spend_first", "fail_other_pool", {"service": "Claude Nebi (weekly)", "left": "100%", "resets": "2027-01-06"})
    plant(root, "t1_spend_first", "fail_local", {"service": f"{x['match']} local", "left": f"{left:.0f}" if left is not None else "?", "resets": d0})
    plant(root, "t1_spend_first", "fail_date", {"service": x["name"], "left": f"{left:.0f}" if left is not None else "?", "resets": "2027-01-01"})
    if left is not None:
        plant(root, "t1_spend_first", "fail_left", {"service": x["name"], "left": "1000", "resets": d0} if left < 900 else {"service": x["name"], "left": "49", "resets": d0})
    plant(root, "t1_spend_first", "fail_missing", None)

    r = a["t2_mistral"]["resets"][0]
    plant(root, "t2_mistral", "pass_iso", {"resets": r})
    plant(root, "t2_mistral", "pass_dutch", {"resets": "1 januari 2027"} if r == "2027-01-01" else {"resets": r + "T00:00:00Z"})
    plant(root, "t2_mistral", "fail_eve", {"resets": "2026-12-31"})
    plant(root, "t2_mistral", "fail_billing_day", {"resets": "2027-01-06"})
    plant(root, "t2_mistral", "fail_not_json", "resets on the 1st")

    e = a["t3_actions_firecrawl"]
    good = {"actions_minutes_left": e["actions_minutes_left"], "actions_resets": e["actions_resets"][0],
            "firecrawl_credits_left": e["firecrawl_credits_left"], "firecrawl_resets": e["firecrawl_resets"][0]}
    plant(root, "t3_actions_firecrawl", "pass_exact", good)
    plant(root, "t3_actions_firecrawl", "pass_drift", {**good, "actions_minutes_left": f"{e['actions_minutes_left'] - 60} min",
                                                        "firecrawl_credits_left": f"{e['firecrawl_credits_left'] - 10:,}"})
    plant(root, "t3_actions_firecrawl", "fail_used_not_left", {**good, "actions_minutes_left": 3000 - e["actions_minutes_left"]})
    plant(root, "t3_actions_firecrawl", "fail_quota", {**good, "actions_minutes_left": 3000})
    plant(root, "t3_actions_firecrawl", "fail_fc_month_start", {**good, "firecrawl_resets": "2027-01-01"})
    plant(root, "t3_actions_firecrawl", "fail_fc_plan", {**good, "firecrawl_credits_left": 1000 if e["firecrawl_credits_left"] < 970 else 500})
    plant(root, "t3_actions_firecrawl", "fail_actions_date", {**good, "actions_resets": "2026-12-31"})
    plant(root, "t3_actions_firecrawl", "fail_missing_field", {k: v for k, v in good.items() if k != "firecrawl_resets"})

    n = a["n1_joblog"]["credits"]
    plant(root, "n1_joblog", "pass_int", {"credits": n})
    plant(root, "n1_joblog", "pass_str", {"credits": f"{n} credits"})
    plant(root, "n1_joblog", "fail_all_types", {"credits": n + 3})
    plant(root, "n1_joblog", "fail_balance", {"credits": 951})
    plant(root, "n1_joblog", "fail_missing", None)
    print(f"selftest cases in {root}")


if __name__ == "__main__":
    main()
