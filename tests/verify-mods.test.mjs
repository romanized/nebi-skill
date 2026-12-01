import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkModTypes } from '../scripts/verify.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));

test('every mod .ts in the repo parses', () => {
  assert.deepEqual(checkModTypes(root), []);
});

test('checkModTypes names a mod .ts that does not parse, and skips .d.ts', (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-mod-types-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const hooks = path.join(temp, 'mods', 'demo', 'hooks');
  const types = path.join(temp, 'mods', 'demo', 'types');
  fs.mkdirSync(hooks, { recursive: true });
  fs.mkdirSync(types, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'good.ts'), 'export const n: number = 1\n');
  fs.writeFileSync(path.join(hooks, 'bad.ts'), 'export const broken = (\n');
  fs.writeFileSync(path.join(types, 'index.d.ts'), 'this is not even typescript (\n');
  const errors = checkModTypes(temp);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /bad\.ts/);
  assert.doesNotMatch(errors[0], /index\.d\.ts/);
});
