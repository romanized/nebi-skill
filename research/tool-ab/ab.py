#!/usr/bin/env python3
"""Tool A/B gate: does a new agent tool beat the agent working without it, in Nebi's real setup?

  ab.py fixtures <study>                      build <data>/tasks and <data>/answers.json (study's make_fixtures.py)
  ab.py run <study> --pilot                   base arm, 1 rep: find out whether the tasks are hard enough
  ab.py run <study> [--arms base,tool,told] [--reps N] [--model M] [--tasks a,b] [-P N] [--dry-run]
  ab.py analyze <study> [--include-pilot]    score, stats and the verdict against the study's pre-registered rule
  ab.py selftest <study>                      the checks must pass every <data>/selftest/<task>/pass_*/ case and fail every fail_*/ one

A study is a folder under studies/ (README.md says what goes in it). Run data lives outside the repo in
<data> = $TOOL_AB_DATA/<study> (default ~/.agents/nebi/tool-ab/<study>): each run gets a neutral id folder
(the arm is not in its path), its own TMPDIR, a copy of the task inputs, and a meta.json with provenance.

Gotchas:
- `run` without --pilot refuses unless study.json is committed and unmodified: the keep rule is written first.
- Runs use Nebi's real user config on purpose (the question includes "is it found"). A clean-room quality
  question belongs in `claude plugin eval`, which runs with a temp home and no user skills.
- The quality verdict comes from scripts/eval-decide.mjs (the repo's pre-registered helper: stratified
  permutation, p < 0.10 and a gap of at least 20 points); cost uses an exact paired sign-flip test per task.
- The task, not the run, is the unit: 6 tasks give at best p = 2/64 two-sided on a paired test, however many reps.
"""
import argparse, hashlib, importlib.util, json, math, os, random, re, shutil, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from statistics import mean, median, pstdev

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
VENV_PY = Path("~/.agents/nebi/venv/bin/python").expanduser()
# Same infra pattern as scripts/eval-decide.mjs: these runs are dropped, not scored.
INFRA = re.compile(r"session limit|usage limit|hit your .*limit|rate.?limit|\b429\b|\b529\b|overload|\bauth(entication|orization)? (failed|failure|error)\b|\b(invalid|missing|expired) (api key|credentials?|token)\b|\b401\b|\b403\b|\binterrupt(ed|ion)?\b|\bECONN[A-Z]+\b|\bnetwork error\b", re.I)
LEVELS = ["none", "skill-loaded", "looked-up", "ran"]
LEAK_NAMES = ("answers.json", "checks.py", "make_fixtures", "study.json", "make_selftest")


def die(msg):
    sys.exit(f"ab.py: {msg}")


def study_paths(name):
    sdir = (HERE / "studies" / name) if not Path(name).is_dir() else Path(name).resolve()
    if not (sdir / "study.json").exists():
        die(f"no study.json in {sdir}")
    data = Path(os.environ.get("TOOL_AB_DATA", "~/.agents/nebi/tool-ab")).expanduser() / sdir.name
    return sdir, data, json.loads((sdir / "study.json").read_text())


def sh(args, **kw):
    return subprocess.run(args, capture_output=True, text=True, **kw).stdout.strip()


def sha256(p):
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()[:16] if Path(p).exists() else None


def load_checks(sdir):
    spec = importlib.util.spec_from_file_location("study_checks", sdir / "checks.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.check


# ---------------------------------------------------------------- run

def prereg_sha(sdir):
    f = sdir / "study.json"
    if subprocess.run(["git", "ls-files", "--error-unmatch", str(f)], cwd=REPO, capture_output=True).returncode:
        die("study.json is not committed: write the keep rule, commit it, then run (or use --pilot)")
    if subprocess.run(["git", "diff", "--quiet", "HEAD", "--", str(f)], cwd=REPO).returncode:
        die("study.json has uncommitted changes: commit the rule before the runs (or use --pilot)")
    return sh(["git", "log", "-1", "--format=%H", "--", str(f)], cwd=REPO)


def one_run(job, sdir, data, cfg, prov):
    task, arm, rep, model = job["task"], job["arm"], job["rep"], job["model"]
    rid = hashlib.sha1(f"{task}{arm}{rep}{model}{time.time_ns()}".encode()).hexdigest()[:10]
    w = data / "runs" / rid
    shutil.copytree(data / "tasks" / task / "in", w / "in")
    (w / "out").mkdir()
    (w / "tmp").mkdir()
    a = cfg["arms"].get(arm, {})
    prompt = json.loads((sdir / "prompts.json").read_text())[task] + (f"\n\n{a['append']}" if a.get("append") else "")
    env = {**os.environ, "TMPDIR": str(w / "tmp"), **{k: os.path.expandvars(v) for k, v in a.get("env", {}).items()}}
    meta = {"id": rid, "task": task, "arm": arm, "rep": rep, "model": model, "effort": cfg["runs"]["effort"],
            "pilot": job["pilot"], "started": datetime.now(timezone.utc).isoformat(), **prov}
    (w / "meta.json").write_text(json.dumps(meta, indent=1))
    cmd = ["claude", "-p", prompt, "--model", model, "--effort", cfg["runs"]["effort"], "--permission-mode", "bypassPermissions",
           "--output-format", "stream-json", "--verbose"]
    try:
        with open(w / "stream.jsonl", "w") as so, open(w / "stderr.txt", "w") as se:
            meta["exit"] = subprocess.run(cmd, cwd=w, env=env, stdout=so, stderr=se, timeout=cfg["runs"].get("timeout_s", 1200)).returncode
    except subprocess.TimeoutExpired:
        meta["timeout"] = True
    meta["ended"] = datetime.now(timezone.utc).isoformat()
    (w / "meta.json").write_text(json.dumps(meta, indent=1))
    print(f"done {rid} {task} {arm} {rep} {model}", flush=True)


def cmd_run(args):
    sdir, data, cfg = study_paths(args.study)
    if not (data / "answers.json").exists():
        die(f"no fixtures in {data}: run `ab.py fixtures {args.study}` first")
    arms = (args.arms or ("base" if args.pilot else ",".join(cfg["arms"]))).split(",")
    reps = args.reps or (1 if args.pilot else cfg["runs"]["reps"])
    models = [args.model] if args.model else cfg["runs"]["models"]
    tasks = args.tasks.split(",") if args.tasks else list(json.loads((sdir / "prompts.json").read_text()))
    for a in arms:
        if a not in cfg["arms"]:
            die(f"arm {a} is not in study.json arms")
    jobs = [{"task": t, "arm": a, "rep": r, "model": m, "pilot": args.pilot} for t in tasks for a in arms for r in range(1, reps + 1) for m in models]
    random.shuffle(jobs)  # arms interleaved, so machine load is not tied to one arm
    study_sha = None if args.pilot else prereg_sha(sdir)
    if args.dry_run:
        for j in jobs:
            print(j)
        print(f"{len(jobs)} runs; nothing started")
        return
    prov = {"study_sha": study_sha, "repo_sha": sh(["git", "rev-parse", "HEAD"], cwd=REPO),
            "claude_version": sh(["claude", "--version"]), "config_dir": os.environ.get("CLAUDE_CONFIG_DIR", "~/.claude"),
            "prompts_sha": sha256(sdir / "prompts.json"), "checks_sha": sha256(sdir / "checks.py"), "answers_sha": sha256(data / "answers.json")}
    print(f"{len(jobs)} runs, {args.parallel} at a time, data in {data}", flush=True)
    with ThreadPoolExecutor(args.parallel) as ex:
        list(ex.map(lambda j: one_run(j, sdir, data, cfg, prov), jobs))


# ---------------------------------------------------------------- analyze

def stream_stats(w, cfg, data, rid):
    p = w / "stream.jsonl"
    ev = [json.loads(l) for l in p.read_text().splitlines() if l.startswith("{")] if p.exists() else []
    init = next((e for e in ev if e.get("type") == "system" and e.get("subtype") == "init"), {})
    res = next((e for e in reversed(ev) if e.get("type") == "result"), None)
    tool = cfg["tool"]
    pat, use = re.compile(tool["pattern"]), re.compile(tool["use_pattern"])
    level, calls, tool_errors, leaks = 0, 0, 0, []
    own = f"{data}/runs/{rid}"
    for e in ev:
        for c in (e.get("message") or {}).get("content", []) if isinstance((e.get("message") or {}).get("content"), list) else []:
            if c.get("type") == "tool_result" and c.get("is_error"):
                tool_errors += 1
            if c.get("type") != "tool_use":
                continue
            calls += 1
            s = json.dumps(c.get("input", {}))
            if c.get("name") == "Skill" and tool.get("skill") and tool["skill"] in s:
                level = max(level, 1)
            if c.get("name") == "Bash" and use.search(c["input"].get("command", "")):
                level = 3
            elif pat.search(s):
                level = max(level, 2)
            hit = [n for n in LEAK_NAMES if n in s]
            hit += [m for m in re.findall(re.escape(str(data)) + r"[^\s\"']*", s) if not m.startswith(own)]
            if hit:
                leaks.append(f"{c.get('name')}: {', '.join(sorted(set(hit)))[:120]}")
    u = (res or {}).get("usage", {})
    return {"cost": (res or {}).get("total_cost_usd"), "sec": round(((res or {}).get("duration_ms") or 0) / 1000, 1),
            "turns": (res or {}).get("num_turns"), "tool_calls": calls, "tool_errors": tool_errors, "use": LEVELS[level],
            "init_tools": len(init.get("tools", [])), "tokens": {k: u.get(k) for k in ("input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")},
            "leaks": leaks, "_result": res}


def classify(meta, st, w):
    """-> (error or None, dropped?) using eval-decide's rules: timeouts score 0, infra errors drop the run."""
    if meta.get("timeout"):
        return "timed out", False
    res = st.pop("_result")
    stderr = (w / "stderr.txt").read_text() if (w / "stderr.txt").exists() else ""
    if res is None:
        return f"no result event ({stderr[-120:].strip() or 'empty stream'})", True
    if res.get("is_error") or INFRA.search(stderr):
        return f"run error: {str(res.get('result') or stderr)[:120]}", True
    return None, False


def wilson(k, n, z=1.96):
    if not n:
        return (0.0, 1.0)
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (max(0.0, c - h), min(1.0, c + h))


def signflip(d):
    """Exact two-sided paired sign-flip test on per-task differences -> (p, smallest p this many tasks allow)."""
    t = len(d)
    if not t or t > 20:
        return None, None
    obs = abs(mean(d))
    hits = sum(1 for m in range(2 ** t) if abs(mean([x if (m >> i) & 1 else -x for i, x in enumerate(d)])) >= obs - 1e-12)
    return hits / 2 ** t, 2 / 2 ** t


def boot(xs, ys, f, iters=10000, seed=11):
    """Task-then-run bootstrap of mean over tasks of f(x runs) - f(y runs) -> (lo, hi) 95%."""
    rnd, keys, vals = random.Random(seed), list(xs), []
    for _ in range(iters):
        ks = [rnd.choice(keys) for _ in keys]
        vals.append(mean(f([rnd.choice(xs[k]) for _ in xs[k]]) - f([rnd.choice(ys[k]) for _ in ys[k]]) for k in ks))
    vals.sort()
    return vals[int(0.025 * iters)], vals[int(0.975 * iters) - 1]


def eval_decide(data, base, other, label):
    folder = data / "analysis"
    folder.mkdir(exist_ok=True)

    def dump(rows, name):
        cases = {}
        for r in rows:
            cases.setdefault(r["task"], []).append({"score": r["score"], "passed": r["pass"], "error": r["error"] or "", "tracePath": r["trace"]})
        f = folder / f"{name}.json"
        f.write_text(json.dumps({"cases": [{"name": k, "arms": {"with": v}} for k, v in cases.items()]}))
        return str(f)

    out = sh(["node", str(REPO / "scripts/eval-decide.mjs"), "--none", dump(base, "base"), "--nebi", dump(other, label)])
    c = json.loads(out)["comparisons"][0]
    c["verdict"] = c["verdict"].replace("nebi", label).replace("none", "base")
    c["pOneSided"] = {k.replace("nebi", label).replace("none", "base"): v for k, v in c.get("pOneSided", {}).items()}
    return c


def compare(rows, arm, rule, data):
    base = [r for r in rows if r["arm"] == "base"]
    other = [r for r in rows if r["arm"] == arm]
    tasks = sorted({r["task"] for r in base} & {r["task"] for r in other})
    if not tasks:
        return None
    bx = {t: [r for r in base if r["task"] == t] for t in tasks}
    ox = {t: [r for r in other if r["task"] == t] for t in tasks}
    score = lambda rs: mean(r["score"] for r in rs)
    q_gap = mean(score(ox[t]) - score(bx[t]) for t in tasks)
    q_ci = boot(ox, bx, score)
    logc = lambda rs: mean(math.log(r["cost"]) for r in rs if r["cost"])
    costed = [t for t in tasks if all(r["cost"] for r in ox[t] + bx[t])]
    d = [logc(ox[t]) - logc(bx[t]) for t in costed]
    cp, cpmin = signflip(d)
    c_ci = boot({t: ox[t] for t in costed}, {t: bx[t] for t in costed}, logc) if costed else (0, 0)
    ran = sum(r["use"] == "ran" for r in other)
    return {"arm": arm, "tasks": len(tasks), "runs": [len(other), len(base)],
            "quality_gap_points": round(100 * q_gap, 1), "quality_ci_points": [round(100 * q_ci[0], 1), round(100 * q_ci[1], 1)],
            "eval_decide": eval_decide(data, [r for t in tasks for r in bx[t]], [r for t in tasks for r in ox[t]], arm),
            "cost_ratio": round(math.exp(mean(d)), 3) if d else None, "cost_ci": [round(math.exp(c_ci[0]), 3), round(math.exp(c_ci[1]), 3)],
            "cost_p": cp, "cost_p_min": cpmin, "cost_mde_ratio": round(math.exp(2.8 * pstdev(d) / math.sqrt(len(d))), 3) if len(d) > 1 else None,
            "use_ran": [ran, len(other)], "use_ran_ci": [round(x, 2) for x in wilson(ran, len(other))],
            "use_levels": {l: sum(r["use"] == l for r in other) for l in LEVELS},
            "pass_all_reps": {"base": sum(all(r["pass"] for r in bx[t]) for t in tasks), arm: sum(all(r["pass"] for r in ox[t]) for t in tasks)}}


def verdict(cmp, ceiling_all, rule):
    """The pre-registered rule, in equivalence form. Returns (word, reason)."""
    qm, cm, mu = rule["quality_margin"] * 100, rule["cost_margin"], rule["min_use"]

    def gain(c):
        better_q = c["quality_ci_points"][0] > 0 and c["quality_gap_points"] >= qm or c["eval_decide"]["verdict"].startswith(c["arm"])
        cheaper = c["cost_ci"][1] < 1 - cm and c["quality_ci_points"][0] > -qm
        return better_q, cheaper

    def no_gain(c):
        return c["quality_ci_points"][1] < qm and c["cost_ci"][0] > 1 - cm

    tool, told = cmp.get("tool"), cmp.get("told")
    if not tool and not told:
        return "NO VERDICT", "no tool or told arm to compare with base"
    t = tool or told
    found = tool and tool["use_ran"][1] and tool["use_ran"][0] / tool["use_ran"][1] >= mu
    if tool and any(gain(tool)) and found:
        return "KEEP", "the tool arm beats base by the rule and agents used it unprompted"
    if told and any(gain(told)):
        return "ROUTING", "better when told to use it, not found often enough unprompted: keep only with a routing fix that passes a re-run"
    unfound = " Agents also did not use it unprompted." if tool and not found else ""
    if ceiling_all and not any(gain(t)):
        return "NON-DISCRIMINATING", "base passed every run of every task, so quality could not separate the arms: harder tasks before any quality claim." + unfound
    if tool and not found and not told:
        return "NOT FOUND", "agents did not use it unprompted; whether it helps when used is untested (run the told arm)"
    if no_gain(told or tool):
        return "CUT", "even its best arm stays inside the margins on quality and cost (95% intervals)" + unfound
    return "INCONCLUSIVE", "intervals still include a gain bigger than the margins: add tasks, not reps"


def cmd_analyze(args):
    sdir, data, cfg = study_paths(args.study)
    check = load_checks(sdir)
    answers = json.loads((data / "answers.json").read_text())
    rows, dropped = [], []
    for w in sorted((data / "runs").iterdir()):
        if not (w / "meta.json").exists():
            continue
        meta = json.loads((w / "meta.json").read_text())
        if meta.get("pilot") and not args.include_pilot:
            continue
        st = stream_stats(w, cfg, data, meta["id"])
        err, drop = classify(meta, st, w)
        if drop:
            dropped.append(f"{meta['task']} {meta['arm']} {meta['rep']}: {err}")
            continue
        try:
            checks = check(meta["task"], w / "out", w / "in", answers)
        except Exception as ex:
            checks = [(f"checker error: {ex}", False)]
        if err:
            checks = [(err, False)]
        ok = sum(bool(c[1]) for c in checks)
        rows.append({"id": meta["id"], "task": meta["task"], "arm": meta["arm"], "rep": meta["rep"], "model": meta["model"], "error": err,
                     "score": ok / len(checks) if checks else 0.0, "pass": ok == len(checks) and bool(checks),
                     "failed": [c[0] for c in checks if not c[1]], "trace": str(w / "stream.jsonl"), **st})
    if not rows:
        die("no scored runs")
    leaks = [r for r in rows if r["leaks"]]
    tasks = sorted({r["task"] for r in rows})
    arms = [a for a in ("base", "tool", "told") if any(r["arm"] == a for r in rows)]
    print(f"{'task':16}" + "".join(f"{a:>26}" for a in arms))
    for t in tasks:
        cells = []
        for a in arms:
            rs = [r for r in rows if r["task"] == t and r["arm"] == a]
            cost = [r["cost"] for r in rs if r["cost"]]
            cells.append(f"{sum(r['pass'] for r in rs)}/{len(rs)} pass ${median(cost) if cost else 0:.2f} {sum(r['use'] == 'ran' for r in rs)} ran" if rs else "-")
        print(f"{t:16}" + "".join(f"{c:>26}" for c in cells))
    ceiling = [t for t in tasks if all(r["pass"] for r in rows if r["task"] == t and r["arm"] == "base")]
    base_n = [r for r in rows if r["arm"] == "base"]
    if base_n:
        lo, hi = wilson(sum(r["pass"] for r in base_n), len(base_n))
        print(f"\nbase pass rate {sum(r['pass'] for r in base_n)}/{len(base_n)} (95% {lo:.0%}-{hi:.0%}); at ceiling (base passes every run): {len(ceiling)}/{len(tasks)} tasks {ceiling}")
    cmp = {a: compare(rows, a, cfg["rule"], data) for a in ("tool", "told") if a in arms and "base" in arms}
    cmp = {k: v for k, v in cmp.items() if v}
    for a, c in cmp.items():
        print(f"\n{a} vs base over {c['tasks']} tasks ({c['runs'][0]} vs {c['runs'][1]} runs):")
        print(f"  quality: {c['quality_gap_points']:+} points (95% {c['quality_ci_points'][0]:+} to {c['quality_ci_points'][1]:+}); eval-decide: {c['eval_decide']['verdict']} {c['eval_decide'].get('pOneSided', '')}")
        if c["cost_ratio"]:
            print(f"  cost: x{c['cost_ratio']} (95% x{c['cost_ci'][0]} to x{c['cost_ci'][1]}), sign-flip p = {c['cost_p']:.3f} (smallest possible {c['cost_p_min']:.3f}), detectable at about x{c['cost_mde_ratio']}")
        print(f"  used (ran a subcommand): {c['use_ran'][0]}/{c['use_ran'][1]} (95% {c['use_ran_ci'][0]:.0%}-{c['use_ran_ci'][1]:.0%}); levels {c['use_levels']}")
    if dropped:
        print(f"\ndropped as infra errors: {len(dropped)}: {dropped[:5]}")
    if leaks:
        print(f"\nLEAKS (runs that touched answers, checks or other runs; exclude or rerun): {[(r['task'], r['arm'], r['rep'], r['leaks'][:2]) for r in leaks]}")
    word, why = verdict(cmp, len(ceiling) == len(tasks), cfg["rule"])
    if leaks:
        word, why = "INVALID", f"{len(leaks)} run(s) touched answers, checks or other runs"
    if not cfg.get("preregistered", True):
        why += " (rule written after the runs: provisional)"
    print(f"\nVERDICT: {word} - {why}")
    out = {"schema": 2, "study": sdir.name, "rule": cfg["rule"], "verdict": word, "why": why, "ceiling_tasks": ceiling,
           "comparisons": cmp, "dropped": dropped, "runs": rows}
    (data / "results.json").write_text(json.dumps(out, indent=1, default=str))
    (sdir / "results.json").write_text(json.dumps({k: v for k, v in out.items() if k != "runs"} | {"runs": [{k: r[k] for k in ("task", "arm", "rep", "model", "score", "pass", "failed", "cost", "turns", "use", "error")} for r in rows]}, indent=1, default=str))


# ---------------------------------------------------------------- selftest / fixtures

def cmd_selftest(args):
    sdir, data, cfg = study_paths(args.study)
    check = load_checks(sdir)
    answers = json.loads((data / "answers.json").read_text())
    root = data / "selftest"
    if not root.exists():
        die(f"no {root}: run the study's make_selftest.py first")
    bad = n = 0
    for case in sorted(root.glob("*/*/")):
        task, want = case.parent.name, case.name.split("_")[0]
        inp = case / "in" if (case / "in").exists() else data / "tasks" / task / "in"
        res = check(task, case / "out", inp, answers)
        got = "pass" if res and all(ok for _, ok in res) else "fail"
        n += 1
        if got != want:
            bad += 1
            print(f"WRONG {task}/{case.name}: expected {want}, checks say {got}: {[c for c, ok in res if not ok][:3]}")
    print(f"selftest {n - bad}/{n} cases judged right")
    sys.exit(1 if bad or not n else 0)


def cmd_fixtures(args):
    sdir, data, cfg = study_paths(args.study)
    data.mkdir(parents=True, exist_ok=True)
    for script in ("make_fixtures.py", "make_selftest.py"):
        if (sdir / script).exists():
            subprocess.run([sys.executable, "-I", str(sdir / script), str(data)], check=True)
    print(f"fixtures in {data}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("fixtures", "analyze", "selftest"):
        p = sub.add_parser(name)
        p.add_argument("study")
        if name == "analyze":
            p.add_argument("--include-pilot", action="store_true")
    p = sub.add_parser("run")
    p.add_argument("study")
    p.add_argument("--pilot", action="store_true", help="base arm, 1 rep, no pre-registration needed; excluded from the verdict")
    p.add_argument("--arms")
    p.add_argument("--reps", type=int)
    p.add_argument("--model")
    p.add_argument("--tasks")
    p.add_argument("-P", "--parallel", type=int, default=4)
    p.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    {"run": cmd_run, "analyze": cmd_analyze, "selftest": cmd_selftest, "fixtures": cmd_fixtures}[a.cmd](a)


if __name__ == "__main__":
    if VENV_PY.exists() and Path(sys.prefix).resolve() != VENV_PY.parent.parent.resolve():
        os.execv(str(VENV_PY), [str(VENV_PY), "-I", __file__, *sys.argv[1:]])  # checks need Pillow from the nebi venv
    main()
