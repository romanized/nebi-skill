import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkModTypes, modSuites } from '../scripts/verify.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));

test('every mod .ts in the repo parses', async () => {
  assert.deepEqual(await checkModTypes(root), []);
});

test('checkModTypes names a mod .ts that does not parse, and skips .d.ts', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-mod-types-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const hooks = path.join(temp, 'mods', 'demo', 'hooks');
  const types = path.join(temp, 'mods', 'demo', 'types');
  fs.mkdirSync(hooks, { recursive: true });
  fs.mkdirSync(types, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'good.ts'), 'export const n: number = 1\n');
  fs.writeFileSync(path.join(hooks, 'bad.ts'), 'export const broken = (\n');
  fs.writeFileSync(path.join(types, 'index.d.ts'), 'this is not even typescript (\n');
  const errors = await checkModTypes(temp);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^mods[\\/]demo[\\/]hooks[\\/]bad\.ts: /);
  assert.doesNotMatch(errors[0], /index\.d\.ts/);
});

test('checkModTypes keeps file order when many checks run at once', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-mod-types-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const hooks = path.join(temp, 'mods', 'demo', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  const names = Array.from({ length: 12 }, (_, i) => `f${String(i).padStart(2, '0')}.ts`);
  for (const [i, name] of names.entries()) fs.writeFileSync(path.join(hooks, name), i % 3 === 0 ? 'export const x = (\n' : 'export const y: string = "ok"\n');
  const errors = await checkModTypes(temp);
  const expected = names.filter((_, i) => i % 3 === 0);
  assert.deepEqual(errors.map(e => path.basename(e.split(':')[0])), expected);
});

test('verify runs the plugin test of every live mod, retired ones excluded', () => {
  const retired = new Set(fs.readdirSync(path.join(root, 'mods', 'retired')));
  const live = fs.readdirSync(path.join(root, 'mods'), { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name.startsWith('nebi-') && !retired.has(e.name))
    .map(e => `mods/${e.name}`)
    .sort();
  assert.ok(live.length > 0);
  assert.deepEqual(modSuites(root), live);
  for (const name of retired) assert.ok(!modSuites(root).includes(`mods/${name}`), name);
});
