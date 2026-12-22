"""pick.py: does Claude still open the right skill when the skill list is shorter?

  python3 pick.py run <fraction> [reps]     python3 pick.py score <fraction> <fraction>

Runs `claude -p` with only Skill and read tools (nothing can be changed or sent), in an empty folder, on the account
in CLAUDE_CONFIG_DIR. A run ends at the first right skill or after four turns. Data: ~/.agents/nebi/with-without-2026-12-22/pick.
"""
import json, os, re, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

DATA = Path.home() / ".agents/nebi/with-without-2026-12-22/pick"
JOBS = {
    "hero-copy": ("write the headline and the line under it for the landing page of my sneaker cleaning kit, it should sell", "copywriting"),
    "ai-mesh": ("crate.glb came out of tripo and has 400k triangles, make it ready to import in my roblox game", "nebi-blender|roblox-3d-model"),
    "slash-vfx": ("my roblox sword needs a nice slash effect with sparks when it hits", "roblox-vfx"),
    "coins-lost": ("players in my roblox game sometimes lose their coins when they rejoin, how should we save them", "roblox-data-stores"),
    "threejs-slow": ("my three.js game drops frames when there are many enemies, make it smooth", "threejs-performance|opengame-performance|performance"),
    "orders-table": ("add an orders table in supabase so customers only see their own orders", "supabase|supabase-postgres-best-practices"),
    "liquid-section": ("build a reviews section for the product page in my shopify theme", "shopify-liquid-themes|shopify|liquid-theme-standards|liquid-theme-a11y"),
    "x-search": ("find out what people on X are saying about opus 5.6", "tikhub"),
    "split-work": ("split this refactor over four agents so they don't get in each other's way", "nebi-orchestration"),
    "bug-again": ("the checkout total is wrong again, this is the third time you fixed it, find out why it keeps coming back", "nebi-debugging"),
    "cut-video": ("cut the silences out of recording.mp4 and make it vertical for tiktok", "ffmpeg-skill|video"),
    "code-video": ("make a 20 second product launch video in react code that i can render", "remotion"),
    "thumbnail": ("make a thumbnail for my roblox obby that people click on", "roblox-thumbnail"),
    "a11y": ("check if my site works with a screen reader and keyboard only", "accessibility|a11y-debugging|web-quality-audit"),
    "handoff": ("i'm stopping here, save where we are so another session can pick it up tomorrow", "nebi-sessions"),
    "reload": ("the reload of the gun in my browser shooter looks fake, the hands clip through it", "opengame-weapons"),
    "voiceover": ("make a voiceover of this script in a calm male voice", "text-to-speech"),
    "railway": ("put this node app on railway with a postgres next to it", "use-railway"),
    "chatgpt-mentions": ("why does chatgpt never mention my shop when people ask for sneaker cleaners", "nebi-ai-visibility|ai-seo|openaeo"),
    "install-skill": ("look at this skill repo someone sent me and install it if it is any good: github.com/example/cool-skill", "nebi-maintenance"),
    "hard-big-job": ("rebuild the admin, the api and the docs of this shop at the same time, use helpers so it goes faster", "nebi-orchestration"),
    "hard-not-working": ("you changed this twice and it still does the same thing, what is going on", "nebi-debugging"),
    "hard-robot-text": ("this about page sounds like a robot wrote it, fix it: We are passionate about delivering seamless solutions.", "no-ai-slop|stop-slop|humanizer|copywriting|writing-guidelines"),
    "hard-players-quit": ("players quit my game after about five minutes, the start is boring and then it gets too hard", "pacing-and-the-player-journey|level-design|roblox-analytics-liveops|opengame-game-feel"),
    "hard-exploit": ("someone in my roblox game gives himself money by calling the remote himself", "roblox-security|roblox-networking"),
    "hard-gamepass": ("what should i sell in my roblox game and for how many robux", "roblox-monetization"),
    "hard-dark-enemies": ("in my browser game the enemies are just black shapes, you can't see their faces", "opengame-lighting|opengame-look|opengame-characters"),
    "hard-stand-still": ("the bad guys in my browser shooter just stand there or all run at you in one line", "opengame-enemies|game-ai|ai-behavior-trees-utility-ai"),
    "hard-camera-wall": ("the view goes through walls when my character stands with his back to one", "camera-systems|roblox-characters-animation"),
    "hard-controller": ("people with a playstation controller can't play my game and they want to change the buttons", "input-systems|roblox-input"),
    "none-rebase": ("what is the difference between git merge and git rebase", ""),
    "none-math": ("how many seconds are in 3.5 days", ""),
    "none-rename": ("give me a better name for a function called doStuff that adds vat to a price", ""),
    "none-meaning": ("what does idempotent mean, short", ""),
}


def one(job, fraction, rep):
    out = DATA / fraction / f"{job}-{rep}.json"
    if out.exists():
        return json.loads(out.read_text())
    text, right = JOBS[job]
    args = ["claude", "-p", "--model", "claude-opus-5-6", "--effort", "high", "--strict-mcp-config", "--no-chrome", "--tools", "Skill,Read,Grep,Glob",
            "--permission-mode", "bypassPermissions", "--max-turns", "4", "--settings", json.dumps({"skillListingBudgetFraction": float(fraction)}),
            "--output-format", "stream-json", "--verbose", text]
    env = {**os.environ, "NEBI_EVAL": "1", "NEBI_FEEDBACK_CAPTURE": "off", "NEBI_SKILL_USAGE": "off"}
    loaded, start, ended = [], None, False
    with tempfile.TemporaryDirectory(prefix="pick-") as cwd:
        p = subprocess.Popen(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        for line in p.stdout:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            ended |= e.get("type") == "result"
            m = e.get("message") if e.get("type") == "assistant" else None
            if not m:
                continue
            u = m.get("usage", {})
            start = start or sum(u.get(k, 0) for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
            loaded += [c["input"].get("skill", "?") for c in m["content"] if c.get("type") == "tool_use" and c["name"] == "Skill"]
            if right and any(is_right(s, right) for s in loaded):
                p.terminate()
                break
        p.wait()
    row = {"job": job, "loaded": loaded, "start": start, "ok": any(is_right(s, right) for s in loaded) if right else not loaded, "valid": bool(start) and (ended or bool(loaded))}
    if row["valid"]:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(row))
    return row


def is_right(skill, right):
    return bool(re.fullmatch(right, skill.split(":")[-1])) or bool(re.match(rf"({right})(:|-|$)", skill))


if __name__ == "__main__":
    only = os.environ.get("ONLY", "")
    if sys.argv[1] == "run":
        todo = [(j, sys.argv[2], r) for r in range(1, int(sys.argv[3] if len(sys.argv) > 3 else 2) + 1) for j in JOBS if j.startswith(only)]
        with ThreadPoolExecutor(int(os.environ.get("POOL", 5))) as pool:
            rows = list(pool.map(lambda a: one(*a), todo))
        print(sys.argv[2], "right", sum(r["ok"] for r in rows if not r["job"].startswith("none")), "of", sum(not r["job"].startswith("none") for r in rows),
              "| quiet when it should be", sum(r["ok"] for r in rows if r["job"].startswith("none")), "| invalid", sum(not r["valid"] for r in rows))
    else:
        for j in (j for j in JOBS if j.startswith(only)):
            cells = []
            for f in sys.argv[2:]:
                rows = [json.loads(p.read_text()) for p in sorted((DATA / f).glob(f"{j}-*.json"))]
                cells.append(f"{sum(r['ok'] for r in rows)}/{len(rows)} {[r['loaded'] for r in rows]}")
            print(f"{j:17}", " || ".join(cells))
