import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const statusline = path.join(root, 'claude-home/nebi/statusline.mjs');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-statusline-')));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

const OWN = 'own-0000';
const MIN = 60_000;
const BOLD = (name) => `\x1b[1m${name}\x1b[0m`;
const A = BOLD('A');
const WARM = '\x1b[32m';
const SOON = '\x1b[1;33m';
const COLD = '\x1b[2m';
const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, '');
// An SGR code that sets a background colour (40-47, 100-107), alone or among other params.
const BACKGROUND = /\x1b\[(?:[0-9]+;)*(?:4[0-7]|10[0-7])(?:;[0-9]+)*m/;

let count = 0;
// A fresh home with an empty beacon folder.
function home() {
  const dir = path.join(temp, `h${count++}`);
  fs.mkdirSync(path.join(dir, '.claude', 'nebi', 'beacons'), { recursive: true });
  return dir;
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

function beacon(dir, id, fields) {
  write(path.join(dir, '.claude/nebi/beacons', `${id}.json`), { version: 2, writer: 'mod', sessionId: id, ...fields });
}

function hold(dir, id, fields) {
  write(path.join(dir, '.claude/nebi/beacons', `${id}.hold.json`), { version: 1, sessionId: id, ...fields });
}

function run(homeDir, payload, { env = {}, script = statusline } = {}) {
  const base = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
  delete base.CLAUDE_CONFIG_DIR;
  // A folder outside any repo, so no branch shows unless a test passes current_dir.
  const result = spawnSync(process.execPath, [script], {
    input: typeof payload === 'string' ? payload : JSON.stringify({ session_id: OWN, ...payload }),
    encoding: 'utf8',
    cwd: temp,
    env: { ...base, ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function gitRepo(name, branch) {
  const dir = path.join(temp, name);
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir });
  git('init', '-q');
  git('checkout', '-q', '-b', branch);
  git('commit', '-q', '--allow-empty', '-m', 'x');
  return dir;
}

test('the own segments read short: account, model, ctx, effort, branch last; no limits, no Chrome', () => {
  const repo = gitRepo('plain-repo', 'feat/statusline');
  const out = run(home(), {
    model: { display_name: 'Opus 5.5 (1M context)' },
    context_window: { used_percentage: 45.4, context_window_size: 1_000_000 },
    effort: { level: 'xhigh' },
    rate_limits: { five_hour: { used_percentage: 58.2 }, seven_day: { used_percentage: 31.6 } },
    workspace: { current_dir: repo },
  });
  assert.equal(plain(out), 'A · Opus 5.5 · ctx 45% · xhigh · ⎇ feat/statusline');
  assert.ok(out.startsWith(`${A} · `), JSON.stringify(out));
  assert.doesNotMatch(plain(out), /1M|eff:|\||5h|wk|week|used|Chrome|Main/);
});

test('nothing leads the line when no other session waits, and done sessions stay quiet', () => {
  const dir = home();
  const now = Date.now();
  beacon(dir, 'busy', { cwd: '/w/busy', kind: 'working', updatedAt: now, heartbeatAt: now });
  beacon(dir, 'finished', { cwd: '/w/finished', kind: 'done', updatedAt: now - MIN, heartbeatAt: now });
  const out = run(dir, { model: { display_name: 'Opus 5.5' } });
  assert.match(plain(out), /^A · Opus 5\.5$/);
});

test('one session needing Nebi leads as plain "1 waiting": no name, no wait, no background', () => {
  const dir = home();
  const now = Date.now();
  beacon(dir, 'n1', { cwd: '/w/cnlsneakers', kind: 'need', askedAt: now - 12 * MIN, updatedAt: now, heartbeatAt: now });
  session(dir, '.claude-max2', 'n1', { name: 'rs-growth', nameSource: 'user' });
  const out = run(dir, { model: { display_name: 'Opus 5.5' } });
  assert.equal(out, `1 waiting · ${A} · Opus 5.5`);
  assert.doesNotMatch(out, BACKGROUND);
});

test('three sessions needing Nebi read "3 waiting", whatever writer or version made the beacon', () => {
  const dir = home();
  const now = Date.now();
  beacon(dir, 'n1', { cwd: '/w/cnlsneakers', kind: 'need', askedAt: now - 12 * MIN, updatedAt: now, heartbeatAt: now });
  // v1 file: no writer field, counts as a mod file.
  write(path.join(dir, '.claude/nebi/beacons/n2.json'), { version: 1, sessionId: 'n2', cwd: '/w/ecom', kind: 'need', updatedAt: now - 5 * MIN, heartbeatAt: now });
  beacon(dir, 'n3', { writer: 'hook', cwd: '/w/hooked', kind: 'need', updatedAt: now - 60 * MIN });
  beacon(dir, 'w1', { cwd: '/w/working', kind: 'working', updatedAt: now, heartbeatAt: now });
  beacon(dir, 'd1', { cwd: '/w/finished', kind: 'done', updatedAt: now - MIN, heartbeatAt: now });
  const out = run(dir, { model: { display_name: 'Opus 5.5' } });
  assert.equal(out.split(' · ')[0], '3 waiting');
  assert.equal(out, `3 waiting · ${A} · Opus 5.5`);
  assert.doesNotMatch(out, BACKGROUND);
  assert.doesNotMatch(plain(out), /cnlsneakers|ecom|hooked|finished|\d+[smh]\b|\+/);
});

test('stale, garbled, mislabeled and own beacons are not counted', () => {
  const dir = home();
  const now = Date.now();
  beacon(dir, OWN, { cwd: '/w/me', kind: 'need', askedAt: now, updatedAt: now, heartbeatAt: now });
  beacon(dir, 'stale-mod', { cwd: '/w/stalemod', kind: 'need', updatedAt: now, heartbeatAt: now - 2 * MIN });
  beacon(dir, 'stale-hook', { writer: 'hook', cwd: '/w/stalehook', kind: 'need', updatedAt: now - 13 * 60 * MIN });
  beacon(dir, 'no-writer', { writer: 'other', cwd: '/w/nowriter', kind: 'need', updatedAt: now, heartbeatAt: now });
  write(path.join(dir, '.claude/nebi/beacons/garbled.json'), '{"version":2,');
  write(path.join(dir, '.claude/nebi/beacons/renamed.json'), { version: 2, writer: 'mod', sessionId: 'other', cwd: '/w/renamed', kind: 'need', heartbeatAt: now });
  write(path.join(dir, '.claude/nebi/beacons/v3.json'), { version: 3, writer: 'mod', sessionId: 'v3', cwd: '/w/v3', kind: 'need', heartbeatAt: now });
  hold(dir, 'old-hold', { cwd: '/w/oldhold', heldAt: now - 16 * MIN });
  hold(dir, OWN, { cwd: '/w/me', heldAt: now });
  assert.match(plain(run(dir, { model: { display_name: 'Opus 5.5' } })), /^A · Opus 5\.5$/);
  // One live peer beside them all counts alone.
  beacon(dir, 'live', { cwd: '/w/live', kind: 'need', askedAt: now, updatedAt: now, heartbeatAt: now });
  assert.equal(run(dir, { model: { display_name: 'Opus 5.5' } }), `1 waiting · ${A} · Opus 5.5`);
});

test('a hold file counts its session as waiting, once even beside a need beacon', () => {
  const dir = home();
  const now = Date.now();
  beacon(dir, 'h1', { cwd: '/w/held', kind: 'working', updatedAt: now - 30 * MIN, heartbeatAt: now });
  hold(dir, 'h1', { cwd: '/w/held', heldAt: now - 4 * MIN });
  hold(dir, 'h2', { cwd: '/w/holdonly', heldAt: now - 2 * MIN });
  beacon(dir, 'h3', { cwd: '/w/both', kind: 'need', askedAt: now - MIN, updatedAt: now, heartbeatAt: now });
  hold(dir, 'h3', { cwd: '/w/both', heldAt: now - MIN });
  assert.equal(run(dir, { model: { display_name: 'Opus 5.5' } }), `3 waiting · ${A} · Opus 5.5`);
});

// One <config>/sessions/<pid>.json, shaped like Claude Code's per-process registry file.
let pid = 1000;
function session(dir, account, id, fields = {}) {
  const n = pid++;
  write(path.join(dir, account, 'sessions', `${n}.json`), { pid: n, sessionId: id, cwd: '/w', kind: 'interactive', ...fields });
}

test('account b comes from CLAUDE_CONFIG_DIR, or from its session registry when the env is missing', () => {
  const dir = home();
  assert.equal(plain(run(dir, {}, { env: { CLAUDE_CONFIG_DIR: path.join(dir, '.claude-max2') } })), 'B');
  assert.equal(plain(run(dir, {})), 'A');
  write(path.join(dir, '.claude-max2/sessions/4242.json'), { pid: 4242, sessionId: OWN, cwd: '/w' });
  write(path.join(dir, '.claude-max2/sessions/4343.json'), '{garbled');
  assert.equal(plain(run(dir, {})), 'B');
  assert.equal(plain(run(dir, { session_id: 'someone-else' })), 'A');
  // A sessions path that is a file, not a folder, is no registry at all.
  const odd = home();
  write(path.join(odd, '.claude-max2/sessions'), 'not a folder');
  assert.equal(plain(run(odd, {})), 'A');
});

// The launcher's private account list: one config folder and one name per account.
function accounts(dir) {
  write(path.join(dir, '.agents/nebi/accounts.json'), { version: 1, accounts: {
    a: { label: 'Nebi', configDir: null }, b: { label: 'Omer', configDir: '~/.claude-max2' },
    c: { label: 'Team', configDir: '~/.claude-team' }, d: { label: 'Team 2', configDir: '~/.claude-team2' },
  } });
}

test('every account in the launcher list shows by name, from the env or its session registry', () => {
  const dir = home();
  accounts(dir);
  const on = (folder, payload = {}) => plain(run(dir, payload, { env: folder ? { CLAUDE_CONFIG_DIR: folder } : {} }));
  assert.equal(on(null), 'Nebi');
  assert.equal(on(path.join(dir, '.claude-max2')), 'Omer');
  // ".claude-team" never reads as Team 2.
  assert.equal(on(path.join(dir, '.claude-team')), 'Team');
  assert.equal(on(`${path.join(dir, '.claude-team2')}/`), 'Team 2');
  assert.equal(run(dir, {}, { env: { CLAUDE_CONFIG_DIR: path.join(dir, '.claude-team2') } }), BOLD('Team 2'));
  write(path.join(dir, '.claude-team2/sessions/5151.json'), { pid: 5151, sessionId: OWN, cwd: '/w' });
  assert.equal(on(null), 'Team 2');
  // A folder no list names still says which one it is.
  assert.equal(on(path.join(dir, '.claude-lab')), 'lab');
});

test('a project whose Chrome is paired with another account shows no alarm', () => {
  const dir = home();
  accounts(dir);
  const repo = gitRepo('rapid-repo', 'main');
  write(path.join(repo, '.claude/browser.json'), {
    version: 1, label: 'RapidSneakers Chrome', chromeProfile: 'Profile 3',
    deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', claudeAccount: 'b',
  });
  const other = run(dir, { workspace: { current_dir: repo } }, { env: { CLAUDE_CONFIG_DIR: path.join(dir, '.claude-team2') } });
  assert.equal(other, `${BOLD('Team 2')} · ⎇ main`);
  assert.doesNotMatch(other, BACKGROUND);
  const paired = run(dir, { workspace: { current_dir: repo } }, { env: { CLAUDE_CONFIG_DIR: path.join(dir, '.claude-max2') } });
  assert.equal(plain(paired), 'Omer · ⎇ main');
});

test('it never throws: blank stdin, junk payloads, a copy run alone', () => {
  const dir = home();
  assert.equal(plain(run(dir, '')), 'A');
  assert.equal(plain(run(dir, 'not json')), 'A');
  assert.equal(plain(run(dir, JSON.stringify({ model: 7, context_window: { used_percentage: 'x' }, rate_limits: null, workspace: { current_dir: '/does/not/exist' } }))), 'A');
  const lone = path.join(temp, 'lone');
  fs.mkdirSync(lone, { recursive: true });
  fs.copyFileSync(statusline, path.join(lone, 'statusline.mjs'));
  assert.equal(run(dir, { model: { display_name: 'Opus 5.5' } }, { script: path.join(lone, 'statusline.mjs') }), `${A} · Opus 5.5`);
});

// A transcript fixture: entries become JSON lines, strings stay as written.
function transcript(...entries) {
  const file = path.join(temp, 'transcripts', `t${count++}.jsonl`);
  write(file, `${entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n')}\n`);
  return file;
}

const ago = (ms) => new Date(Date.now() - ms).toISOString();
const asked = (ms) => ({ type: 'user', timestamp: ago(ms), message: { role: 'user', content: 'go on' } });

// One API response `ms` back, shaped like a real transcript entry; `wrote` names the tier it cached.
function reply(ms, wrote = {}) {
  const h1 = wrote.h1 ?? 0;
  const m5 = wrote.m5 ?? 0;
  return {
    type: 'assistant', isSidechain: false, timestamp: ago(ms),
    message: {
      model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: 2, cache_creation_input_tokens: h1 + m5, cache_read_input_tokens: 90_000, output_tokens: 40,
        cache_creation: { ephemeral_1h_input_tokens: h1, ephemeral_5m_input_tokens: m5 },
      },
    },
  };
}

// Margins keep each expected minute stable while the statusline process starts.
const HALF = 30_000;

test('the cache meter follows ctx: green while 10+ minutes of a 1h cache are left', () => {
  const dir = home();
  const file = transcript(asked(14 * MIN), reply(13 * MIN - HALF, { h1: 1579 }));
  const out = run(dir, {
    model: { display_name: 'Opus 5.5' }, context_window: { used_percentage: 45.4 }, effort: { level: 'xhigh' }, transcript_path: file,
  });
  assert.equal(plain(out), 'A · Opus 5.5 · ctx 45% · cache 47m · xhigh');
  assert.ok(out.includes(`${WARM}cache 47m\x1b[0m`), JSON.stringify(out));
  assert.equal(run(dir, { transcript_path: transcript(reply(50 * MIN - HALF, { h1: 9 })) }), `${A} · ${WARM}cache 10m\x1b[0m`);
  // No entry in the tail wrote cache: a pure read still restarts the clock, on the 1h default.
  assert.equal(plain(run(dir, { transcript_path: transcript(reply(20 * MIN - HALF)) })), 'A · cache 40m');
});

test('a 5m cache counts down from the last response, a pure read keeping the newest tier', () => {
  const file = transcript(reply(30 * MIN, { h1: 4000 }), reply(4 * MIN, { m5: 800 }), asked(2 * MIN), reply(2 * MIN - HALF));
  assert.equal(run(home(), { transcript_path: file }), `${A} · ${SOON}cache 3m\x1b[0m`);
});

test('under 10 minutes left the meter turns yellow, and seconds show in the last minute', () => {
  const dir = home();
  assert.equal(run(dir, { transcript_path: transcript(reply(52 * MIN - HALF, { h1: 500 })) }), `${A} · ${SOON}cache 8m\x1b[0m`);
  assert.match(run(dir, { transcript_path: transcript(reply(5 * MIN - 20_000, { m5: 500 })) }), /^\x1b\[1mA\x1b\[0m · \x1b\[1;33mcache 1\ds\x1b\[0m$/);
});

test('an expired cache reads dim "cache cold", with no hit rate', () => {
  const dir = home();
  const rebuilt = { context_window: { current_usage: { input_tokens: 5, cache_creation_input_tokens: 90_000, cache_read_input_tokens: 0, output_tokens: 9 } } };
  assert.equal(run(dir, { ...rebuilt, transcript_path: transcript(reply(61 * MIN, { h1: 500 })) }), `${A} · ${COLD}cache cold\x1b[0m`);
  assert.equal(run(dir, { transcript_path: transcript(reply(10 * MIN, { h1: 500 }), reply(6 * MIN, { m5: 500 })) }), `${A} · ${COLD}cache cold\x1b[0m`);
});

test('before the first API response the meter is absent', () => {
  const dir = home();
  const system = { type: 'system', subtype: 'turn_duration', timestamp: ago(0) };
  assert.equal(plain(run(dir, { model: { display_name: 'Opus 5.5' }, transcript_path: transcript(asked(MIN), system) })), 'A · Opus 5.5');
  assert.equal(plain(run(dir, { transcript_path: transcript() })), 'A');
});

test('a missing or unreadable transcript drops the meter, never the line', () => {
  const dir = home();
  for (const transcriptPath of [path.join(temp, 'gone.jsonl'), temp, 7, '', null]) {
    assert.equal(plain(run(dir, { model: { display_name: 'Opus 5.5' }, transcript_path: transcriptPath })), 'A · Opus 5.5');
  }
});

test('the last request\'s hit rate shows only under 80%', () => {
  const dir = home();
  const file = transcript(reply(13 * MIN - HALF, { h1: 1579 }));
  const usage = (input_tokens, cache_creation_input_tokens, cache_read_input_tokens) =>
    ({ transcript_path: file, context_window: { current_usage: { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens: 300 } } });
  assert.equal(run(dir, usage(500, 87_500, 12_000)), `${A} · ${WARM}cache 47m · 12% hit\x1b[0m`);
  assert.equal(plain(run(dir, usage(5, 90_000, 0))), 'A · cache 47m · 0% hit');
  assert.equal(plain(run(dir, usage(2, 1579, 298_317))), 'A · cache 47m');
  assert.equal(plain(run(dir, usage(0, 20_000, 80_000))), 'A · cache 47m');
  assert.equal(plain(run(dir, { transcript_path: file, context_window: { current_usage: null } })), 'A · cache 47m');
});

test('garbled, synthetic, sidechain and cut-off lines are skipped; only the tail is read', () => {
  const dir = home();
  const synthetic = { ...reply(10_000), message: { model: '<synthetic>', role: 'assistant', content: [], usage: { input_tokens: 0, output_tokens: 0 } } };
  const file = transcript(
    'not json', reply(13 * MIN - HALF, { h1: 1579 }), '', 'null', '[1,2]', '{"type":"assistant",',
    { ...reply(MIN, { m5: 700 }), isSidechain: true }, synthetic, { ...reply(0), timestamp: 'not a date' },
    asked(10_000), '{"type":"assistant","timestamp":"',
  );
  assert.equal(run(dir, { transcript_path: file }), `${A} · ${WARM}cache 47m\x1b[0m`);
  // A 5m write before 300 KB of tool output lies outside the tail, so the clock uses the 1h default.
  const big = { type: 'user', timestamp: ago(5 * MIN), message: { role: 'user', content: 'x'.repeat(300 * 1024) } };
  const long = transcript(reply(10 * MIN, { m5: 800 }), big, reply(4 * MIN - HALF));
  assert.equal(plain(run(dir, { transcript_path: long })), 'A · cache 56m');
});

// --- direct waitingPeers() probes: a fixed clock pins the exact staleness edges ---
import { pathToFileURL } from 'node:url';

// Import the module with a patched homedir and process.exit (hooks.test.mjs pattern),
// then call the exported waitingPeers(home, ownId, now) with an explicit now.
function waitingPeersDirect(homeDir, ownId, now) {
  const target = pathToFileURL(statusline).href;
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(homeDir)};`,
    'syncBuiltinESMExports();',
    'process.exit = (code = 0) => { process.exitCode = code; };',
    `const mod = await import(${JSON.stringify(target)});`,
    `process.stderr.write(JSON.stringify([...mod.waitingPeers(${JSON.stringify(homeDir)}, ${JSON.stringify(ownId)}, ${JSON.stringify(now)})]));`,
  ].join('\n');
  const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
  delete env.CLAUDE_CONFIG_DIR;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    input: '{}', encoding: 'utf8', cwd: temp, env,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stderr);
}

test('waitingPeers at the exact staleness edges: mod 90s, hook 12h, hold 15m live; 1 ms over all stale', () => {
  const dir = home();
  const now = 1_800_000_000_000; // fixed clock: no race with the child's Date.now()
  const file = (name, data) => write(path.join(dir, '.claude/nebi/beacons', name), data);
  file('edge-mod.json', { version: 2, writer: 'mod', sessionId: 'edge-mod', kind: 'need', heartbeatAt: now - 90_000 });
  file('over-mod.json', { version: 2, writer: 'mod', sessionId: 'over-mod', kind: 'need', heartbeatAt: now - 90_001 });
  file('edge-hook.json', { version: 2, writer: 'hook', sessionId: 'edge-hook', kind: 'need', updatedAt: now - 12 * 3_600_000 });
  file('over-hook.json', { version: 2, writer: 'hook', sessionId: 'over-hook', kind: 'need', updatedAt: now - 12 * 3_600_000 - 1 });
  // a v1 file counts as a mod file: heartbeatAt is required, updatedAt alone is not enough
  file('v1-no-heartbeat.json', { version: 1, sessionId: 'v1-no-heartbeat', kind: 'need', updatedAt: now });
  // a hook file requires updatedAt; heartbeatAt alone does not make it live
  file('hook-no-updated.json', { version: 2, writer: 'hook', sessionId: 'hook-no-updated', kind: 'need', heartbeatAt: now });
  file('edge-hold.hold.json', { version: 1, sessionId: 'edge-hold', heldAt: now - 15 * 60_000 });
  file('over-hold.hold.json', { version: 1, sessionId: 'over-hold', heldAt: now - 15 * 60_000 - 1 });
  // holds are v1-only: a version 2 hold never counts
  file('v2-hold.hold.json', { version: 2, sessionId: 'v2-hold', heldAt: now });
  // the own session never waits on itself
  file(`${OWN}.json`, { version: 2, writer: 'mod', sessionId: OWN, kind: 'need', heartbeatAt: now });
  file(`${OWN}.hold.json`, { version: 1, sessionId: OWN, heldAt: now });
  assert.deepEqual(waitingPeersDirect(dir, OWN, now).sort(), ['edge-hold', 'edge-hook', 'edge-mod']);
  // a clock far past every heartbeat: nothing waits at all
  assert.deepEqual(waitingPeersDirect(dir, OWN, now + 365 * 24 * 3_600_000), []);
});

test('waitingPeers skips empty ids, non-json names, oversized files and id mismatches; a missing folder is empty', () => {
  const dir = home();
  const now = 1_800_000_000_000;
  const beacons = path.join(dir, '.claude/nebi/beacons');
  write(path.join(beacons, '.json'), { version: 2, writer: 'mod', sessionId: '', kind: 'need', heartbeatAt: now });
  write(path.join(beacons, '.hold.json'), { version: 1, sessionId: '', heldAt: now });
  write(path.join(beacons, 'notes.txt'), 'kind: need');
  // over the 64 KB read cap: ignored like a garbled file
  write(path.join(beacons, 'big.json'), { version: 2, writer: 'mod', sessionId: 'big', kind: 'need', heartbeatAt: now, pad: 'x'.repeat(70 * 1024) });
  write(path.join(beacons, 'mismatch.json'), { version: 2, writer: 'mod', sessionId: 'someone-else', kind: 'need', heartbeatAt: now });
  write(path.join(beacons, 'live.json'), { version: 2, writer: 'mod', sessionId: 'live', kind: 'need', heartbeatAt: now });
  assert.deepEqual(waitingPeersDirect(dir, OWN, now), ['live']);
  // no beacon folder at all
  const bare = path.join(temp, `h${count++}`);
  fs.mkdirSync(bare, { recursive: true });
  assert.deepEqual(waitingPeersDirect(bare, OWN, now), []);
  // the beacon path is a file, not a folder
  const asFile = path.join(temp, `h${count++}`);
  write(path.join(asFile, '.claude/nebi/beacons'), 'not a folder');
  assert.deepEqual(waitingPeersDirect(asFile, OWN, now), []);
});

test('a missing beacon folder, or one that is a file, still renders the line with exit 0', () => {
  const bare = path.join(temp, `h${count++}`);
  fs.mkdirSync(bare, { recursive: true });
  assert.equal(plain(run(bare, { model: { display_name: 'Opus 5.5' } })), 'A · Opus 5.5');
  const asFile = path.join(temp, `h${count++}`);
  write(path.join(asFile, '.claude/nebi/beacons'), 'not a folder');
  assert.equal(plain(run(asFile, { model: { display_name: 'Opus 5.5' } })), 'A · Opus 5.5');
});

test('a beacon file over 64 KB is ignored, a normal one beside it still counts', () => {
  const dir = home();
  const now = Date.now();
  beacon(dir, 'big', { cwd: '/w/big', kind: 'need', updatedAt: now, heartbeatAt: now, pad: 'x'.repeat(70 * 1024) });
  beacon(dir, 'ok', { cwd: '/w/ok', kind: 'need', updatedAt: now, heartbeatAt: now });
  assert.equal(run(dir, {}), `1 waiting · ${A}`);
});

test('a hostile account label is sanitized: SGR/OSC/control stripped, truncated at 24 points, no background', () => {
  const dir = home();
  write(path.join(dir, '.agents/nebi/accounts.json'), { version: 1, accounts: {
    a: { label: '\x1b[41;1mRed\x1b[0mButton\u200D\u0001\x1b]8;;https://evil.example\x07link\x1b]8;;\x07', configDir: null },
    b: { label: 'b'.repeat(30), configDir: '~/.claude-max2' },
    c: { label: 'c'.repeat(24), configDir: '~/.claude-c' },
    d: { label: 42, configDir: '~/.claude-d' },
    e: 'not an object',
  } });
  const out = run(dir, {});
  assert.equal(out, BOLD('RedButtonlink'), JSON.stringify(out));
  assert.doesNotMatch(out, BACKGROUND);
  assert.doesNotMatch(out, /evil\.example/);
  const on = (folder) => run(dir, {}, { env: { CLAUDE_CONFIG_DIR: folder } });
  // 30 code points truncate to 23 plus the ellipsis; exactly 24 stay whole
  assert.equal(on(path.join(dir, '.claude-max2')), BOLD('b'.repeat(23) + '…'));
  assert.equal(on(path.join(dir, '.claude-c')), BOLD('c'.repeat(24)));
  // a non-string label falls back to the id uppercased
  assert.equal(plain(on(path.join(dir, '.claude-d'))), 'D');
  // a non-object entry is skipped; the folder name still says which one it is
  assert.equal(plain(on(path.join(dir, '.claude-e'))), 'e');
});

test('an accounts list over 64 KB falls back to the four built-ins', () => {
  const dir = home();
  write(path.join(dir, '.agents/nebi/accounts.json'), JSON.stringify({ accounts: { a: { label: 'Real' } }, pad: 'x'.repeat(70 * 1024) }));
  assert.equal(plain(run(dir, {})), 'A');
  assert.equal(plain(run(dir, {}, { env: { CLAUDE_CONFIG_DIR: '~/.claude-max2' } })), 'B');
  assert.equal(plain(run(dir, {}, { env: { CLAUDE_CONFIG_DIR: '~/.claude-team' } })), 'C');
  assert.equal(plain(run(dir, {}, { env: { CLAUDE_CONFIG_DIR: '~/.claude-team2' } })), 'D');
});

test('ctx colour thresholds: green under 55, yellow 55-74, red from 75, after rounding', () => {
  const dir = home();
  const ctx = (p) => run(dir, { context_window: { used_percentage: p } });
  assert.equal(ctx(54), `${A} · \x1b[32mctx 54%\x1b[0m`);
  assert.equal(ctx(54.5), `${A} · \x1b[33mctx 55%\x1b[0m`); // rounds up into yellow
  assert.equal(ctx(55), `${A} · \x1b[33mctx 55%\x1b[0m`);
  assert.equal(ctx(74), `${A} · \x1b[33mctx 74%\x1b[0m`);
  assert.equal(ctx(75), `${A} · \x1b[31mctx 75%\x1b[0m`);
  assert.equal(ctx(100), `${A} · \x1b[31mctx 100%\x1b[0m`);
});

test('the branch also reads from cwd, and survives a non-string dir, a git-less PATH and a detached HEAD', () => {
  const dir = home();
  const repo = gitRepo('cwd-repo', 'trunk');
  assert.equal(plain(run(dir, { cwd: repo })), 'A · ⎇ trunk');
  // a non-string current_dir: the git step fails silently, the line is intact
  assert.equal(plain(run(dir, { workspace: { current_dir: 7 } })), 'A');
  // git missing from PATH: same, still exit 0
  const out = run(dir, { workspace: { current_dir: repo } }, { env: { PATH: path.join(temp, 'no-such-bin') } });
  assert.equal(plain(out), 'A');
  // a detached HEAD reports plainly as HEAD
  const det = gitRepo('detached-repo', 'main');
  spawnSync('git', ['checkout', '-q', '--detach'], { cwd: det });
  assert.equal(plain(run(dir, { workspace: { current_dir: det } })), 'A · ⎇ HEAD');
});

test('CLAUDE_CONFIG_DIR accepts a ~ prefix, and an unnamed .claude folder shows no account segment', () => {
  const dir = home();
  assert.equal(plain(run(dir, {}, { env: { CLAUDE_CONFIG_DIR: '~/.claude-max2' } })), 'B');
  write(path.join(dir, '.agents/nebi/accounts.json'), { version: 1, accounts: { b: { label: 'Bee', configDir: '~/.claude-max2' } } });
  assert.equal(plain(run(dir, { model: { display_name: 'Opus 5.5' } }, { env: { CLAUDE_CONFIG_DIR: path.join(dir, '.claude') } })), 'Opus 5.5');
});

test('spawned alone with no stdin at all: still exit 0 and the plain account', () => {
  const dir = home();
  const env = { ...process.env, HOME: dir, USERPROFILE: dir };
  delete env.CLAUDE_CONFIG_DIR;
  for (const options of [{}, { stdio: ['ignore', 'pipe', 'pipe'] }]) {
    const result = spawnSync(process.execPath, [statusline], { encoding: 'utf8', cwd: temp, env, ...options });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(plain(result.stdout), 'A');
  }
});

// The nebi-keepwarm mod's file for a session (mods/CONTRACT.md, "Keepwarm files").
function keepwarmFile(dir, id, fields) {
  write(path.join(dir, '.claude/nebi/keepwarm', `${id}.json`), { version: 1, sessionId: id, pings: 1, maxPings: 4, updatedAt: Date.now(), ...fields });
}

test('a keepwarm ping restarts the cache clock and ↻ says another will come', () => {
  const dir = home();
  // The last real response is 70 minutes old, but a ping renewed the cache 13 minutes ago.
  const file = transcript(reply(70 * MIN, { h1: 500 }));
  keepwarmFile(dir, OWN, { warmAt: Date.now() - 13 * MIN + HALF, armed: true });
  assert.equal(run(dir, { transcript_path: file }), `${A} · ${WARM}cache 47m ↻\x1b[0m`);
  // Spent: no ↻; a file for another session, a future warmAt or junk changes nothing.
  keepwarmFile(dir, OWN, { warmAt: Date.now() - 13 * MIN + HALF, armed: false });
  assert.equal(plain(run(dir, { transcript_path: file })), 'A · cache 47m');
  keepwarmFile(dir, OWN, { sessionId: 'someone-else', warmAt: Date.now(), armed: true });
  assert.equal(plain(run(dir, { transcript_path: file })), 'A · cache cold');
  keepwarmFile(dir, OWN, { warmAt: Date.now() + 30 * MIN, armed: true });
  assert.equal(plain(run(dir, { transcript_path: file })), 'A · cache cold');
  write(path.join(dir, '.claude/nebi/keepwarm', `${OWN}.json`), '{"version": 1, "sessi');
  assert.equal(plain(run(dir, { transcript_path: file })), 'A · cache cold');
});

test('live sub-agents show next to the main cache clock, which they do not renew', () => {
  const dir = home();
  const file = transcript(reply(20 * MIN - HALF, { h1: 500 }));
  const agents = path.join(file.replace(/\.jsonl$/, ''), 'subagents');
  write(path.join(agents, 'agent-a1.jsonl'), '{}\n');
  write(path.join(agents, 'agent-a2.jsonl'), '{}\n');
  write(path.join(agents, 'agent-old.jsonl'), '{}\n');
  const old = (Date.now() - 10 * MIN) / 1000;
  fs.utimesSync(path.join(agents, 'agent-old.jsonl'), old, old);
  assert.equal(plain(run(dir, { transcript_path: file })), 'A · cache 40m · 2 agents');
  fs.utimesSync(path.join(agents, 'agent-a2.jsonl'), old, old);
  assert.equal(plain(run(dir, { transcript_path: file })), 'A · cache 40m · 1 agent');
});
