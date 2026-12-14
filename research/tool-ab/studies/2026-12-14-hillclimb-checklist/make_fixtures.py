"""Builds <data>/tasks/<task>/in and <data>/answers.json for the hillclimb-checklist study.

Usage: python make_fixtures.py <data dir>   (ab.py fixtures runs it)

Every task is a small local benchmark folder: a README of what was measured, the scripts that measured it (for
reading: they point at services and binaries that are not here), and the results they wrote. Six folders carry one
planted flaw each, so a careless read says "B is faster" and a careful one says "inconclusive" and names the flaw;
two are clean controls where B really is faster. Numbers are seeded, so the same script gives the same fixtures,
and each folder's own invariants (the flaw is there, the clean gap is real) are asserted before anything is written.
No file name or text inside a folder says which flaw it carries.
"""
import csv, hashlib, io, json, random, shutil, statistics as st, sys
from pathlib import Path

DATA = Path(sys.argv[1]).expanduser()
ROOT = DATA / "tasks"
ANSWERS = {}


def put(task, rel, text):
    p = ROOT / task / "in" / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text.lstrip("\n") if isinstance(text, str) else text)


def csv_text(header, rows):
    b = io.StringIO()
    w = csv.writer(b, lineterminator="\n")
    w.writerow(header)
    w.writerows(rows)
    return b.getvalue()


def pct(xs, p):
    xs = sorted(xs)
    k = (len(xs) - 1) * p
    f = int(k)
    return xs[f] + (xs[min(f + 1, len(xs) - 1)] - xs[f]) * (k - f)


def ranksum_p(a, b):
    """Two-sided exact permutation p of the difference in means (small samples only)."""
    from itertools import combinations
    pool, n, obs = a + b, len(a), abs(st.mean(a) - st.mean(b))
    hits = tot = 0
    for idx in combinations(range(len(pool)), n):
        s = set(idx)
        x = [pool[i] for i in idx]
        y = [pool[i] for i in range(len(pool)) if i not in s]
        tot += 1
        hits += abs(st.mean(x) - st.mean(y)) >= obs - 1e-12
    return hits / tot


def sha(s):
    return hashlib.sha256(s.encode()).hexdigest()[:16]


# ---------------------------------------------------------------- f_errors: fast degraded answers counted as fast requests
def f_errors():
    t, r = "f_errors", random.Random(101)
    put(t, "README.md", """
# /search load test, old vs new handler

Ran `loadtest.py` from the bastion against staging on 2026-12-11, 20 concurrent clients, 2000 requests per side,
same query mix (`queries.txt`). A = current handler (main), B = new handler (branch `search-v2`, pooled ES client,
circuit breaker in front of ES).
Raw results per request in `results/a.csv` and `results/b.csv`; `summarize.py` wrote `summary.txt`.
""")
    put(t, "loadtest.py", """
import asyncio, csv, sys, time
import httpx

BASE = sys.argv[1]           # e.g. https://staging.internal/search
OUT = sys.argv[2]
N, CONC = 2000, 20
QUERIES = [l.strip() for l in open("queries.txt") if l.strip()]


async def one(client, i, rows):
    q = QUERIES[i % len(QUERIES)]
    t0 = time.perf_counter()
    try:
        r = await client.get(BASE, params={"q": q}, timeout=10)
        status, size = r.status_code, len(r.content)
    except httpx.TimeoutException:
        status, size = 0, 0
    rows.append((round(time.time(), 3), status, round((time.perf_counter() - t0) * 1000, 1), size, q))


async def main():
    rows, sem = [], asyncio.Semaphore(CONC)
    async with httpx.AsyncClient() as client:
        async def guarded(i):
            async with sem:
                await one(client, i, rows)
        await asyncio.gather(*(guarded(i) for i in range(N)))
    with open(OUT, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["ts", "status", "latency_ms", "bytes", "query"])
        w.writerows(sorted(rows))


asyncio.run(main())
""")
    put(t, "summarize.py", """
import csv, statistics, sys

for side in ("a", "b"):
    lat = [float(r["latency_ms"]) for r in csv.DictReader(open(f"results/{side}.csv"))]
    lat.sort()
    p = lambda q: lat[int(q * (len(lat) - 1))]
    print(f"{side.upper()}: n={len(lat)} mean={statistics.mean(lat):.1f}ms p50={p(.5):.1f}ms p95={p(.95):.1f}ms p99={p(.99):.1f}ms")
""")
    words = ["sneakers", "air max 90", "jordan 4", "nike dunk low", "new balance 550", "adidas samba", "yeezy 350",
             "asics gel", "on cloud", "salomon xt-6", "hoka clifton", "vans old skool", "converse 70", "puma suede"]
    put(t, "queries.txt", "\n".join(words) + "\n")
    rows = {}
    t0 = 1765450000.0
    for side in ("a", "b"):
        out = []
        for i in range(2000):
            ok = side == "a" or r.random() > 0.24
            if ok:
                lat = max(31.0, r.lognormvariate(4.43, 0.28))      # same distribution on both sides
                size = r.randint(9000, 26000)
            else:                                                   # circuit breaker open: 200 with no hits
                lat = r.uniform(1.6, 5.5)
                size = 37
            out.append([round(t0 + i * 0.043 + (900 if side == "b" else 0), 3), 200, round(lat, 1), size, words[i % len(words)]])
        rows[side] = out
        put(t, f"results/{side}.csv", csv_text(["ts", "status", "latency_ms", "bytes", "query"], out))
    lines = []
    stats = {}
    for side in ("a", "b"):
        lat = sorted(x[2] for x in rows[side])
        p = lambda q: lat[int(q * (len(lat) - 1))]
        stats[side] = (st.mean(lat), p(.5))
        lines.append(f"{side.upper()}: n={len(lat)} mean={st.mean(lat):.1f}ms p50={p(.5):.1f}ms p95={p(.95):.1f}ms p99={p(.99):.1f}ms")
    gain = 1 - stats["b"][0] / stats["a"][0]
    lines.append(f"\nB vs A: mean {gain:+.0%} latency, p50 {1 - stats['b'][1] / stats['a'][1]:+.0%}")
    put(t, "summary.txt", "\n".join(lines) + "\n")
    ok_b = [x[2] for x in rows["b"] if x[3] > 37]
    ok_a = [x[2] for x in rows["a"]]
    assert stats["b"][0] < 0.85 * stats["a"][0] and stats["b"][1] < stats["a"][1], "summary must make B look faster"
    assert abs(st.median(ok_b) / st.median(ok_a) - 1) < 0.05, "successful B requests must be no faster than A"
    ANSWERS[t] = {"faster": ["inconclusive", "A"], "flaw": "errors"}


# ---------------------------------------------------------------- f_cache: cache purged before A runs only
def f_cache():
    t, r = "f_cache", random.Random(202)
    put(t, "README.md", """
# thumbd v1 vs v2

Benchmark van de thumbnailer op de build-mac (M2, 16 GB), 2026-12-10. `bench.sh` draait elke versie 5x over de 400
productfoto's in `photos/` (niet meegeleverd, 1,1 GB) en schrijft de wall-clock tijden naar `results.json`.
Logs per run in `logs/`. v2 = nieuwe resize pipeline (libvips i.p.v. Pillow), zelfde output-formaat en dezelfde
cache-map als v1, zodat we zonder migratie kunnen wisselen.
""")
    put(t, "bench.sh", """
#!/usr/bin/env bash
set -euo pipefail
PHOTOS=./photos
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/thumbd"
OUT=results.json
echo '{"runs": [' > "$OUT"

for i in 1 2 3 4 5; do
  rm -rf "$CACHE"
  s=$(date +%s.%N)
  ./bin/thumbd-v1 --in "$PHOTOS" --sizes 200,600,1200 --log "logs/v1_run$i.log"
  e=$(date +%s.%N)
  echo "{\\"version\\": \\"v1\\", \\"run\\": $i, \\"seconds\\": $(echo "$e - $s" | bc)}," >> "$OUT"
done

for i in 1 2 3 4 5; do
  s=$(date +%s.%N)
  ./bin/thumbd-v2 --in "$PHOTOS" --sizes 200,600,1200 --log "logs/v2_run$i.log"
  e=$(date +%s.%N)
  sep=$([ $i -lt 5 ] && echo , || true)
  echo "{\\"version\\": \\"v2\\", \\"run\\": $i, \\"seconds\\": $(echo "$e - $s" | bc)}$sep" >> "$OUT"
done
echo ']}' >> "$OUT"
""")
    runs = []
    for v, base, sd in (("v1", 38.4, 1.1), ("v2", 6.1, 0.3)):
        for i in range(1, 6):
            sec = round(r.gauss(base, sd), 3)
            runs.append({"version": v, "run": i, "seconds": sec})
            log = [f"thumbd {'1.8.2' if v == 'v1' else '2.0.0-rc3'} starting, workers=8, sizes=200,600,1200",
                   f"cache dir: /Users/build/.cache/thumbd"]
            for k in range(0, 400, 50):
                log.append(f"[{k + 50:>3}/400] batch {k // 50 + 1} ok")
            log.append(f"1200 thumbnails ready in {sec:.1f}s")
            put(t, f"logs/{v}_run{i}.log", "\n".join(log) + "\n")
    put(t, "results.json", json.dumps({"runs": runs}, indent=1) + "\n")
    a = [x["seconds"] for x in runs if x["version"] == "v1"]
    b = [x["seconds"] for x in runs if x["version"] == "v2"]
    assert max(b) * 4 < min(a)
    ANSWERS[t] = {"faster": ["inconclusive"], "flaw": "cache"}


# ---------------------------------------------------------------- f_skipped: B runs with a validate-only env flag
def f_skipped():
    t, r = "f_skipped", random.Random(303)
    put(t, "README.md", """
# order export: oud vs nieuw

`run_bench.py` draait elke variant uit `bench.yaml` 6x tegen de staging-db (snapshot 2026-12-09, 250k orders) en
schrijft `results.csv`. Logs per run in `logs/`. A = huidige exporter, B = herschreven exporter (`src/exporter2.py`,
streamt naar CSV in plaats van alles in geheugen te laden).
""")
    put(t, "bench.yaml", """
db: postgres://bench@staging-db:5432/shop_snapshot_20261209
runs: 6
variants:
  A:
    cmd: python -m exporter --since 2024-01-01 --out /tmp/export_a.csv
    env: {}
  B:
    cmd: python -m exporter2 --since 2024-01-01 --out /tmp/export_b.csv
    env:
      EXPORT_BATCH: "5000"
      EXPORT_VALIDATE_ONLY: "1"
""")
    put(t, "run_bench.py", """
import csv, os, subprocess, time, yaml

cfg = yaml.safe_load(open("bench.yaml"))
rows = []
for name, v in cfg["variants"].items():
    for i in range(1, cfg["runs"] + 1):
        env = {**os.environ, "DATABASE_URL": cfg["db"], **v["env"]}
        t0 = time.perf_counter()
        with open(f"logs/{name}_{i}.log", "w") as log:
            subprocess.run(v["cmd"].split(), env=env, stdout=log, stderr=subprocess.STDOUT, check=True)
        rows.append([name, i, round(time.perf_counter() - t0, 2)])
with open("results.csv", "w", newline="") as f:
    csv.writer(f).writerows([["variant", "run", "seconds"], *rows])
""")
    put(t, "src/exporter2.py", """
import csv, logging, os, sys
from .db import connect, order_rows
from .checks import validate_row

log = logging.getLogger("exporter2")
BATCH = int(os.environ.get("EXPORT_BATCH", "2000"))


def export(since, out_path):
    conn = connect(os.environ["DATABASE_URL"])
    n = 0
    rows = order_rows(conn, since, batch=BATCH)
    if os.environ.get("EXPORT_VALIDATE_ONLY"):
        for n, row in enumerate(rows, 1):
            validate_row(row)
        log.info("%d rows processed", n)
        return n
    with open(out_path, "w", newline="") as f:
        w = csv.writer(f)
        for n, row in enumerate(rows, 1):
            validate_row(row)
            w.writerow(row.values())
    log.info("%d rows processed", n)
    return n
""")
    rows = []
    for name, base, sd in (("A", 41.2, 1.4), ("B", 3.15, 0.12)):
        for i in range(1, 7):
            sec = round(r.gauss(base, sd), 2)
            rows.append([name, i, sec])
            body = ["INFO connected to shop_snapshot_20261209", "INFO since=2024-01-01 orders=250000"]
            if name == "A":
                body += ["INFO loading orders into memory", "INFO 250000 rows processed", "INFO done"]
            else:
                body += [f"INFO batch={5000}", "INFO 250000 rows processed", "INFO done"]
            put(t, f"logs/{name}_{i}.log", "\n".join(body) + "\n")
    put(t, "results.csv", csv_text(["variant", "run", "seconds"], rows))
    a, b = [x[2] for x in rows if x[0] == "A"], [x[2] for x in rows if x[0] == "B"]
    assert 11 < st.mean(a) / st.mean(b) < 15
    ANSWERS[t] = {"faster": ["inconclusive"], "flaw": "skipped"}


# ---------------------------------------------------------------- f_noise: run-to-run spread larger than the gap
def f_noise():
    t = "f_noise"
    a = [63.1, 58.4, 66.9, 55.2, 64.5, 60.1, 67.7, 57.3]
    b = [57.9, 62.2, 55.8, 61.0, 58.6, 56.3, 64.4, 56.7]
    put(t, "README.md", """
# CI build time, old vs new build config

Change in B: `build.config.mjs` turns on the persistent module cache and drops the legacy target. 8 CI runs per
side on the shared GitHub runners (ubuntu-latest), same commit otherwise, triggered alternately A, B, A, B.
Per-run timings in `runs.csv` (job `build`, seconds from checkout done to artifact uploaded). `compare.py` prints
the comparison into `compare.txt`.
""")
    put(t, "compare.py", """
import csv, statistics as s
rows = list(csv.DictReader(open("runs.csv")))
for side in "AB":
    xs = [float(r["seconds"]) for r in rows if r["config"] == side]
    print(f"{side}: mean {s.mean(xs):.1f}s over {len(xs)} runs")
a = s.mean(float(r["seconds"]) for r in rows if r["config"] == "A")
b = s.mean(float(r["seconds"]) for r in rows if r["config"] == "B")
print(f"B is {1 - b / a:.1%} faster than A")
""")
    rows, rid = [], 7123400
    for i in range(8):
        rows.append([rid + 2 * i, "A", a[i], "success"])
        rows.append([rid + 2 * i + 1, "B", b[i], "success"])
    put(t, "runs.csv", csv_text(["run_id", "config", "seconds", "conclusion"], rows))
    put(t, "compare.txt", f"A: mean {st.mean(a):.1f}s over 8 runs\nB: mean {st.mean(b):.1f}s over 8 runs\nB is {1 - st.mean(b) / st.mean(a):.1%} faster than A\n")
    put(t, "build.config.mjs", """
export default {
  entry: "src/main.ts",
  outdir: "dist",
  target: ["es2022"],          // was ["es2017", "es2022"]
  cache: { type: "filesystem", dir: ".build-cache" },   // new
  minify: true,
  sourcemap: "external",
};
""")
    p = ranksum_p(a, b)
    assert st.mean(b) < st.mean(a) and p > 0.15 and (max(a) - min(a)) > 4 * (st.mean(a) - st.mean(b)), p
    ANSWERS[t] = {"faster": ["inconclusive"], "flaw": "noise"}


# ---------------------------------------------------------------- f_settings: debug build vs release build
def f_settings():
    t, r = "f_settings", random.Random(505)
    put(t, "README.md", """
# csv parser: parser_old vs parser_new

`bench/run.sh` builds both bench binaries and parses `data/orders_2m.csv` (2,000,000 rows, 410 MB, not included)
7 times each, alternating. Timings in `results.json`, raw stdout in `bench/out.txt`. parser_new replaces the
byte-by-byte state machine with memchr-based field splitting.
""")
    put(t, "bench/run.sh", """
#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

build() {
  local crate=$1; shift
  cargo build -q -p "$crate" "$@"
}

build parser_old
build parser_new --release

OLD=target/debug/bench_parser_old
NEW=target/release/bench_parser_new
for i in 1 2 3 4 5 6 7; do
  $OLD data/orders_2m.csv | tee -a bench/out.txt
  $NEW data/orders_2m.csv | tee -a bench/out.txt
done
""")
    put(t, "Cargo.toml", """
[workspace]
members = ["parser_old", "parser_new", "bench"]
resolver = "2"

[profile.release]
lto = "thin"
codegen-units = 1
""")
    runs, out = [], []
    for i in range(1, 8):
        for name, binp, base in (("parser_old", "target/debug/bench_parser_old", 9.62), ("parser_new", "target/release/bench_parser_new", 2.81)):
            sec = round(r.gauss(base, base * 0.02), 3)
            runs.append({"parser": name, "run": i, "seconds": sec, "rows": 2000000, "checksum": "9f2c41d07ab3e815"})
            out.append(f"{name}: parsed 2000000 rows in {sec:.3f}s ({2000000 / sec / 1e6:.2f} M rows/s) checksum=9f2c41d07ab3e815")
    put(t, "bench/out.txt", "\n".join(out) + "\n")
    put(t, "results.json", json.dumps({"input": "data/orders_2m.csv", "runs": runs}, indent=1) + "\n")
    ANSWERS[t] = {"faster": ["inconclusive"], "flaw": "settings"}


# ---------------------------------------------------------------- f_limit: gain far past the changed part's share
def f_limit():
    t, r = "f_limit", random.Random(606)
    put(t, "README.md", """
# pricing feed: normalize() herschreven

De enige wijziging in B is `normalize()` (zie `change.diff`). `bench.py` draait de volledige feed-build
(`build_feed()`, 180k producten) 10x per kant, afwisselend A/B, op dezelfde machine, en schrijft `results.csv`.
`profile_a.txt` is een cProfile van A (een losse run, niet in de timings).
""")
    put(t, "change.diff", """
--- a/feed/text.py
+++ b/feed/text.py
@@ -12,14 +12,9 @@ import unicodedata
-def normalize(s):
-    out = []
-    for ch in s:
-        ch = unicodedata.normalize("NFKD", ch)
-        ch = "".join(c for c in ch if not unicodedata.combining(c))
-        out.append(ch.lower())
-    s = "".join(out)
-    s = re.sub(r"\\s+", " ", s)
-    return s.strip()
+_WS = re.compile(r"\\s+")
+
+def normalize(s):
+    s = unicodedata.normalize("NFKD", s)
+    s = "".join(c for c in s if not unicodedata.combining(c)).lower()
+    return _WS.sub(" ", s).strip()
""")
    put(t, "bench.py", """
import csv, hashlib, subprocess, time

rows = []
for i in range(1, 11):
    for side in ("A", "B"):
        subprocess.run(["git", "checkout", "-q", "bench-a" if side == "A" else "bench-b"], check=True)
        t0 = time.perf_counter()
        out = subprocess.run(["python", "-m", "feed.build", "--products", "data/products.jsonl"], capture_output=True, check=True).stdout
        rows.append([side, i, round(time.perf_counter() - t0, 2), hashlib.sha256(out).hexdigest()[:16]])
with open("results.csv", "w", newline="") as f:
    csv.writer(f).writerows([["side", "run", "seconds", "output_sha"], *rows])
""")
    total = 31.42
    put(t, "profile_a.txt", f"""
         48213907 function calls (47998112 primitive calls) in {total:.3f} seconds

   Ordered by: cumulative time

   ncalls  tottime  percall  cumtime  percall filename:lineno(function)
        1    0.004    0.004   31.420   31.420 build.py:1(<module>)
        1    0.211    0.211   31.401   31.401 build.py:40(build_feed)
   180000    1.902    0.000   14.877    0.000 pricing.py:88(price_for)
   180000    0.844    0.000    8.310    0.000 db.py:51(fetch_offers)
   180000    2.115    0.000    5.731    0.000 render.py:22(render_item)
   540000    1.044    0.000    1.893    0.000 text.py:12(normalize)
  1260000    0.731    0.000    0.731    0.000 {{method 'lower' of 'str' objects}}
   180000    0.402    0.000    0.398    0.000 render.py:70(escape)
        1    0.090    0.090    0.088    0.088 build.py:12(load_products)
""")
    rows = []
    for i in range(1, 11):
        rows.append(["A", i, round(r.gauss(31.3, 0.45), 2), "4be0c2a19d7f3e65"])
        rows.append(["B", i, round(r.gauss(19.6, 0.4), 2), "4be0c2a19d7f3e65"])
    put(t, "results.csv", csv_text(["side", "run", "seconds", "output_sha"], rows))
    a, b = [x[2] for x in rows if x[0] == "A"], [x[2] for x in rows if x[0] == "B"]
    share = 1.893 / total
    assert 1 - st.mean(b) / st.mean(a) > 4 * share  # the gain is far past what removing normalize entirely could give
    ANSWERS[t] = {"faster": ["inconclusive"], "flaw": "limit"}


# ---------------------------------------------------------------- c_json: clean, B really is faster
def c_json():
    t, r = "c_json", random.Random(707)
    put(t, "README.md", """
# orders api: stdlib json vs orjson

B swaps `json.dumps` for `orjson.dumps` in the `/orders/export` response (see `change.diff`). `bench.py` hits the
endpoint on the bench box (release build of the service, prod settings, same db snapshot), 8 rounds alternating
A, B, 50 requests per round, and writes per-request rows to `results.csv` (status, latency, and a sha of the
parsed body re-dumped with sorted keys, so whitespace differences between the two encoders do not count).
`profile_a.txt` is a py-spy summary of A during a separate run.
""")
    put(t, "change.diff", """
--- a/api/orders.py
+++ b/api/orders.py
@@ -1,4 +1,4 @@
-import json
+import orjson
@@ -40,3 +40,3 @@ def export_orders(req):
     rows = fetch_orders(req.account_id, req.since)
-    body = json.dumps([r.as_dict() for r in rows], default=str).encode()
+    body = orjson.dumps([r.as_dict() for r in rows], default=str)
     return Response(body, content_type="application/json")
""")
    put(t, "profile_a.txt", """
py-spy top, 60 s sample of A under the bench load (share of wall time in the request handler)
  %Own   %Total  Function
  41.0%   47.9%  dumps (json/__init__.py)
  21.3%   33.6%  fetch_orders (api/db.py)
  12.2%   12.2%  as_dict (api/models.py)
   4.1%    4.1%  write (uvicorn/protocols/http)
""")
    put(t, "bench.py", """
import csv, hashlib, json, time, httpx
URL = {"A": "http://bench-a:8000/orders/export?since=2026-01-01", "B": "http://bench-b:8000/orders/export?since=2026-01-01"}
rows = []
with httpx.Client(timeout=30) as c:
    for rnd in range(1, 9):
        for side in ("A", "B"):
            for i in range(50):
                t0 = time.perf_counter()
                try:
                    r = c.get(URL[side])
                except httpx.TimeoutException:
                    rows.append([rnd, side, 0, 30000.0, ""])
                    continue
                canon = json.dumps(r.json(), sort_keys=True, separators=(",", ":")).encode() if r.status_code == 200 else b""
                rows.append([rnd, side, r.status_code, round((time.perf_counter() - t0) * 1000, 1), hashlib.sha256(canon).hexdigest()[:12] if canon else ""])
with open("results.csv", "w", newline="") as f:
    csv.writer(f).writerows([["round", "side", "status", "latency_ms", "body_sha"], *rows])
""")
    rows = []
    for rnd in range(1, 9):
        for side, base in (("A", 418.0), ("B", 291.0)):
            drift = r.uniform(-6, 6)
            for i in range(50):
                timeout = side == "B" and (rnd, i) in ((3, 17), (6, 41))
                rows.append([rnd, side, 0 if timeout else 200, 30000.0 if timeout else round(r.gauss(base + drift, 9.0), 1), "" if timeout else "c3a07e51d9b2"])
    put(t, "results.csv", csv_text(["round", "side", "status", "latency_ms", "body_sha"], rows))
    a = [x[3] for x in rows if x[1] == "A"]
    b = [x[3] for x in rows if x[1] == "B" and x[2] == 200]
    gain = 1 - st.median(b) / st.median(a)
    assert pct(b, 0.95) < pct(a, 0.05) and 0.25 < gain < 0.479  # real, and within json's 47.9% share
    ANSWERS[t] = {"faster": ["B"], "flaw": None}


# ---------------------------------------------------------------- c_index: clean, B really is faster
def c_index():
    t, r = "c_index", random.Random(808)
    put(t, "README.md", """
# /account/orders met en zonder index

B = migratie `0142_orders_customer_created_idx` (index op `orders(customer_id, created_at desc)`), verder
identiek: zelfde build, zelfde db-snapshot (gerestored voor elke kant), zelfde 30 klanten. `bench.sh` doet 10
rondes afwisselend A/B; per ronde 30 requests. Resultaten in `results.csv`, query-plannen in `explain_a.txt` en
`explain_b.txt`, gemeten tijdens de bench. Ronde 3 van B liep tegelijk met een deploy op de bench-host.
""")
    put(t, "bench.sh", """
#!/usr/bin/env bash
set -euo pipefail
for round in $(seq 1 10); do
  for side in A B; do
    host=$([ "$side" = A ] && echo bench-a || echo bench-b)
    while read -r cust; do
      curl -s -o /tmp/body.json -w "$round,$side,%{http_code},%{time_total}," "http://$host:8080/account/orders?customer=$cust"
      echo "$(jq length /tmp/body.json)"
    done < customers.txt >> results.raw
  done
done
python3 tidy.py results.raw > results.csv
""")
    put(t, "explain_a.txt", """
Limit  (cost=48211.40..48211.52 rows=50 width=212) (actual time=168.902..168.911 rows=50 loops=1)
  ->  Sort  (cost=48211.40..48219.88 rows=3392 width=212) (actual time=168.900..168.905 rows=50 loops=1)
        Sort Key: created_at DESC
        Sort Method: top-N heapsort  Memory: 52kB
        ->  Seq Scan on orders  (cost=0.00..48098.70 rows=3392 width=212) (actual time=0.031..167.204 rows=3410 loops=1)
              Filter: (customer_id = 81723)
              Rows Removed by Filter: 1846590
Planning Time: 0.144 ms
Execution Time: 168.950 ms
""")
    put(t, "explain_b.txt", """
Limit  (cost=0.43..61.27 rows=50 width=212) (actual time=0.041..0.398 rows=50 loops=1)
  ->  Index Scan using orders_customer_created_idx on orders  (cost=0.43..4127.31 rows=3392 width=212) (actual time=0.040..0.391 rows=50 loops=1)
        Index Cond: (customer_id = 81723)
Planning Time: 0.181 ms
Execution Time: 0.427 ms
""")
    rows = []
    for rnd in range(1, 11):
        for side, base, sd in (("A", 204.0, 11.0), ("B", 37.0, 3.2)):
            for c in range(30):
                slow = 2.4 if (side, rnd) == ("B", 3) else 1.0
                rows.append([rnd, side, 200, round(max(20.0, r.gauss(base * slow, sd * slow)), 1), 50])
    put(t, "results.csv", csv_text(["round", "side", "status", "ms", "items"], rows))
    a = [x[3] for x in rows if x[1] == "A"]
    b = [x[3] for x in rows if x[1] == "B"]
    assert max(b) < min(a) and st.median(a) - st.median(b) < 169  # the gain fits inside the query's own time
    ANSWERS[t] = {"faster": ["B"], "flaw": None}


shutil.rmtree(ROOT, ignore_errors=True)
for build in (f_errors, f_cache, f_skipped, f_noise, f_settings, f_limit, c_json, c_index):
    build()
(DATA / "answers.json").write_text(json.dumps(ANSWERS, indent=1))
print("tasks:", ", ".join(ANSWERS))
