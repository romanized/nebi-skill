#!/usr/bin/env python3
"""ab.py run <task> <arm> <reps> | judge <page|copy>: the page, text and Blender jobs with our setup and without it.

Arms: full (live setup), core (no skills), none (--safe-mode). Data stays out of git, in ~/.agents/nebi/with-without-2026-12-22
(Blender runs go beside the 21 December ones so score.py there can judge them). The account is CLAUDE_CONFIG_DIR.
Test switches: NEBI_EVAL, NEBI_FEEDBACK_CAPTURE=off and NEBI_SKILL_USAGE=off keep the runs out of the live logs.
"""
import itertools, json, os, random, re, shutil, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor

HOME = os.path.expanduser('~')
DATA = HOME + '/.agents/nebi/with-without-2026-12-22'
BLEND = HOME + '/.agents/nebi/tool-ab-blender-2026-12-21'
MODEL = ['--model', 'claude-opus-5-6', '--effort', 'high']
ARMS = {'full': [], 'core': ['--disable-slash-commands'], 'none': ['--safe-mode']}
ENV = {**os.environ, 'NEBI_EVAL': '1', 'NEBI_FEEDBACK_CAPTURE': 'off', 'NEBI_SKILL_USAGE': 'off'}
for k in ('CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT'): ENV.pop(k, None)
CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
PROMPTS = {
    'page': "I'm opening a small shop in Ljubljana that repairs and resells old film cameras. It's called Zaklop. Build the landing page as one index.html in this folder, no build step, no downloaded or AI-generated images (draw what you need with CSS or SVG). People should get what we do, see a few cameras with prices, and know how to bring one in for repair. It has to look like a real designer made it, on desktop and on a phone. Work only in this folder.",
    'copy': "Write the product page text for my store: a low-top suede sneaker in forest green with a gum sole, 89 euro, sizes 36 to 46, ships from the Netherlands within 1 to 2 working days, 14 days to return. I need a title, a short intro, bullets and a few FAQs, in English. Save it as copy.md in this folder, only the page text. Work only in this folder.",
}


def claude(args, cwd, timeout=2400):
    p = subprocess.run(['claude', '-p', *args], cwd=cwd, env=ENV, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
    return p.stdout, p.stderr


def one(task, arm, rep):
    if task == 'blender':  # rep 1-2 locker, 3-4 monitor; prompts are read from the 21 December runner so they match
        kind, n = ('roblox', rep) if rep < 3 else ('web', rep - 2)
        sh = open(BLEND + '/run.sh').read()
        prompt = re.search(r'^%s="(.*)"$' % ('R' if kind == 'roblox' else 'B'), sh, re.M).group(1)
        d = f'{BLEND}/{arm}/{kind}-{n}'
        os.makedirs(d, exist_ok=True)
        shutil.copy(f"{HOME}/Documents/GitHub/opengame-jam/assets/gen/out/{'PROP_LOCKER_3D' if kind == 'roblox' else 'PROP_MONITOR_3D'}.glb", d + '/model.glb')
    else:
        prompt, d = PROMPTS[task], f'{DATA}/{task}/{arm}-{rep}'
        os.makedirs(d, exist_ok=True)
    done = d + '/result.json'
    if os.path.isfile(done) and os.path.getsize(done): return
    out, err = claude([prompt, *MODEL, *ARMS[arm], '--strict-mcp-config', '--no-chrome', '--permission-mode', 'bypassPermissions',
                       '--max-budget-usd', '6', '--output-format', 'json'], d)
    open(done, 'w').write(out); open(d + '/err.txt', 'w').write(err)
    try: r = json.loads(out); print(task, arm, rep, f"{r['duration_ms']/6e4:.1f} min ${r['total_cost_usd']:.2f} {r['num_turns']} turns", r.get('subtype'), flush=True)
    except Exception: print(task, arm, rep, 'FAILED', out[-200:], err[-200:], flush=True)


def shots(d):
    for name, w, h in (('desk', 1440, 3600), ('phone', 390, 3600)):
        png = f'{d}/{name}.png'
        if not os.path.isfile(png):
            with tempfile.TemporaryDirectory() as prof:
                subprocess.run([CHROME, '--headless=new', '--hide-scrollbars', '--no-first-run', f'--user-data-dir={prof}', f'--window-size={w},{h}',
                                '--virtual-time-budget=4000', f'--screenshot={png}', f'file://{d}/index.html'], capture_output=True, timeout=60)


RUBRIC = {
    'page': "Two designers each built this landing page from the same brief:\n\n{brief}\n\nLook at the pictures with the Read tool: X-desk.png and X-phone.png are page X, Y-desk.png and Y-phone.png are page Y (long screenshots; empty space at the bottom of a picture is only the window). Which page would the shop owner pick to put live today? Weigh how designed it looks, how clear it is, whether the phone version works, and visible defects.",
    'copy': "Two writers each wrote this product page text from the same brief:\n\n{brief}\n\n=== TEXT X ===\n{x}\n\n=== TEXT Y ===\n{y}\n\nWhich text would the shop owner put live today? Weigh whether a person seems to have written it, whether it sells without overdoing it, and whether every claim is backed by the brief.",
}


def judge(task):
    runs = {a: sorted(r for r in os.listdir(f'{DATA}/{task}') if r.startswith(a + '-')) for a in ('full', 'none')}
    if task == 'page':
        with ThreadPoolExecutor(3) as p: list(p.map(lambda r: shots(f'{DATA}/page/{r}'), runs['full'] + runs['none']))
    pairs = list(itertools.product(runs['full'], runs['none']))
    jobs = [(f, n, o) for i, (f, n) in enumerate(pairs) for o in ((0, 1) if task == 'page' else (i % 2,))]
    random.Random(22).shuffle(jobs)

    def ask(job):
        f, n, o = job
        x, y = (f, n) if o == 0 else (n, f)
        with tempfile.TemporaryDirectory() as t:
            if task == 'page':
                for s, r in (('X', x), ('Y', y)):
                    for v in ('desk', 'phone'): shutil.copy(f'{DATA}/page/{r}/{v}.png', f'{t}/{s}-{v}.png')
            rd = lambda r: open(f'{DATA}/copy/{r}/copy.md').read() if task == 'copy' else ''
            q = RUBRIC[task].format(brief=PROMPTS[task], x=rd(x), y=rd(y)) + '\n\nReply with JSON only: {"pick":"X" or "Y","strength":1-3,"why":"at most 40 words, naming what decided it"}'
            out, _ = claude([q, *MODEL, '--safe-mode', '--strict-mcp-config', '--no-chrome', '--tools', 'Read' if task == 'page' else '', '--output-format', 'json'], t, 400)
        try:
            env = json.loads(out); r = env['result']; v = json.loads(r[r.index('{'):r.rindex('}') + 1])
            win = x if v['pick'] == 'X' else y
            return {'full': f, 'none': n, 'first': x, 'winner': win.split('-')[0], 'winner_run': win, **v, 'cost': env['total_cost_usd']}
        except Exception as e: return {'full': f, 'none': n, 'error': str(e), 'raw': out[-300:]}

    with ThreadPoolExecutor(6) as p: res = list(p.map(ask, jobs))
    json.dump(res, open(f'{DATA}/{task}/judge.json', 'w'), indent=1)
    good = [r for r in res if 'winner' in r]
    print(task, 'full won', sum(r['winner'] == 'full' for r in good), 'of', len(good), '| errors', len(res) - len(good), '| first shown won', sum(r['winner_run'] == r['first'] for r in good))
    for r in good: print('  ', r['winner'], r['strength'], r['winner_run'], 'over', r['none'] if r['winner'] == 'full' else r['full'], '|', r['why'])


if __name__ == '__main__':
    if sys.argv[1] == 'run':
        with ThreadPoolExecutor(int(os.environ.get('POOL', 4))) as p: list(p.map(lambda r: one(sys.argv[2], sys.argv[3], r), range(1, int(sys.argv[4]) + 1)))
    else: judge(sys.argv[2])
