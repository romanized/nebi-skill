#!/usr/bin/env node
// usage-drain.mjs - READ-ONLY. Where does Claude Code plan usage go?
// Streams every transcript (.jsonl) under ~/.claude/projects modified in the last N days,
// line by line, and reports tokens per day, lead vs sub-agent vs workflow agent, top sessions,
// long and overnight sessions, loop signatures, >100-request agents and first-turn context.
// Usage: node usage-drain.mjs [--days 30] [--root ~/.claude/projects] [--out report.json]
// Weighted units = input-equivalent tokens on the same model, using Anthropic's prompt-cache
// multipliers: input 1, cache read 0.1, cache write 5m 1.25, cache write 1h 2, output 5.
// Model price differences (Fable/Mythos vs Opus vs Sonnet) are NOT applied; per-model totals are given.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const DAYS = Number(opt('--days', 30));
const ROOT = opt('--root', path.join(os.homedir(), '.claude/projects'));
const OUT = opt('--out', path.join(path.dirname(new URL(import.meta.url).pathname), 'report.json'));
const NOW = Date.now();
const SINCE = NOW - DAYS * 86400e3;
const W = { in: 1, cr: 0.1, c5: 1.25, c1: 2, out: 5 };

// ---- account labels from org ids (labels only; ids never printed)
const orgLabel = {};
for (const [dir, label] of [['.claude.json', 'a'], ['.claude-max2/.claude.json', 'max2'], ['.claude-team/.claude.json', 'team'], ['.claude-team2/.claude.json', 'team2']]) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(os.homedir(), dir), 'utf8')).oauthAccount;
    if (o?.organizationUuid) orgLabel[o.organizationUuid] = orgLabel[o.organizationUuid] ? orgLabel[o.organizationUuid] + '+' + label : label;
  } catch {}
}

// ---- file discovery
function* walk(dir) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'tool-results') yield* walk(p); }
    else if (e.name.endsWith('.jsonl') && e.name !== 'journal.jsonl') yield p;
  }
}
function classify(p) {
  const rel = path.relative(ROOT, p).split(path.sep);
  const slug = rel[0];
  if (rel.length === 2) return { kind: 'lead', slug, session: rel[1].replace(/\.jsonl$/, ''), agent: 'lead' };
  const si = rel.indexOf('subagents');
  if (si < 0) return null;
  const session = rel[si - 1];
  const kind = rel.includes('workflows') ? 'wf' : 'sub';
  return { kind, slug, session, agent: path.basename(p, '.jsonl'), wf: kind === 'wf' ? rel[rel.indexOf('workflows') + 1] : null };
}

// ---- accumulators
const zero = () => ({ in: 0, cr: 0, c5: 0, c1: 0, out: 0, w: 0, req: 0 });
const add = (a, u) => { a.in += u.in; a.cr += u.cr; a.c5 += u.c5; a.c1 += u.c1; a.out += u.out; a.w += u.w; a.req += 1; };
const daily = {};          // date -> kind -> totals
const byKind = { lead: zero(), sub: zero(), wf: zero() };
const byModel = {};
const byAccount = {};
const sessions = {};       // session -> info
const agents = [];         // per-file agent stats
const seenMsg = new Set();
const seenTool = new Set();
const resultCarry = {}; const ctxBuckets = {}; let toolCalls = 0; const leadCtxDay = {};
const rebuildGap = {}; const rebuildSamples = [];
let filesRead = 0, linesRead = 0, badLines = 0, dupMsgs = 0;
const localDate = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const isNight = t => new Date(t).getHours() < 8;

function sessionOf(c) {
  return sessions[c.session] ??= { id: c.session, slug: c.slug, tot: zero(), byKind: { lead: zero(), sub: zero(), wf: zero() }, first: Infinity, last: 0,
    compactions: 0, subAgents: 0, wfAgents: 0, wfRuns: new Set(), nightReq: 0, nightW: 0, nightPrompts: 0, prompts: 0, account: null, entrypoint: null,
    lastStop: null, lastLineInterrupted: false, lastLeadTs: 0, activeMs: 0 };
}

async function readFile(p, c) {
  const s = sessionOf(c);
  if (c.kind === 'sub') s.subAgents++; else if (c.kind === 'wf') { s.wfAgents++; s.wfRuns.add(c.wf); }
  let meta = {};
  if (c.kind !== 'lead') { try { meta = JSON.parse(fs.readFileSync(p.replace(/\.jsonl$/, '.meta.json'), 'utf8')); } catch {} }
  const ag = { file: p, kind: c.kind, session: c.session, slug: c.slug, type: c.kind === 'lead' ? 'lead' : (meta.agentType || 'unknown'), model: meta.model || null,
    tot: zero(), firstCtx: null, firstCc: null, models: {}, compactions: 0, tools: new Map(), toolName: new Map(), results: [], reqIdx: 0, epochReqs: [0], epoch: 0, rebuilds: 0, rebuildW: 0, prevTs: 0, finished: meta.finished ?? null };
  agents.push(ag);
  const rl = readline.createInterface({ input: fs.createReadStream(p), crlfDelay: Infinity });
  for await (const line of rl) {
    linesRead++;
    const isAsst = line.includes('"type":"assistant"');
    const isCompact = !isAsst && line.includes('"compact_boundary"');
    const isOrg = !isAsst && line.includes('"credential_org"');
    const isUser = !isAsst && line.startsWith('{') && line.includes('"type":"user"');
    if (c.kind === 'lead' && line.includes('"type":"user"') && !isAsst) s.lastLineInterrupted = line.includes('[Request interrupted');
    if (!(isAsst || isCompact || isOrg || isUser)) continue;
    let r; try { r = JSON.parse(line); } catch { badLines++; continue; }
    if (isOrg && r.attachment?.organizationUuid && !s.account) s.account = orgLabel[r.attachment.organizationUuid] || 'other-org';
    if (r.type === 'system' && r.subtype === 'compact_boundary') { ag.compactions++; ag.epoch++; ag.epochReqs.push(ag.reqIdx); if (c.kind === 'lead') s.compactions++; continue; }
    if (r.type === 'user' && Array.isArray(r.message?.content) && Date.parse(r.timestamp) >= SINCE) {
      for (const b of r.message.content) {
        if (b.type !== 'tool_result') continue;
        const cs = typeof b.content === 'string' ? [{ type: 'text', text: b.content }] : Array.isArray(b.content) ? b.content : [];
        let chars = 0, imgs = 0; for (const x of cs) { if (x.type === 'text') chars += (x.text || '').length; else if (x.type === 'image') imgs++; }
        // ~4 chars/token for text, ~1600 tokens per image (rough)
        ag.results.push({ name: ag.toolName.get(b.tool_use_id) || '?', tok: chars / 4 + imgs * 1600, req: ag.reqIdx, epoch: ag.epoch });
      }
    }
    if (r.type === 'user') {
      if (c.kind !== 'lead' || r.isMeta || r.isCompactSummary || r.toolUseResult) continue;
      const cont = r.message?.content;
      const human = typeof cont === 'string' ? !cont.startsWith('<') : Array.isArray(cont) && cont.some(b => b.type === 'text') && !cont.some(b => b.type === 'tool_result');
      if (human) { s.prompts++; if (r.timestamp && isNight(Date.parse(r.timestamp))) s.nightPrompts++; }
      if (!s.entrypoint && r.entrypoint) s.entrypoint = r.entrypoint;
      continue;
    }
    if (r.type !== 'assistant' || !r.message) continue;
    const m = r.message;
    const ts = Date.parse(r.timestamp);
    // tool calls (dedupe by block id)
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b.type !== 'tool_use' || !b.id || seenTool.has(b.id)) continue;
      seenTool.add(b.id); toolCalls++; ag.toolName.set(b.id, b.name.startsWith('mcp__') ? b.name.split('__').slice(0, 2).join('__') + '__*' : b.name);
      const key = b.name + ':' + crypto.createHash('sha1').update(JSON.stringify(b.input ?? null)).digest('hex').slice(0, 12);
      let e = ag.tools.get(key); if (!e) ag.tools.set(key, e = { name: b.name, n: 0, epochs: new Set(), sample: JSON.stringify(b.input ?? null).slice(0, 140) });
      e.n++; e.epochs.add(ag.epoch);
    }
    if (!m.usage || !m.id || m.model === '<synthetic>') continue;
    if (seenMsg.has(m.id)) { dupMsgs++; continue; }
    seenMsg.add(m.id);
    if (!(ts >= SINCE)) continue;
    const U = m.usage;
    const c1 = U.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    const cc = U.cache_creation_input_tokens ?? 0;
    const u = { in: U.input_tokens ?? 0, cr: U.cache_read_input_tokens ?? 0, c1, c5: Math.max(0, cc - c1), out: U.output_tokens ?? 0 };
    u.w = u.in * W.in + u.cr * W.cr + u.c5 * W.c5 + u.c1 * W.c1 + u.out * W.out;
    const ctx = u.in + u.cr + cc;
    if (ag.firstCtx === null) { ag.firstCtx = ctx; ag.firstCc = cc; ag.firstW = u.w; }
    else if (ctx > 50000 && cc > 0.5 * ctx) { ag.rebuilds++; const rw = u.c5 * W.c5 + u.c1 * W.c1; ag.rebuildW += rw; const gap = (ts - ag.prevTs) / 1000; const b = gap < 300 ? 'lt5m' : gap < 3600 ? '5m-1h' : 'gt1h'; rebuildGap[c.kind + ':' + b] = (rebuildGap[c.kind + ':' + b] || 0) + rw; if (gap < 300 && rebuildSamples.length < 30) rebuildSamples.push({ file: p, ts: r.timestamp, gap, ctx, cc, cr: u.cr }); }
    { const bk = ctx < 100e3 ? 'a<100k' : ctx < 200e3 ? 'b100-200k' : ctx < 300e3 ? 'c200-300k' : ctx < 400e3 ? 'd300-400k' : 'e>400k'; const o = (ctx_b => ctxBuckets[ctx_b] ??= { req: 0, w: 0, ctx: 0 })(c.kind + ':' + bk); o.req++; o.w += u.w; o.ctx += ctx; }
    if (c.kind === 'lead') { const o = leadCtxDay[localDate(ts)] ??= { req: 0, ctx: 0 }; o.req++; o.ctx += ctx; }
    ag.reqIdx++;
    add(ag.tot, u); add(byKind[c.kind], u); add(s.tot, u); add(s.byKind[c.kind], u);
    const d = localDate(ts); daily[d] ??= { lead: zero(), sub: zero(), wf: zero() }; add(daily[d][c.kind], u);
    add(byModel[m.model] ??= zero(), u);
    ag.models[m.model] = (ag.models[m.model] || 0) + 1;
    if (ts < s.first) s.first = ts; if (ts > s.last) s.last = ts;
    if (ag.prevTs && ts - ag.prevTs < 30 * 60e3 && c.kind === 'lead') s.activeMs += ts - ag.prevTs;
    ag.prevTs = ts;
    if (isNight(ts)) { s.nightReq++; s.nightW += u.w; }
    if (c.kind === 'lead') { s.lastStop = m.stop_reason ?? s.lastStop; s.lastLeadTs = ts; }
  }
  // carry: each result is re-read (0.1) on every later request until the next compaction or the end
  const ends = [...ag.epochReqs.slice(1), ag.reqIdx];
  for (const x of ag.results) { const later = Math.max(0, ends[x.epoch] - x.req); const k = c.kind + ':' + x.name; const o = resultCarry[k] ??= { n: 0, tok: 0, w: 0 }; o.n++; o.tok += x.tok; o.w += x.tok * (W.c5 + W.cr * Math.max(0, later - 1)); }
  ag.results = null; ag.toolName = null;
  filesRead++;
}

// ---- run
const files = [];
for (const p of walk(ROOT)) {
  let st; try { st = fs.statSync(p); } catch { continue; }
  if (st.mtimeMs < SINCE) continue;
  const c = classify(p); if (!c) continue;
  files.push({ p, c, size: st.size });
}
// leads first so session metadata (account) is set; then sub-agents
files.sort((a, b) => (a.c.kind === 'lead' ? 0 : 1) - (b.c.kind === 'lead' ? 0 : 1));
const totalBytes = files.reduce((a, f) => a + f.size, 0);
let doneBytes = 0, lastLog = 0;
for (const f of files) {
  await readFile(f.p, f.c);
  doneBytes += f.size;
  if (Date.now() - lastLog > 15000) { lastLog = Date.now(); process.stderr.write(`  ${(100 * doneBytes / totalBytes).toFixed(0)}% of ${(totalBytes / 1e9).toFixed(1)} GB, ${filesRead}/${files.length} files\n`); }
}

// ---- derive
const fmt = n => n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(0) + 'k' : String(Math.round(n));
const pct = (a, b) => b ? (100 * a / b).toFixed(1) + '%' : '-';
const sumK = k => byKind.lead[k] + byKind.sub[k] + byKind.wf[k];
const TOTW = sumK('w');
for (const s of Object.values(sessions)) for (const k of ['lead', 'sub', 'wf']) add(byAccount[s.account || 'unknown'] ??= zero(), { ...s.byKind[k], req: 0 });
for (const s of Object.values(sessions)) { const a = byAccount[s.account || 'unknown']; a.req += s.tot.req; }

const out = { generated: new Date().toISOString(), days: DAYS, root: ROOT, files: files.length, filesRead, linesRead, badLines, dupMsgs, weights: W };
const L = [];
const p = s => L.push(s);
p(`usage-drain: last ${DAYS} days, ${files.length} files (${(totalBytes / 1e9).toFixed(1)} GB), ${linesRead} lines, ${dupMsgs} duplicate message copies skipped`);
p(`Weighted (w) = input-equivalent tokens: in*1 + cacheRead*0.1 + write5m*1.25 + write1h*2 + out*5 (model price not applied)\n`);

p('== Totals by kind');
for (const k of ['lead', 'sub', 'wf']) { const t = byKind[k]; p(`${k.padEnd(5)} req ${String(t.req).padStart(7)}  in ${fmt(t.in).padStart(7)}  cacheRead ${fmt(t.cr).padStart(7)}  write5m ${fmt(t.c5).padStart(7)}  write1h ${fmt(t.c1).padStart(7)}  out ${fmt(t.out).padStart(7)}  w ${fmt(t.w).padStart(7)} (${pct(t.w, TOTW)})`); }
const sh = k => ({ in: sumK('in') * W.in, cr: sumK('cr') * W.cr, c5: sumK('c5') * W.c5, c1: sumK('c1') * W.c1, out: sumK('out') * W.out });
const parts = sh(); p(`share of w by token type: input ${pct(parts.in, TOTW)}, cacheRead ${pct(parts.cr, TOTW)}, write5m ${pct(parts.c5, TOTW)}, write1h ${pct(parts.c1, TOTW)}, output ${pct(parts.out, TOTW)}`);
out.byKind = byKind; out.tokenTypeShare = parts;

p('\n== By model');
for (const [m, t] of Object.entries(byModel).sort((a, b) => b[1].w - a[1].w)) p(`${m.padEnd(22)} req ${String(t.req).padStart(7)}  w ${fmt(t.w).padStart(7)} (${pct(t.w, TOTW)})  out ${fmt(t.out)}  cacheRead ${fmt(t.cr)}`);
out.byModel = byModel;
p('\n== By account (session credential org)');
for (const [a, t] of Object.entries(byAccount).sort((a, b) => b[1].w - a[1].w)) p(`${a.padEnd(12)} req ${String(t.req).padStart(7)}  w ${fmt(t.w).padStart(7)} (${pct(t.w, TOTW)})`);
out.byAccount = byAccount;

p('\n== Per day (w by kind; raw tokens total)');
const days = Object.keys(daily).sort();
for (const d of days) { const x = daily[d]; const t = x.lead.w + x.sub.w + x.wf.w; const raw = ['lead', 'sub', 'wf'].reduce((a, k) => a + x[k].in + x[k].cr + x[k].c5 + x[k].c1 + x[k].out, 0); p(`${d}  w ${fmt(t).padStart(7)}  lead ${pct(x.lead.w, t).padStart(6)} sub ${pct(x.sub.w, t).padStart(6)} wf ${pct(x.wf.w, t).padStart(6)}  raw ${fmt(raw).padStart(7)}  out ${fmt(x.lead.out + x.sub.out + x.wf.out)}`); }
out.daily = daily;

const sess = Object.values(sessions).filter(s => s.tot.req > 0);
const hours = s => (s.last - s.first) / 3600e3;
const endState = s => NOW - s.lastLeadTs < 30 * 60e3 ? 'live' : s.lastLineInterrupted ? 'interrupted' : s.lastStop === 'end_turn' ? 'end_turn' : (s.lastStop || 'no-lead-turn');
p('\n== Top 15 sessions by w');
p('w        share  wall_h  active_h  compact  subs  wfAgents(runs)  night%  prompts  account  end        project / session');
const top = [...sess].sort((a, b) => b.tot.w - a.tot.w).slice(0, 15);
for (const s of top) p(`${fmt(s.tot.w).padStart(7)}  ${pct(s.tot.w, TOTW).padStart(5)}  ${hours(s).toFixed(1).padStart(6)}  ${(s.activeMs / 3600e3).toFixed(1).padStart(8)}  ${String(s.compactions).padStart(7)}  ${String(s.subAgents).padStart(4)}  ${String(s.wfAgents).padStart(8)}(${s.wfRuns.size})  ${pct(s.nightW, s.tot.w).padStart(6)}  ${String(s.prompts).padStart(7)}  ${(s.account || '?').padEnd(7)}  ${endState(s).padEnd(10)} ${s.slug.replace(/^-Users-nebi-/, '').slice(0, 50)} ${s.id.slice(0, 8)}`);
const top15w = top.reduce((a, s) => a + s.tot.w, 0);
p(`top 15 sessions = ${pct(top15w, TOTW)} of all w; sessions with usage: ${sess.length}`);
out.topSessions = top.map(s => ({ id: s.id, slug: s.slug, w: s.tot.w, wallH: hours(s), activeH: s.activeMs / 3600e3, compactions: s.compactions, subAgents: s.subAgents, wfAgents: s.wfAgents, wfRuns: s.wfRuns.size, nightShare: s.nightW / s.tot.w, prompts: s.prompts, account: s.account, end: endState(s), byKind: s.byKind }));

// session concentration
const sortedW = sess.map(s => s.tot.w).sort((a, b) => b - a);
const cum = n => sortedW.slice(0, n).reduce((a, b) => a + b, 0);
p(`concentration: top 1% sessions (${Math.ceil(sess.length / 100)}) = ${pct(cum(Math.ceil(sess.length / 100)), TOTW)}, top 10% = ${pct(cum(Math.ceil(sess.length / 10)), TOTW)}`);
// project kinds
const projKind = slug => slug.startsWith('-private-tmp') ? 'tmp/eval/headless' : slug.includes('-agents-nebi-jobs') ? 'nebi-jobs' : slug.includes('-agents-nebi') ? 'agents-nebi' : 'repo';
const byProj = {}; for (const s of sess) { const k = projKind(s.slug); byProj[k] ??= { w: 0, n: 0 }; byProj[k].w += s.tot.w; byProj[k].n++; }
p('by project kind: ' + Object.entries(byProj).map(([k, v]) => `${k} ${v.n} sessions ${pct(v.w, TOTW)}`).join('; '));
const bySlug = {}; for (const s of sess) { bySlug[s.slug] ??= 0; bySlug[s.slug] += s.tot.w; }
p('top projects: ' + Object.entries(bySlug).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k.replace(/^-Users-nebi-(Documents-GitHub-)?/, '')} ${pct(v, TOTW)}`).join('; '));
out.byProjectKind = byProj;

p('\n== Sessions with wall clock > 4 h');
const long = sess.filter(s => hours(s) > 4);
const lw = long.reduce((a, s) => a + s.tot.w, 0);
const ends = {}; for (const s of long) ends[endState(s)] = (ends[endState(s)] || 0) + 1;
p(`${long.length} sessions (${pct(long.length, sess.length)} of sessions) = ${pct(lw, TOTW)} of w; end state: ${JSON.stringify(ends)}`);
const longActive = long.filter(s => s.activeMs / 3600e3 > 4);
p(`of these, ${longActive.length} had > 4 h of active time (request gaps < 30 min summed) = ${pct(longActive.reduce((a, s) => a + s.tot.w, 0), TOTW)} of w`);
out.long = { n: long.length, w: lw, ends, activeOver4h: longActive.length };

p('\n== Overnight (requests 00:00-08:00 local)');
const nightW = sess.reduce((a, s) => a + s.nightW, 0);
const nightS = sess.filter(s => s.nightReq > 0);
const nightUnattended = nightS.filter(s => s.nightPrompts === 0);
p(`${nightS.length} sessions active overnight; overnight w = ${pct(nightW, TOTW)} of all w; ${nightUnattended.length} of them had no human prompt overnight, carrying ${pct(nightUnattended.reduce((a, s) => a + s.nightW, 0), TOTW)} of w`);
p('top overnight: ' + [...nightS].sort((a, b) => b.nightW - a.nightW).slice(0, 6).map(s => `${s.slug.replace(/^-Users-nebi-(Documents-GitHub-)?/, '').slice(0, 30)}/${s.id.slice(0, 8)} ${fmt(s.nightW)} (prompts at night ${s.nightPrompts})`).join('; '));
out.night = { sessions: nightS.length, w: nightW, unattended: nightUnattended.length };

p('\n== Loop signatures (same tool + same input >= 3 times in one agent context)');
const IGNORE_POLL = new Set(['TaskOutput', 'BashOutput', 'TaskList', 'TaskGet', 'ListAgents', 'Monitor', 'Yield', 'mcp__Roblox_Studio__list_roblox_studios', 'mcp__claude-in-chrome__tabs_context_mcp']);
let loopAgents = 0, excess = 0, straddleKeys = 0, straddleExcess = 0, excessNonPoll = 0;
const loopByTool = {}; const loopExamples = [];
for (const a of agents) {
  let hit = false;
  for (const e of a.tools.values()) {
    if (e.n < 3) continue;
    hit = true; excess += e.n - 1; loopByTool[e.name] = (loopByTool[e.name] || 0) + e.n - 1;
    if (!IGNORE_POLL.has(e.name)) excessNonPoll += e.n - 1;
    if (e.epochs.size > 1) { straddleKeys++; straddleExcess += e.n - 1; }
    loopExamples.push({ n: e.n, name: e.name, epochs: e.epochs.size, kind: a.kind, type: a.type, session: a.session.slice(0, 8), sample: e.sample });
  }
  if (hit) loopAgents++;
}
// straddle measured over all repeats (>=2) too: work redone after a compaction
let redoneAfterCompact = 0, compactedAgents = 0;
for (const a of agents) { if (!a.compactions) continue; compactedAgents++; for (const e of a.tools.values()) if (e.epochs.size > 1 && !IGNORE_POLL.has(e.name)) redoneAfterCompact += e.n - 1; }
p(`tool calls in window files: ${toolCalls}`);
p(`${loopAgents} of ${agents.length} agent contexts have a call repeated >= 3 times; ${excess} excess calls (${excessNonPoll} excluding polling tools)`);
p(`by tool: ` + Object.entries(loopByTool).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => `${k} ${v}`).join(', '));
p(`>=3 repeats that straddle a compaction: ${straddleKeys} signatures, ${straddleExcess} excess calls`);
p(`any identical non-polling call repeated across a compaction boundary (>=2): ${redoneAfterCompact} calls in ${compactedAgents} compacted contexts`);
p('worst: ' + loopExamples.sort((a, b) => b.n - a.n).slice(0, 8).map(x => `${x.n}x ${x.name} [${x.kind}/${x.type} ${x.session}${x.epochs > 1 ? ' straddles' : ''}] ${x.sample.slice(0, 70)}`).join('\n       '));
out.loops = { loopAgents, agents: agents.length, excess, excessNonPoll, loopByTool, straddleKeys, straddleExcess, redoneAfterCompact, worst: loopExamples.slice(0, 40) };

p('\n== Agents with > 100 requests');
const subs = agents.filter(a => a.kind !== 'lead' && a.tot.req > 0);
const subW = subs.reduce((a, x) => a + x.tot.w, 0);
const big = subs.filter(a => a.tot.req > 100);
p(`sub+wf agents: ${subs.length}; > 100 requests: ${big.length} (${pct(big.length, subs.length)}) taking ${pct(big.reduce((a, x) => a + x.tot.w, 0), subW)} of sub+wf w`);
for (const k of ['sub', 'wf']) { const all = subs.filter(a => a.kind === k), b = all.filter(a => a.tot.req > 100); const tw = all.reduce((a, x) => a + x.tot.w, 0); p(`  ${k}: ${b.length}/${all.length} agents > 100 req take ${pct(b.reduce((a, x) => a + x.tot.w, 0), tw)} of ${k} w`); }
const leads = agents.filter(a => a.kind === 'lead' && a.tot.req > 0);
const bigLead = leads.filter(a => a.tot.req > 500);
p(`lead contexts > 500 requests: ${bigLead.length}/${leads.length} taking ${pct(bigLead.reduce((a, x) => a + x.tot.w, 0), byKind.lead.w)} of lead w`);
p('top: ' + [...big].sort((a, b) => b.tot.w - a.tot.w).slice(0, 8).map(a => `${a.type}/${Object.keys(a.models)[0]} ${a.tot.req}req ${fmt(a.tot.w)} rebuilds ${a.rebuilds} ${a.session.slice(0, 8)}`).join('; '));
const reqBuckets = [[1, 10], [11, 30], [31, 100], [101, 300], [301, 1e9]];
p('sub+wf request buckets (agents / share of w): ' + reqBuckets.map(([lo, hi]) => { const g = subs.filter(a => a.tot.req >= lo && a.tot.req <= hi); return `${lo}-${hi > 1e8 ? '+' : hi}: ${g.length} / ${pct(g.reduce((a, x) => a + x.tot.w, 0), subW)}`; }).join(', '));
out.bigAgents = { n: big.length, of: subs.length, top: big.sort((a, b) => b.tot.w - a.tot.w).slice(0, 30).map(a => ({ type: a.type, kind: a.kind, req: a.tot.req, w: a.tot.w, models: a.models, session: a.session, file: a.file })) };

p('\n== Cache rebuilds (non-first request, context > 50k, > 50% of it re-written)');
const rbW = agents.reduce((a, x) => a + x.rebuildW, 0), rbN = agents.reduce((a, x) => a + x.rebuilds, 0);
const rbK = k => agents.filter(a => a.kind === k).reduce((a, x) => a + x.rebuildW, 0);
p(`${rbN} rebuild requests, write cost ${fmt(rbW)} w = ${pct(rbW, TOTW)} of all w (lead ${pct(rbK('lead'), TOTW)}, sub ${pct(rbK('sub'), TOTW)}, wf ${pct(rbK('wf'), TOTW)})`);
p('rebuild write w by kind:gap-before-request: ' + Object.entries(rebuildGap).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${pct(v, TOTW)}`).join(', '));
out.rebuilds = { n: rbN, w: rbW, byGap: rebuildGap, samples: rebuildSamples };

p('\n== First-turn context per agent (preamble) by agent type');
const byType = {};
for (const a of agents) { if (a.firstCtx === null) continue; const k = `${a.kind}:${a.type}`; (byType[k] ??= []).push(a); }
const med = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
p('type                              agents  median_ctx  mean_ctx  median_firstWrite  preamble w total (first req)  share of type w');
const typeRows = Object.entries(byType).map(([k, xs]) => ({ k, n: xs.length, med: med(xs.map(x => x.firstCtx)), mean: xs.reduce((a, x) => a + x.firstCtx, 0) / xs.length, medCc: med(xs.map(x => x.firstCc)), pw: xs.reduce((a, x) => a + x.firstW, 0), tw: xs.reduce((a, x) => a + x.tot.w, 0) })).sort((a, b) => b.pw - a.pw);
for (const r of typeRows.slice(0, 18)) p(`${r.k.slice(0, 33).padEnd(33)} ${String(r.n).padStart(6)}  ${fmt(r.med).padStart(10)}  ${fmt(r.mean).padStart(8)}  ${fmt(r.medCc).padStart(17)}  ${fmt(r.pw).padStart(12)}  ${pct(r.pw, r.tw).padStart(8)}`);
const preW = typeRows.filter(r => !r.k.startsWith('lead')).reduce((a, r) => a + r.pw, 0);
p(`first-request cost of all sub+wf agents = ${pct(preW, subW)} of sub+wf w, ${pct(preW, TOTW)} of all w`);
out.firstTurn = typeRows;
p('preamble carried through every request (first-turn ctx x 0.1 x later requests + first write), by type:');
const carry = Object.entries(byType).map(([k, xs]) => ({ k, n: xs.length, req: xs.reduce((a, x) => a + x.tot.req, 0), cw: xs.reduce((a, x) => a + x.firstW + x.firstCtx * W.cr * Math.max(0, x.tot.req - 1), 0) })).sort((a, b) => b.cw - a.cw);
for (const r of carry.slice(0, 8)) p(`  ${r.k.padEnd(28)} agents ${String(r.n).padStart(5)} req ${String(r.req).padStart(7)} preamble carry ${fmt(r.cw).padStart(7)} = ${pct(r.cw, TOTW)} of all w`);
out.preambleCarry = carry;
p('\n== Context size per request (w share by kind:bucket, avg ctx)');
for (const [k, o] of Object.entries(ctxBuckets).sort()) p(`  ${k.padEnd(16)} req ${String(o.req).padStart(7)}  avg ctx ${fmt(o.ctx / o.req).padStart(6)}  w ${pct(o.w, TOTW).padStart(6)}`);
for (const k of ['lead', 'sub', 'wf']) { const t = byKind[k]; p(`  ${k} avg ctx per request ${fmt((t.in + t.cr + t.c5 + t.c1) / t.req)}; avg w per request ${fmt(t.w / t.req)}`); }
p('lead avg ctx by day: ' + Object.keys(leadCtxDay).sort().map(d => `${d.slice(5)} ${fmt(leadCtxDay[d].ctx / leadCtxDay[d].req)}`).join(', '));
out.ctxBuckets = ctxBuckets;
p('\n== Tool results carried in context (est. tokens x later requests x 0.1 + one write; ~4 chars/token, 1600/image)');
const rc = Object.entries(resultCarry).sort((a, b) => b[1].w - a[1].w);
const rcTot = rc.reduce((a, [, o]) => a + o.w, 0);
p(`all tool results: est. ${fmt(rcTot)} w = ${pct(rcTot, TOTW)} of all w`);
for (const [k, o] of rc.slice(0, 14)) p(`  ${k.slice(0, 40).padEnd(40)} calls ${String(o.n).padStart(7)}  avg ${fmt(o.tok / o.n).padStart(5)} tok  carry ${fmt(o.w).padStart(7)} = ${pct(o.w, TOTW)}`);
out.resultCarry = resultCarry; out.leadCtxDay = leadCtxDay;

fs.writeFileSync(OUT, JSON.stringify(out, (k, v) => v instanceof Set ? [...v] : v instanceof Map ? undefined : v, 1));
console.log(L.join('\n'));
console.log(`\nJSON: ${OUT}`);
