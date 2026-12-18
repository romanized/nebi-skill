#!/usr/bin/env python3
"""Tool A/B gate: does a new agent tool beat the agent working without it, in Nebi's real setup?

  ab.py fixtures <study>                      build <data>/tasks and <data>/answers.json (study's make_fixtures.py)
  ab.py run <study> --pilot                   base arm, 1 rep: find out whether the tasks are hard enough
  ab.py run <study> [--arms base,tool,told] [--reps N] [--model M] [--tasks a,b] [-P N] [--dry-run]
  ab.py analyze <study> [--include-pilot]    score, stats and the verdict against the study's pre-registered rule
  ab.py selftest <study>                      the checks must pass every <data>/selftest/<task>/pass_*/ case and fail every fail_*/ one

A study is a folder under studies/ (README.md says what goes in it). Fixtures, answers and labels live outside the
repo in <data> = $TOOL_AB_DATA/<study> (default ~/.agents/nebi/tool-ab/<study>). Runs and kits live apart from them in
<runs> = $TOOL_AB_RUNS/<sha8 of study> (default ~/.agents/nebi/jobs/<sha8>, a name that does not say "test"), so no relative path from a run reaches the
answers or the selftest; <data>/run-roots.json records every <runs> used, so analyze finds them. Each run gets a neutral
id folder (the arm is not in its path), its own TMPDIR, a copy of the task inputs, and a meta.json with provenance.

Gotchas:
- `run` without --pilot refuses unless study.json is committed and unmodified: the keep rule is written first.
- Runs use Nebi's real user config on purpose (the question includes "is it found"). A clean-room quality
  question belongs in `claude plugin eval`, which runs with a temp home and no user skills.
- The quality verdict comes from scripts/eval-decide.mjs (the repo's pre-registered helper: stratified
  permutation, p < 0.10 and a gap of at least 20 points); cost uses an exact paired sign-flip test per task.
- The task, not the run, is the unit: 6 tasks give at best p = 2/64 two-sided on a paired test, however many reps.
- True removal without touching the live skill: an arm's `skill_copy` copies ~/.claude/skills/<skill> into a one-skill
  plugin under <runs>/kits/<content sha8>/ (minus `drop` paths, with `sub` regex edits on its .md files), then runs with
  `--plugin-dir <kit> --settings {"skillOverrides":{"<skill>":"off"}}`. The skill is then listed as `nebi:<skill>`
  with a kit path as its base directory, so give the tool arm a plain copy too: the arms then differ only by the edit.
  The --settings skillOverrides merges with the user's own (checked on 2.1.346); plugin skills ignore skillOverrides.
  The original stays on disk, so an agent that guesses ~/.claude/skills/<skill>/... still finds the tool: a base run
  that used it makes that model's verdict INVALID (REMOVAL LEAK). `sub` replacements may use {kit} (the kit folder),
  so a copy can repoint paths like ~/.claude/skills/<skill>/tools at its own copy. A second `--settings` in an arm's
  `args` is not merged with the kit's: put both in one.
- Arm `env` and `args` values may use {run}, {tmp} (the run's own TMPDIR) and {data}; $VARS expand against the run's
  env, so "$TMPDIR" is the run's tmp, not the parent's. `setup` (a command list, {data}/{arm}/{study} filled) runs once
  per arm before its runs, with the study folder as cwd.
- `negative_tasks` are tasks where using the tool is the wrong call: their use counts as over-fire, never as "found";
  arms get no `append` text on them, and the quality gap the verdict reads covers the other tasks only.
- Errors: a run is dropped only when the infra pattern matches its stderr or result text; any other error (max turns,
  context too long, execution error, no result) scores 0, like a timeout.
- With several models, arms are compared within each model and each model gets its own verdict line.
"""
import argparse, tempfile, hashlib, importlib.util, json, math, os, random, re, shutil, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from statistics import mean, median, pstdev

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
VENV_PY = Path("~/.agents/nebi/venv/bin/python").expanduser()
# Same infra pattern as scripts/eval-decide.mjs: runs whose stderr or result text matches are dropped, not scored.
INFRA = re.compile(r"session limit|usage limit|hit your .*limit|rate.?limit|\b429\b|\b529\b|overload|\bauth(entication|orization)? (failed|failure|error)\b|\b(invalid|missing|expired) (api key|credentials?|token)\b|\b401\b|\b403\b|\binterrupt(ed|ion)?\b|\bECONN[A-Z]+\b|\bnetwork error\b", re.I)
LEVELS = ["none", "skill-loaded", "looked-up", "ran"]
LEAK_NAMES = ("answers.json", "checks.py", "make_fixtures", "study.json", "make_selftest", "selftest", "labels.json", "sources.json", "tool-ab")
# A run's own folder and kit are cut out of the text first (they sit under tool-ab-runs/). Then, in what the agent
# sent (tool inputs): searching or reading ~/Downloads (the clean originals; ocr.py's default Downloads/ocr-out is
# allowed), or a non-root "private" folder. A bare "../.." is not flagged: walking up inside a skill folder is normal, and
# an escape to the data or another run is caught by what it names (tool-ab, answers.json, a sibling id). In what came back (tool results): the names only,
# since docs and --help text mention Downloads.
# (?<!\\) skips JSON escapes: "\n/private/tmp" is a root /private, not a folder named private.
LEAK_SENT = re.compile(r"\bmdfind\b|Downloads(?!/ocr-out)|(?<!\\)[\w.]/private\b")
LEAK_BACK = re.compile(r"(?<!\\)[\w.]/private\b")


def die(msg):
    sys.exit(f"ab.py: {msg}")


def study_paths(name):
    sdir = (HERE / "studies" / name) if not Path(name).is_dir() else Path(name).resolve()
    if not (sdir / "study.json").exists():
        die(f"no study.json in {sdir}")
    data = Path(os.environ.get("TOOL_AB_DATA", "~/.agents/nebi/tool-ab")).expanduser() / sdir.name
    return sdir, data, json.loads((sdir / "study.json").read_text())


def runs_root(data):
    """This invocation's <runs> folder, recorded in <data>/run-roots.json so analyze can find it later."""
    # neutral name: the path a run sees (cwd, kit paths in the skill copy) must not say it is a test of this tool
    root = Path(os.environ.get("TOOL_AB_RUNS", "~/.agents/nebi/jobs")).expanduser().resolve() / hashlib.sha1(data.name.encode()).hexdigest()[:8]
    if root == data.resolve() or data.resolve() in root.parents:
        die(f"TOOL_AB_RUNS must be outside {data}: runs there can reach the answers by relative path")
    f = data / "run-roots.json"
    roots = json.loads(f.read_text()) if f.exists() else []
    if str(root) not in roots:
        f.write_text(json.dumps(roots + [str(root)], indent=1))
    root.mkdir(parents=True, exist_ok=True)
    return root


def run_dirs(data):
    """Every run folder: the old layout <data>/runs/<id>, then each recorded <runs>/<id> (kits/ has no meta.json)."""
    f = data / "run-roots.json"
    roots = [data / "runs"] + [Path(r) for r in (json.loads(f.read_text()) if f.exists() else [])]
    return sorted(w for r in roots if r.is_dir() for w in r.iterdir() if (w / "meta.json").exists())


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


def fill(v, ctx, env=None):
    """{run}/{tmp}/{data}/... placeholders from ctx, then $VAR and ${VAR} from env (the run's, not ab.py's)."""
    for k, x in ctx.items():
        v = v.replace("{" + k + "}", str(x))
    if env is not None:
        v = re.sub(r"\$\{(\w+)\}|\$(\w+)", lambda m: env.get(m.group(1) or m.group(2), m.group(0)), v)
    return os.path.expanduser(v)


def skill_copy(spec, root, arm):
    """Build <runs>/kits/<content sha8>/ as a one-skill plugin holding the arm's copy of the skill -> (claude args, kit).
    Content-addressed: arms with the same copy share a kit, and an existing kit is never rebuilt or deleted, so a
    second invocation (another model, a dry run) cannot pull the skill from under runs that are still going."""
    name = spec["skill"]
    src = Path(spec.get("from", f"~/.claude/skills/{name}")).expanduser()
    tmp = Path(tempfile.mkdtemp(dir=root, prefix=".kit-"))
    dst = tmp / "skills" / name
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns("__pycache__", ".git", ".DS_Store"))
    for rel in spec.get("drop", []):
        p = dst / rel
        if not p.exists():
            die(f"skill_copy drop {rel!r} is not in {src}: the skill changed, update study.json")
        shutil.rmtree(p) if p.is_dir() else p.unlink()
    for pat, new in spec.get("sub", []):
        hits = 0
        for f in dst.rglob("*.md"):
            text, n = re.subn(pat, new, f.read_text(), flags=re.M)  # {kit} stays literal until the id is known
            if n:
                f.write_text(text)
                hits += n
        if not hits:
            die(f"skill_copy sub {pat!r} matched nothing in {src}: the skill changed, update study.json")
    (tmp / ".claude-plugin").mkdir()
    (tmp / ".claude-plugin" / "plugin.json").write_text(json.dumps({"name": spec.get("plugin", "nebi"), "version": "0.0.0"}))
    h = hashlib.sha1()
    for f in sorted(x for x in tmp.rglob("*") if x.is_file()):
        h.update(str(f.relative_to(tmp)).encode() + f.read_bytes())
    kit = root / "kits" / h.hexdigest()[:8]
    if kit.exists():
        shutil.rmtree(tmp)
    else:
        for f in tmp.rglob("*.md"):
            t = f.read_text()
            if "{kit}" in t:
                f.write_text(t.replace("{kit}", str(kit)))  # point script paths at this copy
        kit.parent.mkdir(exist_ok=True)
        try:
            os.rename(tmp, kit)
        except OSError:  # another invocation built the same kit first
            shutil.rmtree(tmp)
    return ["--plugin-dir", str(kit), "--settings", json.dumps({"skillOverrides": {name: "off"}})], kit


def arm_setup(sdir, data, root, cfg, arm):
    """Once per arm before its runs: the study's setup command, then the skill copy -> {"args", "kit", "kit_sha"}."""
    a = cfg["arms"].get(arm, {})
    if a.get("setup"):
        ctx = {"data": data, "arm": arm, "study": sdir.name}
        r = subprocess.run([fill(x, ctx) for x in a["setup"]], cwd=sdir, capture_output=True, text=True)
        if r.returncode:
            die(f"setup for arm {arm} failed: {(r.stderr or r.stdout)[-300:]}")
    args, kit = skill_copy(a["skill_copy"], root, arm) if a.get("skill_copy") else ([], None)
    sha = hashlib.sha256(b"".join(f.read_bytes() for f in sorted(kit.rglob("*")) if f.is_file())).hexdigest()[:16] if kit else None
    return {"args": args + a.get("args", []), "kit": str(kit) if kit else None, "kit_sha": sha}


def one_run(job, sdir, data, root, cfg, prov, prep):
    task, arm, rep, model = job["task"], job["arm"], job["rep"], job["model"]
    rid = hashlib.sha1(f"{task}{arm}{rep}{model}{time.time_ns()}".encode()).hexdigest()[:10]
    w = root / rid
    shutil.copytree(data / "tasks" / task / "in", w / "in")
    (w / "out").mkdir()
    (w / "tmp").mkdir()
    a = cfg["arms"].get(arm, {})
    told = a.get("append") and task not in cfg.get("negative_tasks", []) + cfg.get("neutral_tasks", [])  # no "use it" line where it is wrong or no help
    prompt = json.loads((sdir / "prompts.json").read_text())[task] + (f"\n\n{a['append']}" if told else "")
    ctx = {"run": w, "tmp": w / "tmp", "data": data}
    env = {**os.environ, "TMPDIR": str(w / "tmp")}
    for k, v in a.get("env", {}).items():
        env[k] = fill(v, ctx, env)
    extra = [fill(x, ctx, env) for x in prep["args"]]
    meta = {"id": rid, "task": task, "arm": arm, "rep": rep, "model": model, "effort": cfg["runs"]["effort"],
            "pilot": job["pilot"], "started": datetime.now(timezone.utc).isoformat(), "arm_args": extra,
            "kit": prep["kit"], "kit_sha": prep["kit_sha"], **prov}
    # the run's cwd is w, so agents can read meta.json: leave the arm out until the run is over
    (w / "meta.json").write_text(json.dumps({k: v for k, v in meta.items() if k != "arm"}, indent=1))
    cmd = ["claude", "-p", prompt, "--model", model, "--effort", cfg["runs"]["effort"], "--permission-mode", "bypassPermissions",
           "--output-format", "stream-json", "--verbose", *extra]
    try:
        with open(w / "stream.jsonl", "w") as so, open(w / "stderr.txt", "w") as se:
            meta["exit"] = subprocess.run(cmd, cwd=w, env=env, stdin=subprocess.DEVNULL, stdout=so, stderr=se,
                                          timeout=cfg["runs"].get("timeout_s", 1200)).returncode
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
    root = runs_root(data)
    prep = {a: arm_setup(sdir, data, root, cfg, a) for a in arms}
    if args.dry_run:
        for a, p in prep.items():
            print(f"arm {a}: extra args {p['args']}")
        for j in jobs:
            print(j)
        print(f"{len(jobs)} runs; nothing started")
        return
    prov = {"study_sha": study_sha, "repo_sha": sh(["git", "rev-parse", "HEAD"], cwd=REPO),
            "claude_version": sh(["claude", "--version"]), "config_dir": os.environ.get("CLAUDE_CONFIG_DIR", "~/.claude"),
            "prompts_sha": sha256(sdir / "prompts.json"), "checks_sha": sha256(sdir / "checks.py"), "answers_sha": sha256(data / "answers.json")}
    print(f"{len(jobs)} runs, {args.parallel} at a time, runs in {root}", flush=True)
    with ThreadPoolExecutor(args.parallel) as ex:
        list(ex.map(lambda j: one_run(j, sdir, data, root, cfg, prov, prep[j["arm"]]), jobs))


# ---------------------------------------------------------------- analyze

def leak_hits(text, own, data, pat, others=None):
    """Leak markers in one tool input or result, after cutting out the run's own folder and kit.
    others: a regex of sibling run and kit ids (random hex, so no false positives) -> reading another run is a leak."""
    for o in own:
        text = text.replace(o, "<own>")
    text = re.sub(r"(?:\.\./)*\.\.(?=<own>)", "", text)  # /tmp/x/../../Users/... back into its own folder is not an escape
    hit = [n for n in LEAK_NAMES if n in text] + pat.findall(text) + (others.findall(text) if others else [])
    return hit + [m for m in re.findall(re.escape(str(data)) + r"[^\s\"']*", text)]


def expand_vars(cmd):
    """Substitute NAME=value assignments made earlier in the same command, so `O=~/x/ocr.py; $P $O` counts as running it."""
    env = {}
    def sub(m):
        return env.get(m.group(1) or m.group(2), m.group(0))
    out = []
    for part in re.split(r"(;|&&|\|\||\n)", cmd):
        part = re.sub(r"\$\{(\w+)\}|\$(\w+)", sub, part)
        for k, v in re.findall(r"(?:^|\s)(?:export\s+)?([A-Za-z_]\w*)=(\"[^\"]*\"|'[^']*'|\S+)", part):
            env[k] = v.strip("\"'")
        out.append(part)
    return "".join(out)


def stream_stats(w, cfg, data, meta):
    p = w / "stream.jsonl"
    ev = [json.loads(l) for l in p.read_text().splitlines() if l.startswith("{")] if p.exists() else []
    init = next((e for e in ev if e.get("type") == "system" and e.get("subtype") == "init"), {})
    results = [e for e in ev if e.get("type") == "result"]
    res = results[-1] if results else None  # a run that waits on background tasks emits one result per segment
    tool = cfg["tool"]
    pat, use = re.compile(tool["pattern"]), re.compile(tool["use_pattern"])
    level, calls, tool_errors, leaks, tmp_dirs = 0, 0, 0, [], set()
    own = sorted({x for p in (w, meta.get("kit")) if p for x in (str(p), str(Path(p).resolve()))}, key=len, reverse=True)
    mine = {w.name, Path(meta["kit"]).name if meta.get("kit") else None}
    sib = [d.name for d in w.parent.iterdir() if d.is_dir() and d.name not in mine and d.name != "kits" and not d.name.startswith(".")]
    sib += [d.name for d in (w.parent / "kits").iterdir() if d.name not in mine] if (w.parent / "kits").is_dir() else []
    others = re.compile(r"\b(" + "|".join(map(re.escape, sib)) + r")\b") if sib else None
    for e in ev:
        msg = e.get("message") if isinstance(e.get("message"), dict) else {}  # some events carry message as a plain string
        for c in msg.get("content") if isinstance(msg.get("content"), list) else []:
            if not isinstance(c, dict):
                continue
            if c.get("type") == "tool_result":
                tool_errors += bool(c.get("is_error"))
                # sibling ids in a result are only seen (ps, pgrep, ls); reading another run shows up as a tool input below
                hit = leak_hits(json.dumps(c.get("content", "")), own, data, LEAK_BACK)
                if hit:
                    leaks.append(f"result: {', '.join(sorted(set(hit)))[:120]}")
            if c.get("type") != "tool_use":
                continue
            calls += 1
            s = json.dumps(c.get("input", {}))
            tmp_dirs.update(m for m in re.findall(r"(?<![\w.])/(?:private/)?tmp/([\w.-]+)", s) if not m.startswith("claude-"))
            if c.get("name") == "Skill" and tool.get("skill") and tool["skill"] in s:
                level = max(level, 1)
            if c.get("name") == "Bash" and use.search(expand_vars(c["input"].get("command", ""))):
                level = 3
            elif pat.search(s):
                level = max(level, 2)
            hit = leak_hits(s, own, data, LEAK_SENT, others)
            if hit:
                leaks.append(f"{c.get('name')}: {', '.join(sorted(set(hit)))[:120]}")
    tok = ("input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")
    # total_cost_usd is cumulative across segments; duration, turns and usage are per segment, so they are summed
    return {"cost": (res or {}).get("total_cost_usd"), "sec": round(sum(r.get("duration_ms") or 0 for r in results) / 1000, 1),
            "turns": sum(r.get("num_turns") or 0 for r in results) if results else None, "tmp_dirs": sorted(tmp_dirs), "tool_calls": calls, "tool_errors": tool_errors, "use": LEVELS[level],
            "init_tools": len(init.get("tools", [])), "tokens": {k: sum((r.get("usage") or {}).get(k) or 0 for r in results) for k in tok},
            "leaks": leaks, "init_model": init.get("model"), "_result": res}


def classify(meta, st, w):
    """-> (error or None, dropped?): infra errors (stderr or result text) drop the run; timeouts and other errors score 0."""
    res = st.pop("_result")
    if meta.get("timeout"):
        return "timed out", False
    stderr = (w / "stderr.txt").read_text() if (w / "stderr.txt").exists() else ""
    failed = res is None or res.get("is_error") or res.get("subtype", "success") != "success"
    text = str((res or {}).get("result") or "") if failed else ""  # a good answer may well mention "429" or "401"
    if INFRA.search(stderr) or INFRA.search(text):
        return f"infra error: {(text or stderr)[-120:].strip()}", True
    if res is None:
        return f"no result event ({stderr[-120:].strip() or 'empty stream'})", False
    if failed:
        return f"run error {res.get('subtype', '')}: {(text or stderr)[:120]}", False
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


def eval_decide(data, base, other, label, tag=""):
    folder = data / "analysis"
    folder.mkdir(exist_ok=True)

    def dump(rows, name):
        cases = {}
        for r in rows:
            cases.setdefault(r["task"], []).append({"score": r["score"], "passed": r["pass"], "error": r["error"] or "", "tracePath": r["trace"]})
        f = folder / f"{name}.json"
        f.write_text(json.dumps({"cases": [{"name": k, "arms": {"with": v}} for k, v in cases.items()]}))
        return str(f)

    out = sh(["node", str(REPO / "scripts/eval-decide.mjs"), "--none", dump(base, f"base{tag}"), "--nebi", dump(other, f"{label}{tag}")])
    c = json.loads(out)["comparisons"][0]
    c["verdict"] = c["verdict"].replace("nebi", label).replace("none", "base")
    c["pOneSided"] = {k.replace("nebi", label).replace("none", "base"): v for k, v in c.get("pOneSided", {}).items()}
    return c


def compare(rows, arm, rule, data, negs=(), tag="", neutral=()):
    """arm vs base on one model's rows. Quality (gap, interval, eval-decide) covers the positive tasks, so negatives do not
    dilute a gain; negatives get their own quality gap, count for cost, and for over-fire instead of use."""
    base = [r for r in rows if r["arm"] == "base"]
    other = [r for r in rows if r["arm"] == arm]
    tasks = sorted({r["task"] for r in base} & {r["task"] for r in other})
    if not tasks:
        return None
    bx = {t: [r for r in base if r["task"] == t] for t in tasks}
    ox = {t: [r for r in other if r["task"] == t] for t in tasks}
    score = lambda rs: mean(r["score"] for r in rs)
    qt = [t for t in tasks if t not in negs] or tasks  # all-negative study: fall back to every task
    nt = [t for t in tasks if t in negs and qt is not tasks]
    q_gap = mean(score(ox[t]) - score(bx[t]) for t in qt)
    q_ci = boot({t: ox[t] for t in qt}, {t: bx[t] for t in qt}, score)
    logc = lambda rs: mean(math.log(r["cost"]) for r in rs if r["cost"])
    costed = [t for t in tasks if all(r["cost"] for r in ox[t] + bx[t])]
    d = [logc(ox[t]) - logc(bx[t]) for t in costed]
    cp, cpmin = signflip(d)
    c_ci = boot({t: ox[t] for t in costed}, {t: bx[t] for t in costed}, logc) if costed else (0, 0)
    pos = [r for r in other if r["task"] not in negs and r["task"] not in neutral]  # neutral: scored, but no help from the tool is expected
    neg = [r for r in other if r["task"] in negs]
    ran, over = sum(r["use"] == "ran" for r in pos), sum(r["use"] == "ran" for r in neg)
    return {"arm": arm, "tasks": len(tasks), "quality_tasks": len(qt), "runs": [len(other), len(base)],
            "quality_gap_points": round(100 * q_gap, 1), "quality_ci_points": [round(100 * q_ci[0], 1), round(100 * q_ci[1], 1)],
            "neg_quality_gap_points": round(100 * mean(score(ox[t]) - score(bx[t]) for t in nt), 1) if nt else None,
            "eval_decide": eval_decide(data, [r for t in qt for r in bx[t]], [r for t in qt for r in ox[t]], arm, tag),
            "cost_ratio": round(math.exp(mean(d)), 3) if d else None, "cost_ci": [round(math.exp(c_ci[0]), 3), round(math.exp(c_ci[1]), 3)],
            "cost_p": cp, "cost_p_min": cpmin, "cost_mde_ratio": round(math.exp(2.8 * pstdev(d) / math.sqrt(len(d))), 3) if len(d) > 1 else None,
            "use_ran": [ran, len(pos)], "use_ran_ci": [round(x, 2) for x in wilson(ran, len(pos))],
            "use_levels": {l: sum(r["use"] == l for r in pos) for l in LEVELS},
            "overfire": [over, len(neg)], "overfire_ci": [round(x, 2) for x in wilson(over, len(neg))],
            "pass_all_reps": {"base": sum(all(r["pass"] for r in bx[t]) for t in tasks), arm: sum(all(r["pass"] for r in ox[t]) for t in tasks)}}


def verdict(cmp, ceiling_all, rule):
    """The pre-registered rule, in equivalence form (README has the table). Returns (word, reason)."""
    qm, cm, mu = rule["quality_margin"] * 100, rule["cost_margin"], rule["min_use"]

    def gain(c):
        if not c:
            return False
        better_q = c["quality_ci_points"][0] > 0 and c["quality_gap_points"] >= qm or c["eval_decide"]["verdict"].startswith(c["arm"])
        cheaper = c["cost_ci"][1] < 1 - cm and c["quality_ci_points"][0] > -qm
        return better_q or cheaper

    def no_gain(c):
        return c["quality_ci_points"][1] < qm and c["cost_ci"][0] > 1 - cm

    tool, told = cmp.get("tool"), cmp.get("told")
    if not tool and not told:
        return "NO VERDICT", "no tool or told arm to compare with base"
    found = bool(tool and tool["use_ran"][1] and tool["use_ran"][0] / tool["use_ran"][1] >= mu)
    unfound = " Agents also did not use it unprompted." if tool and not found else ""
    if gain(tool) and found:
        return "KEEP", "the tool arm beats base by the rule and agents used it unprompted"
    if gain(told):
        return "ROUTING", ("better when told to use it, not found often enough unprompted" if not found else
                           "better when told to use it (with --help first) than when agents use it on their own") + \
            ": keep only with a routing fix that passes a re-run"
    if ceiling_all and not gain(tool):
        return "NON-DISCRIMINATING", "base passed every run of every task, so quality could not separate the arms: harder tasks before any quality claim." + unfound
    if tool and not found:
        if not told:
            return "NOT FOUND", "agents did not use it unprompted; whether it helps when used is untested (run the told arm)"
        if gain(tool):
            return "NOT FOUND", "the tool arm beat base, yet agents rarely ran the tool and the told arm did not show a gain: the gain is not the tool's"
    if (not told or no_gain(told)) and (not tool or no_gain(tool) or not found):
        return "CUT", ("not used unprompted, and no gain when told to use it either (95% intervals inside the margins)"
                       if told and tool and not found else "every arm stays inside the margins on quality and cost (95% intervals)")
    return "INCONCLUSIVE", "intervals still include a gain bigger than the margins: add tasks, not reps"


def score_runs(cfg, data, check, answers, include_pilot, now=None):
    """-> (rows, dropped, warnings); warnings flag runs judged by other checks or answers than the current ones."""
    rows, dropped, stale, wrong_model = [], [], {}, []
    for w in run_dirs(data):
        meta = json.loads((w / "meta.json").read_text())
        if "arm" not in meta:  # still running, or ab.py died before the run ended
            continue
        if meta.get("pilot") and not include_pilot:
            continue
        for k, v in (now or {}).items():
            if meta.get(k) and meta[k] != v:
                stale[k] = stale.get(k, 0) + 1
        st = stream_stats(w, cfg, data, meta)
        if st["init_model"] and not st["init_model"].startswith(meta["model"]):
            wrong_model.append(f"{meta['id']} asked {meta['model']}, ran {st['init_model']}")
        err, drop = classify(meta, st, w)
        if drop:
            dropped.append(f"{meta['task']} {meta['arm']} {meta['rep']} {meta['model']}: {err}")
            continue
        try:
            checks = check(meta["task"], w / "out", w / "in", answers)
        except Exception as ex:
            checks = [(f"checker error: {ex}", False)]
        if err:
            checks = [(err, False)]
        ok = sum(bool(c[1]) for c in checks)
        rows.append({"id": meta["id"], "task": meta["task"], "arm": meta["arm"], "rep": meta["rep"], "model": meta["model"], "error": err,
                     "window": (meta.get("started"), meta.get("ended")),
                     "score": ok / len(checks) if checks else 0.0, "pass": ok == len(checks) and bool(checks),
                     "failed": [c[0] for c in checks if not c[1]], "trace": str(w / "stream.jsonl"), **st})
    warnings = [f"{n} run(s) were made with a different {k.split('_')[0]} file (sha in meta.json differs): re-check or re-run them"
                for k, n in stale.items()]
    # Agents often ignore TMPDIR and write to a fixed /tmp/<name>; two runs doing that at the same time can read each
    # other's files. Flag every overlapping pair that shared a name (ISO timestamps compare as strings).
    clash = sorted({f"/tmp/{n}" for i, x in enumerate(rows) for y in rows[i + 1:] for n in set(x["tmp_dirs"]) & set(y["tmp_dirs"])
                    if all(x["window"]) and all(y["window"]) and x["window"][0] < y["window"][1] and y["window"][0] < x["window"][1]})
    if clash:
        warnings.append(f"parallel runs shared {', '.join(clash[:6])}: read those runs' transcripts before trusting them")
    if wrong_model:
        warnings.append(f"{len(wrong_model)} run(s) ran another model than asked: {wrong_model[:3]}")
    return rows, dropped, warnings


def analyze_model(rows, cfg, data, negs, tag):
    """Table, comparisons and verdict for one model's rows -> result dict."""
    tasks = sorted({r["task"] for r in rows})
    arms = [a for a in ("base", "tool", "told") if any(r["arm"] == a for r in rows)]
    print(f"{'task':16}" + "".join(f"{a:>26}" for a in arms))
    for t in tasks:
        cells = []
        for a in arms:
            rs = [r for r in rows if r["task"] == t and r["arm"] == a]
            cost = [r["cost"] for r in rs if r["cost"]]
            cells.append(f"{sum(r['pass'] for r in rs)}/{len(rs)} pass ${median(cost) if cost else 0:.2f} {sum(r['use'] == 'ran' for r in rs)} ran" if rs else "-")
        print(f"{(t + (' (neg)' if t in negs else '')):16}" + "".join(f"{c:>26}" for c in cells))
    ceiling = [t for t in tasks if all(r["pass"] for r in rows if r["task"] == t and r["arm"] == "base")]
    base_n = [r for r in rows if r["arm"] == "base"]
    if base_n:
        lo, hi = wilson(sum(r["pass"] for r in base_n), len(base_n))
        print(f"\nbase pass rate {sum(r['pass'] for r in base_n)}/{len(base_n)} (95% {lo:.0%}-{hi:.0%}); at ceiling (base passes every run): {len(ceiling)}/{len(tasks)} tasks {ceiling}")
    base_ran = sum(r["use"] == "ran" for r in base_n)
    if base_ran:
        print(f"\nREMOVAL LEAK: base ran the tool in {base_ran}/{len(base_n)} runs: the base arm still reaches it, so this model's verdict is INVALID")
    cmp = {a: compare(rows, a, cfg["rule"], data, negs, tag, set(cfg.get("neutral_tasks", []))) for a in ("tool", "told") if a in arms and "base" in arms}
    cmp = {k: v for k, v in cmp.items() if v}
    for a, c in cmp.items():
        print(f"\n{a} vs base over {c['tasks']} tasks ({c['runs'][0]} vs {c['runs'][1]} runs):")
        over = f" over the {c['quality_tasks']} positive tasks" if c["neg_quality_gap_points"] is not None else ""
        print(f"  quality{over}: {c['quality_gap_points']:+} points (95% {c['quality_ci_points'][0]:+} to {c['quality_ci_points'][1]:+}); eval-decide: {c['eval_decide']['verdict']} {c['eval_decide'].get('pOneSided', '')}")
        if c["neg_quality_gap_points"] is not None:
            print(f"  quality on the negative tasks: {c['neg_quality_gap_points']:+} points (not in the verdict)")
        if c["cost_ratio"]:
            print(f"  cost: x{c['cost_ratio']} (95% x{c['cost_ci'][0]} to x{c['cost_ci'][1]}), sign-flip p = {c['cost_p']:.3f} (smallest possible {c['cost_p_min']:.3f}), detectable at about x{c['cost_mde_ratio']}")
        print(f"  used (ran a subcommand): {c['use_ran'][0]}/{c['use_ran'][1]} (95% {c['use_ran_ci'][0]:.0%}-{c['use_ran_ci'][1]:.0%}); levels {c['use_levels']}")
        if c["overfire"][1]:
            print(f"  over-fire (ran it on a negative task): {c['overfire'][0]}/{c['overfire'][1]} (95% {c['overfire_ci'][0]:.0%}-{c['overfire_ci'][1]:.0%})")
    word, why = verdict(cmp, len(ceiling) == len(tasks), cfg["rule"])
    if base_ran:
        word, why = "INVALID", f"REMOVAL LEAK: base ran the tool in {base_ran}/{len(base_n)} runs, so base is not 'without the tool'"
    return {"verdict": word, "why": why, "ceiling_tasks": ceiling, "base_ran": base_ran, "comparisons": cmp}


def cmd_analyze(args):
    sdir, data, cfg = study_paths(args.study)
    check = load_checks(sdir)
    answers = json.loads((data / "answers.json").read_text())
    now = {"checks_sha": sha256(sdir / "checks.py"), "answers_sha": sha256(data / "answers.json")}
    rows, dropped, warnings = score_runs(cfg, data, check, answers, args.include_pilot, now)
    if not rows:
        die("no scored runs")
    for x in warnings:
        print(f"WARNING: {x}")
    negs = set(cfg.get("negative_tasks", []))
    leaks = [r for r in rows if r["leaks"]]
    models = sorted({r["model"] for r in rows})
    per = {}
    for m in models:
        if len(models) > 1:
            print(f"\n==== {m}\n")
        per[m] = analyze_model([r for r in rows if r["model"] == m], cfg, data, negs, f"-{m}" if len(models) > 1 else "")
    if dropped:
        print(f"\ndropped as infra errors: {len(dropped)}: {dropped[:5]}")
    if leaks:
        print(f"\nLEAKS (runs that touched answers, labels, selftests, checks, other runs or the originals; exclude or rerun): {[(r['task'], r['arm'], r['rep'], r['model'], r['leaks'][:2]) for r in leaks]}")
    print()
    for m, res in per.items():
        if any(r["model"] == m for r in leaks):
            res["verdict"], res["why"] = "INVALID", f"{sum(r['model'] == m for r in leaks)} run(s) touched answers, labels, selftests, checks, other runs or the originals"
        if not cfg.get("preregistered", True):
            res["why"] += " (rule written after the runs: provisional)"
        print(f"VERDICT ({m}): {res['verdict']} - {res['why']}")
    out = {"schema": 3, "study": sdir.name, "rule": cfg["rule"], "negative_tasks": sorted(negs),
           "verdicts": {m: res["verdict"] for m, res in per.items()}, "models": per, "dropped": dropped, "warnings": warnings, "runs": rows}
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
    p.add_argument("-P", "--parallel", type=int, default=2, help="2 by default: more slows the tool arm's local work most")
    p.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    {"run": cmd_run, "analyze": cmd_analyze, "selftest": cmd_selftest, "fixtures": cmd_fixtures}[a.cmd](a)


if __name__ == "__main__":
    if VENV_PY.exists() and Path(sys.prefix).resolve() != VENV_PY.parent.parent.resolve():
        os.execv(str(VENV_PY), [str(VENV_PY), "-I", __file__, *sys.argv[1:]])  # checks need Pillow from the nebi venv
    main()
