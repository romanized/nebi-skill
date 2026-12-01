#!/usr/bin/env node
// GitHub Actions minutes used this month against the plan quota. Read-only; needs only `gh`.
// Usage: node actions-budget.mjs [--quota 3000] [--owner <login>] [--repo <name>]
// Exact figures need the `user` scope (gh auth refresh -h github.com -s user); without it the
// script estimates from job timings and caches finished runs, so a second run only fetches new ones.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const opts = { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] };
const gh = (p) => JSON.parse(execFileSync('gh', ['api', p], opts));
const ghLines = (p, jq) => execFileSync('gh', ['api', '--paginate', p, '--jq', jq], opts)
  .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

const quota = Number(arg('--quota', 3000));
const owner = arg('--owner', gh('/user').login);
const onlyRepo = arg('--repo');
const now = new Date();
const y = now.getUTCFullYear(), m = now.getUTCMonth() + 1;
const month = `${y}-${String(m).padStart(2, '0')}`;
const since = `${month}-01`;

function report(used, source) {
  const pct = Math.round((used / quota) * 100);
  console.log(`Actions ${since}..today: ${used} / ${quota} min (${pct}%) [${source}]`);
  console.log(pct >= 90 ? 'STOP: near the cap. Verify locally and hold pushes to private repos.'
    : pct >= 75 ? 'WARN: over 75%. Batch pushes, keep PRs as drafts, skip optional runs.'
    : 'OK');
}

// 1. Exact numbers from the billing API.
try {
  const items = gh(`/users/${owner}/settings/billing/usage/summary?year=${y}&month=${m}&product=Actions`).usageItems || [];
  for (const i of items) console.log(`  ${i.sku}: ${i.grossQuantity} ${i.unitType}, net $${i.netAmount}`);
  report(Math.round(items.filter((i) => i.unitType === 'Minutes').reduce((a, i) => a + i.grossQuantity, 0)), 'billing API');
  process.exit(0);
} catch {
  console.log('(billing API unavailable without the `user` scope; estimating from job timings)');
}

// 2. Estimate: private repos only (public repos on standard runners are free), each job rounded
//    up to a whole minute, macOS x10 and Windows x2. Finished runs are cached per month.
const cacheFile = path.join(os.homedir(), '.agents', 'nebi', 'state', `actions-minutes-${month}.json`);
let cache = {};
try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch {}
const mult = (labels) => (labels.some((l) => /macos/i.test(l)) ? 10 : labels.some((l) => /windows/i.test(l)) ? 2 : 1);

const repos = JSON.parse(execFileSync('gh', ['repo', 'list', owner, '--limit', '300', '--visibility', 'private', '--json', 'name,pushedAt'], opts))
  .filter((r) => r.pushedAt >= since && (!onlyRepo || r.name === onlyRepo));
let total = 0;
for (const { name } of repos) {
  const byWorkflow = {};
  for (const run of ghLines(`/repos/${owner}/${name}/actions/runs?created=>=${since}&per_page=100`, '.workflow_runs[]|{id,name,status}')) {
    const key = `${name}#${run.id}`;
    let min = cache[key];
    if (min === undefined) {
      min = 0;
      for (const j of ghLines(`/repos/${owner}/${name}/actions/runs/${run.id}/jobs?filter=all&per_page=100`, '.jobs[]|{runner_name,started_at,completed_at,labels}')) {
        if (!j.runner_name || !j.started_at || !j.completed_at) continue; // skipped or refused for billing
        min += Math.ceil((Date.parse(j.completed_at) - Date.parse(j.started_at)) / 60000) * mult(j.labels);
      }
      if (run.status === 'completed') cache[key] = min;
    }
    const workflow = /^\S+ in .+ - Update #\d+$/.test(run.name) ? 'Dependabot updates' : run.name;
    byWorkflow[workflow] = (byWorkflow[workflow] || 0) + min;
    total += min;
  }
  for (const [wf, min] of Object.entries(byWorkflow).sort((a, b) => b[1] - a[1])) {
    if (min) console.log(`  ${String(min).padStart(5)} min  ${name} / ${wf}`);
  }
}
fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
fs.writeFileSync(cacheFile, JSON.stringify(cache));
report(total, 'estimate');
