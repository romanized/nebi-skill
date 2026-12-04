import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parkCandidates, registerDate, routeMention } from '../claude-home/nebi/upstreams.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-12-04T12:00:00Z');
const OLD = NOW - 200 * 86400000;

const register = {
  sources: [
    { name: 'acme/skills', repo: 'acme/skills', decision: 'installed 2026-03-01; 2026-04-10 update sweep.',
      skills: [{ name: 'old-tool' }, { name: 'routed-tool' }, { name: 'handoff-tool' }, { name: 'used-tool' }, { name: 'linked-tool' }, { name: 'claude-routed' }] },
    { name: 'fresh/skill', repo: 'fresh/skill', decision: 'named 2026-03-01, installed 2026-11-25.', skills: [{ name: 'fresh-tool' }] },
    { name: 'nebi-own', repo: 'local', decision: 'ours, 2026-01-01' },
    { name: 'undated-new', repo: 'x/y' },
    { name: 'undated-old', repo: 'x/z' },
  ],
};

const skill = (text, extra = {}) => ({ dir: '/x', text, linkTarget: null, born: OLD, ...extra });
const installed = new Map([
  ['old-tool', skill('Does old things.')],
  ['routed-tool', skill('Routed.')],
  ['handoff-tool', skill('Handoff.')],
  ['used-tool', skill('For X, hand off to handoff-tool.')],
  ['linked-tool', skill('Linked.', { linkTarget: '~/.agents/skills/linked-tool' })],
  ['claude-routed', skill('Named in CLAUDE.md.')],
  ['fresh-tool', skill('Fresh.')],
  ['nebi-own', skill('Ours.')],
  ['undated-new', skill('New.', { born: NOW - 3 * 86400000 })],
  ['undated-old', skill('Old.')],
  ['mentioner', skill('For deeper work see routed-tool. Handles offers and schema in passing; load `schema` for markup.')],
  ['offers', skill('One-word name.')],
  ['schema', skill('One-word name, routed by backticks elsewhere.')],
]);
const usage = new Map([['used-tool', { logged: 3, read: 0 }], ['mentioner', { logged: 0, read: 2 }]]);
const routes = [{ label: 'CLAUDE.md', text: 'Route ads work to claude-routed.' }];

test('routeMention: hyphenated names by whole token, one-word names only in a route form', () => {
  assert.ok(routeMention('routed-tool', 'see routed-tool.'));
  assert.ok(!routeMention('routed-tool', 'see routed-tool-extra.'));
  assert.ok(!routeMention('offers', 'Handles offers in passing.'));
  assert.ok(routeMention('offers', 'For the offer, see offers.'));
  assert.ok(routeMention('schema', 'load `schema` for markup'));
  assert.ok(routeMention('schema', 'the schema skill'));
});

test('registerDate takes the newest install or naming date and ignores update sweeps', () => {
  assert.equal(registerDate(register, 'old-tool'), '2026-03-01');
  assert.equal(registerDate(register, 'fresh-tool'), '2026-11-25');
  assert.equal(registerDate(register, 'undated-old'), null);
});

test('parkCandidates applies every keep rule and prints why and how for the rest', () => {
  const { candidates, skipped } = parkCandidates({ register, installed, usage, routes, days: 60, now: NOW });
  // handoff-tool is named by a hyphenated token in used-tool's text (routed); offers is only mentioned
  // in passing by the used skill mentioner (a handoff target, not a route).
  assert.deepEqual(candidates.map((c) => c.name), ['linked-tool', 'old-tool', 'undated-old']);
  assert.deepEqual(skipped, { used: 2, nebi: 1, routed: 4, handoff: 1, recent: 2 });
  const old = candidates.find((c) => c.name === 'old-tool');
  assert.match(old.reasons[0], /^0 loads in 60 days \(logged 0, scanned Read 0\)$/);
  assert.match(old.reasons[2], /installed or named 2026-03-01 \(278 days ago\)/);
  assert.equal(old.commands[0], 'mv ~/.claude/skills/old-tool ~/.agents/skills-project-packs/old-tool');
  assert.match(old.commands[1], /"parked": "~\/\.agents\/skills-project-packs\/old-tool"/);
  assert.match(candidates.find((c) => c.name === 'undated-old').reasons[2], /not dated in the register; folder 200 days old/);
  const linked = candidates.find((c) => c.name === 'linked-tool');
  assert.equal(linked.commands[0], 'cp -R ~/.agents/skills/linked-tool ~/.agents/skills-project-packs/linked-tool && rm ~/.claude/skills/linked-tool');
});

test('--park-candidates runs end to end on a fixture home and register and moves nothing', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-park-'));
  try {
    const skills = path.join(home, '.claude', 'skills');
    for (const name of ['zq-old-thing', 'zq-new-thing']) {
      fs.mkdirSync(path.join(skills, name), { recursive: true });
      fs.writeFileSync(path.join(skills, name, 'SKILL.md'), `---\nname: ${name}\n---\n`);
    }
    const file = path.join(home, 'register.json');
    fs.writeFileSync(file, JSON.stringify({ sources: [{ name: 'zq', repo: 'zq/zq', decision: 'installed 2026-01-02', skills: [{ name: 'zq-old-thing' }] }] }));
    const out = spawnSync(process.execPath, [path.join(root, 'claude-home', 'nebi', 'upstreams.mjs'), '--park-candidates', '--register', file], {
      encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /Park candidates: 1 of 2 skills/);
    assert.match(out.stdout, /\$ mv ~\/\.claude\/skills\/zq-old-thing ~\/\.agents\/skills-project-packs\/zq-old-thing/);
    assert.match(out.stdout, /Scan: \d+ transcripts in \d+\.\d s/);
    assert.ok(fs.existsSync(path.join(skills, 'zq-old-thing', 'SKILL.md')), 'nothing moved');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a register entry dated only by an update sweep falls back to the folder date', () => {
  const sweepOnly = { sources: [{ name: 'p/q', repo: 'p/q', decision: 'installed, global. 2026-11-21 update sweep: the lead reinstalled it at a new pin.', skills: [{ name: 'swept' }] }] };
  assert.equal(registerDate(sweepOnly, 'swept'), null);
  const named = { sources: [{ name: 'r/s', repo: 'r/s', decision: '2026-12-04 Nebi named it: v1.2.1, MIT. 2026-12-20 re-pinned.' }] };
  assert.equal(registerDate(named, 'r/s'), '2026-12-04');
});
