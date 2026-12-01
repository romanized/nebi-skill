#!/usr/bin/env python3
"""Where did a project's Claude Code sessions spend usage and time?

Reads the transcripts of one repo (the lead's chain plus every sub-agent and workflow agent) and
prints: usage by lead vs sub-agents, tool wait time and calls by category (tests, Studio play,
screenshots and runs, code and doc edits, ...), the costliest sessions, sub-agents that ran past
100 requests, and usage per ISO week next to the code edits made. Built 2026-12-01 to find why
Roblox game sessions burned a whole plan; works for any repo.

Usage units weight tokens by Anthropic's price ratios (input 1, 5-minute cache write 1.25, 1-hour
cache write 2, cache read 0.1, output 5): they compare sessions on plan usage, not dollars.

usage: session_stats.py REPO [--since YYYY-MM-DD] [--json OUT.json] [--dir TRANSCRIPT_DIR ...]
  REPO  folder name under ~/Documents/GitHub (e.g. MeiMei-Roblox); all four Claude accounts
        share ~/.claude/projects, so one folder covers every account.
"""
import json, os, re, sys, glob, collections
from datetime import datetime

GAP_CAP = 300  # seconds; longer silences count as idle, not work

TEST_RE = re.compile(r"\b(lune run|run-tests|testez|jest|node --test|npm (run )?test|selene|stylua|luau-analyze|luau-lsp|rojo build|regress\.sh|vitest|pytest|verify\.(sh|mjs)|ci\.sh)", re.I)
READ_RE = re.compile(r"^\s*(cd [^;&]+(;|&&)\s*)?(cat|sed -n|grep|rg|ls|head|tail|wc|find|tree|jq|awk|diff|stat|du)\b")
STUDIO_CLI_RE = re.compile(r"(run-in-roblox|rbxcloud|luau-execution|RobloxStudio|osascript.*Roblox|open-cloud|opencloud)", re.I)


def ts(s):
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def classify(name, inp):
    n = name or ""
    low = n.lower()
    if "roblox" in low and "studio" in low:
        short = n.split("__")[-1]
        if short in ("start_stop_play", "character_navigation", "user_keyboard_input", "user_mouse_input"):
            return "studio_play"
        if short in ("screen_capture", "video_capture"):
            return "studio_look"
        if short in ("execute_luau", "run_code", "multi_edit", "insert_asset", "save_place") or short.startswith("generate_"):
            return "studio_exec"
        return "studio_read"
    if low.startswith("mcp__blender"):
        return "blender"
    if n == "Bash":
        cmd = (inp or {}).get("command", "")
        if STUDIO_CLI_RE.search(cmd):
            return "studio_cli"
        if TEST_RE.search(cmd):
            return "test"
        if READ_RE.match(cmd):
            return "bash_read"
        if re.match(r"\s*(cd [^;&]+[;&]+\s*)?git\b", cmd):
            return "git"
        return "bash_other"
    if n in ("Edit", "Write", "MultiEdit", "NotebookEdit"):
        p = (inp or {}).get("file_path", "")
        if p.endswith(".md") or "/docs/" in p:
            return "edit_docs"
        return "edit_code"
    if n in ("Read", "Grep", "Glob", "LSP"):
        return "read"
    if n in ("Agent", "Task"):
        return "agent"
    if n == "Workflow":
        return "workflow"
    if n in ("Skill", "ToolSearch"):
        return "meta"
    if n in ("WebSearch", "WebFetch") or "exa" in low or "parallel" in low:
        return "web"
    if "chrome" in low or "computer-use" in low:
        return "browser"
    if n in ("SendMessage", "TaskOutput", "TaskStop", "Monitor", "ScheduleWakeup", "ReadNotifications", "TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "ListAgents", "CronCreate"):
        return "orchestration:" + n
    return "other:" + n


def parse(path):
    usage_by_id = {}
    models = collections.Counter()
    tool_use = {}  # id -> (cat, start)
    cat_calls = collections.Counter()
    cat_wait = collections.Counter()
    cat_err = collections.Counter()
    times = []
    title = None
    first_prompt = None
    human_turns = 0
    agent_models = collections.Counter()
    bash_samples = collections.defaultdict(list)
    with open(path, "rb") as fh:
        for raw in fh:
            if not (b'"type":"assistant"' in raw or b'"type":"user"' in raw or b'"type":"ai-title"' in raw):
                continue
            try:
                o = json.loads(raw)
            except Exception:
                continue
            t = o.get("type")
            if t == "ai-title":
                title = o.get("aiTitle") or o.get("title") or title
                continue
            when = ts(o.get("timestamp", ""))
            if when:
                times.append(when)
            msg = o.get("message") or {}
            content = msg.get("content")
            if t == "assistant":
                mid = msg.get("id") or o.get("requestId")
                if msg.get("usage") and mid:
                    usage_by_id[mid] = (msg.get("model", "?"), msg["usage"])
                for b in content if isinstance(content, list) else []:
                    if b.get("type") == "tool_use":
                        cat = classify(b.get("name"), b.get("input"))
                        cat_calls[cat] += 1
                        tool_use[b.get("id")] = (cat, when)
                        if cat == "agent":
                            agent_models[(b.get("input") or {}).get("model") or "default"] += 1
                        if cat in ("test", "studio_cli", "bash_other") and len(bash_samples[cat]) < 6:
                            bash_samples[cat].append((b.get("input") or {}).get("command", "")[:160])
            elif t == "user":
                if isinstance(content, str):
                    if not o.get("isMeta") and not content.startswith("<"):
                        human_turns += 1
                        first_prompt = first_prompt or content[:400]
                    continue
                for b in content if isinstance(content, list) else []:
                    if b.get("type") == "tool_result":
                        cat, start = tool_use.pop(b.get("tool_use_id"), (None, None))
                        if cat:
                            if start and when and when >= start:
                                cat_wait[cat] += when - start
                            if b.get("is_error"):
                                cat_err[cat] += 1
                    elif b.get("type") == "text" and not o.get("isMeta"):
                        txt = b.get("text", "")
                        if not txt.startswith("<"):
                            human_turns += 1
                            first_prompt = first_prompt or txt[:400]
    tok = collections.Counter()
    units = 0.0
    for model, u in usage_by_id.values():
        models[model] += 1
        cc = u.get("cache_creation") or {}
        c1h = cc.get("ephemeral_1h_input_tokens", 0) or 0
        c5m = cc.get("ephemeral_5m_input_tokens", (u.get("cache_creation_input_tokens", 0) or 0) - c1h) or 0
        tok["input"] += u.get("input_tokens", 0) or 0
        tok["cache_write"] += u.get("cache_creation_input_tokens", 0) or 0
        tok["cache_read"] += u.get("cache_read_input_tokens", 0) or 0
        tok["output"] += u.get("output_tokens", 0) or 0
        units += (u.get("input_tokens", 0) or 0) + 1.25 * c5m + 2 * c1h + 0.1 * (u.get("cache_read_input_tokens", 0) or 0) + 5 * (u.get("output_tokens", 0) or 0)
    times.sort()
    active = sum(min(b - a, GAP_CAP) for a, b in zip(times, times[1:]))
    return {
        "start": datetime.fromtimestamp(times[0]).isoformat(timespec="minutes") if times else None,
        "wall_h": round((times[-1] - times[0]) / 3600, 2) if times else 0,
        "active_h": round(active / 3600, 2),
        "requests": len(usage_by_id),
        "units_M": round(units / 1e6, 2),
        "tokens": dict(tok),
        "models": dict(models),
        "calls": dict(cat_calls),
        "wait_min": {k: round(v / 60, 1) for k, v in cat_wait.items()},
        "errors": dict(cat_err),
        "agent_models": dict(agent_models),
        "human_turns": human_turns,
        "title": title,
        "first_prompt": first_prompt,
        "bash_samples": dict(bash_samples),
    }


def summarize(rows, since=None):
    def add(c, d):
        for k, v in d.items():
            c[k] += v
    if since:
        rows = [r for r in rows if (r["main"]["start"] or "") >= since]
    calls, wait, err = collections.Counter(), collections.Counter(), collections.Counter()
    models = collections.Counter()
    lead_u = sub_u = act = 0.0
    nsub = human = 0
    big = []
    for r in rows:
        m = r["main"]
        lead_u += m["units_M"]; act += m["active_h"]; human += m["human_turns"]
        for part in [m] + r["subagents"]:
            add(calls, part["calls"]); add(wait, part["wait_min"]); add(err, part["errors"]); add(models, part["models"])
        for s in r["subagents"]:
            sub_u += s["units_M"]; nsub += 1
            if s["requests"] > 100:
                big.append(s["units_M"])
    tot = lead_u + sub_u or 1
    print(f"{len(rows)} sessions, {nsub} sub-agent/workflow transcripts, lead active {act:.0f} h, human turns {human}")
    print(f"usage units {tot:.0f}M: lead {lead_u:.0f}M ({100*lead_u/tot:.0f}%), sub-agents {sub_u:.0f}M ({100*sub_u/tot:.0f}%)")
    print(f"sub-agents past 100 requests: {len(big)}, using {sum(big):.0f}M ({100*sum(big)/max(sub_u,1):.0f}% of sub-agent usage)")
    print("requests by model:", dict(models.most_common(5)))
    groups = collections.defaultdict(lambda: [0, 0.0, 0])
    def grp(k):
        if k.startswith("studio"):
            return "studio:" + k.split("_", 1)[1]
        return k.split(":")[0]
    for src, i in ((calls, 0), (wait, 1), (err, 2)):
        for k, v in src.items():
            groups[grp(k)][i] += v
    totw = sum(g[1] for g in groups.values()) or 1
    print(f"\n{'category':16}{'calls':>8}{'wait h':>8}{'% wait':>8}{'errors':>8}")
    for k, (c, w, e) in sorted(groups.items(), key=lambda x: -x[1][1]):
        print(f"{k:16}{c:8}{w/60:8.1f}{100*w/totw:8.0f}{e:8}")
    edits = calls.get("edit_code", 0)
    if edits:
        print(f"\ntest runs per code edit: {calls.get('test', 0)/edits:.1f}   usage per code edit: {tot/edits:.2f}M")
    print("\ncostliest sessions (lead + sub-agents):")
    for r in sorted(rows, key=lambda r: -(r["main"]["units_M"] + sum(s["units_M"] for s in r["subagents"])))[:10]:
        m = r["main"]; u = m["units_M"] + sum(s["units_M"] for s in r["subagents"])
        fp = (m["first_prompt"] or "").replace("\n", " ")[:90]
        print(f"  {m['start']} {u:6.0f}M {m['active_h']:4.1f}h subs={len(r['subagents']):3} tests={m['calls'].get('test',0):3} code={m['calls'].get('edit_code',0):3} | {fp}")
    wk, ed = collections.Counter(), collections.Counter()
    for r in rows:
        if not r["main"]["start"]:
            continue
        y, w, _ = datetime.fromisoformat(r["main"]["start"]).isocalendar()
        key = f"{y}-W{w:02}"
        wk[key] += r["main"]["units_M"] + sum(s["units_M"] for s in r["subagents"])
        ed[key] += sum(p["calls"].get("edit_code", 0) for p in [r["main"]] + r["subagents"])
    print("\nby week:")
    for k in sorted(wk):
        print(f"  {k}: {wk[k]:7.0f}M units, {ed[k]:5} code edits")


def main():
    args = sys.argv[1:]
    if not args or args[0] in ("-h", "--help"):
        print(__doc__); return
    def opt(name):
        if name in args:
            i = args.index(name); v = args[i + 1]; del args[i:i + 2]; return v
    since, out = opt("--since"), opt("--json")
    dirs = []
    while "--dir" in args:
        dirs.append(opt("--dir"))
    for repo in args:
        slug = os.path.join(os.path.expanduser("~/Documents/GitHub"), repo).replace("/", "-").replace(".", "-")
        dirs.append(os.path.expanduser(f"~/.claude/projects/{slug}"))
    rows = []
    for d in dirs:
        if not os.path.isdir(d):
            sys.exit(f"no transcripts at {d}")
        proj = os.path.basename(d.rstrip("/")).split("GitHub-")[-1]
        for f in sorted(glob.glob(os.path.join(d, "*.jsonl"))):
            sid = os.path.basename(f)[:-6]
            row = {"project": proj, "session": sid, "main": parse(f), "subagents": []}
            for sub in ("subagents", "workflows"):
                for sf in sorted(glob.glob(os.path.join(d, sid, sub, "**", "*.jsonl"), recursive=True)):
                    s = parse(sf)
                    s["file"] = os.path.relpath(sf, os.path.join(d, sid))
                    row["subagents"].append(s)
            rows.append(row)
            print(f"\r{proj} {len(rows)} sessions read", end="", file=sys.stderr, flush=True)
    print(file=sys.stderr)
    if out:
        json.dump(rows, open(out, "w"), indent=1)
    summarize(rows, since)


if __name__ == "__main__":
    main()
