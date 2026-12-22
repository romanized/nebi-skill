import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { behind, behindLine, isBehind, pins, refresh } from '../claude-home/nebi/freshness.mjs';

const project = (t, files) => {
  const dir = mkdtempSync(join(tmpdir(), 'freshness-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof text === 'string' ? text : JSON.stringify(text));
  }
  return { dir, cache: join(dir, 'cache', 'freshness.json') };
};
const ROKIT = '[tools]\nrojo = "rojo-rbx/rojo@7.5.1" # sync\nlune = "lune-org/lune@0.11.2"\n';

test('a tool is behind on any newer version, an npm package only on a newer major, and a pre-release never counts', () => {
  assert.ok(isBehind('tool', '7.5.1', 'v7.8.1'));
  assert.ok(isBehind('wally', '=1.0.2', '1.0.3'));
  assert.ok(!isBehind('tool', '7.8.1', '7.8.1'));
  assert.ok(!isBehind('tool', '7.9.0', '7.8.1'));
  assert.ok(!isBehind('npm', '^7.0.2', '7.1.2'));
  assert.ok(isBehind('npm', '~5.9.3', '7.1.2'));
  assert.ok(!isBehind('npm', '6.19.3', '8.0.0-rc.45'));
});

test('pins come from the project and one level below, without installed packages, aliases and workspace links', (t) => {
  const { dir } = project(t, {
    'rokit.toml': ROKIT,
    'wally.toml': '[package]\nname = "nebi/game"\n\n[dependencies]\nTrove = "sleitnick/trove@^0.4.0"\n# Jest = "jsdotlua/jest@^3.0.0"\n',
    'web/package.json': { dependencies: { react: '^18.0.0', ours: 'workspace:*' }, devDependencies: { alias: 'npm:other@1.0.0' } },
    'node_modules/x/package.json': { dependencies: { hidden: '1.0.0' } },
  });
  assert.deepEqual(pins(dir).map((p) => p.name).sort(), ['lune-org/lune', 'react', 'rojo-rbx/rojo', 'sleitnick/trove']);
});

test('TypeScript is left out where typescript-eslint would break on it', (t) => {
  const linted = project(t, { 'package.json': { devDependencies: { typescript: '^6.0.3', 'eslint-config-next': '16.5.3' } } });
  const plain = project(t, { 'package.json': { devDependencies: { typescript: '^6.0.3' } } });
  assert.deepEqual(pins(linted.dir).map((p) => p.name), ['eslint-config-next']);
  assert.deepEqual(pins(plain.dir).map((p) => p.name), ['typescript']);
});

test('session start reads the cache only, asks for a refresh when a day has passed, and names what is behind', async (t) => {
  const { dir, cache } = project(t, { 'rokit.toml': ROKIT, 'package.json': { devDependencies: { typescript: '^6.0.3' } } });
  const now = 1_800_000_000_000;
  const started = [];
  const start = (d) => started.push(d);
  assert.equal(behindLine(dir, { cache, now, start }), null, 'an empty cache says nothing');
  assert.equal(started.length, 1);

  const latest = { 'rojo-rbx/rojo': 'v7.8.1', 'lune-org/lune': 'v0.11.2', typescript: '7.1.2' };
  await refresh(dir, { cache, now, lookup: async ({ name }) => latest[name] });
  const line = behindLine(dir, { cache, now: now + 3_600_000, start });
  assert.equal(started.length, 1, 'a fresh cache starts nothing');
  assert.match(line, /Roblox tools and packages: rojo 7\.5\.1 → 7\.8\.1\./);
  assert.match(line, /New major npm versions: typescript 6\.0\.3 → 7\.1\.2\. Only name them/);
  assert.doesNotMatch(line, /lune/);

  behindLine(dir, { cache, now: now + 90_000_000, start });
  assert.equal(started.length, 2, 'a day later it refreshes again');
});

test('a registry that does not answer is remembered for the day and hides nothing else', async (t) => {
  const { dir, cache } = project(t, { 'rokit.toml': ROKIT });
  let asked = 0;
  const lookup = async ({ name }) => { asked += 1; if (name.includes('lune')) throw new Error('offline'); return '7.8.1'; };
  await refresh(dir, { cache, now: 1000, lookup });
  await refresh(dir, { cache, now: 2000, lookup });
  assert.equal(asked, 2);
  assert.deepEqual(behind(dir, { cache }).map((r) => r.name), ['rojo-rbx/rojo']);
  assert.ok('lune-org/lune' in Object.fromEntries(Object.entries(JSON.parse(readFileSync(cache, 'utf8'))).map(([k, v]) => [k.split(':')[1], v])));
});
