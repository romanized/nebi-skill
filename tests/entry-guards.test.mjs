import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Node builds import.meta.url with fs.realpathSync, so an entry guard must realpath
// argv[1] too: reached through a symlinked ~/.claude the script still is the real file,
// and without that the guard silently exits 0 doing nothing (hooks-14).
const root = fileURLToPath(new URL('../', import.meta.url));
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-entry-')));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

const SCRIPTS = [
  'claude-home/hooks/kill-guard.mjs',
  'claude-home/hooks/feedback-capture.mjs',
  'claude-home/nebi/skill-usage.mjs',
  'claude-home/nebi/upstreams.mjs',
  'claude-home/nebi/run-trigger-evals.mjs',
];

let links = null;
try {
  links = Object.fromEntries(SCRIPTS.map((rel) => [path.basename(rel), path.join(temp, path.basename(rel))]));
  for (const [name, link] of Object.entries(links)) fs.symlinkSync(path.join(root, SCRIPTS.find((s) => s.endsWith(name))), link);
} catch {
  links = null; // symlinks need privileges on some platforms
}

test('every entry guard fires when its script is reached through a symlink (hooks-14)', { skip: links ? false : 'symlinks unavailable on this platform' }, () => {
  const home = path.join(temp, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, NEBI_UPSTREAM_CACHE: path.join(temp, 'cache') };
  const run = (script, args, opts = {}) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', ...opts });

  const denied = run(links['kill-guard.mjs'], [], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'pkill -f cat' } }), env });
  assert.equal(denied.status, 0, denied.stderr);
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny');

  const captured = run(links['feedback-capture.mjs'], [], {
    input: JSON.stringify({ session_id: 's1', cwd: '/work/shop', prompt: "that's not what I asked" }),
    env: { ...env, NEBI_FEEDBACK_CAPTURE: '' },
  });
  assert.equal(captured.status, 0, captured.stderr);
  const inbox = path.join(home, '.agents/nebi/feedback/inbox.jsonl');
  assert.ok(fs.existsSync(inbox), 'feedback-capture ran through the symlink');
  assert.equal(JSON.parse(fs.readFileSync(inbox, 'utf8').trim()).kind, 'complaint');

  const usage = run(links['skill-usage.mjs'], [], { env });
  assert.equal(usage.status, 0, usage.stderr);
  assert.match(usage.stdout, /Sessions that loaded each skill/);

  const register = path.join(temp, 'register.json');
  fs.writeFileSync(register, '{"sources":[]}');
  const upstreams = run(links['upstreams.mjs'], ['--register', register, '--offline', '--json'], { env });
  assert.equal(upstreams.status, 0, upstreams.stderr);
  assert.deepEqual(JSON.parse(upstreams.stdout).results, []);

  const list = run(links['run-trigger-evals.mjs'], ['--list'], { cwd: root, env });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /skills/);
});
