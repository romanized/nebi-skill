#!/usr/bin/env node
// One dependency-free entry point, including Windows (no shell glob expansion).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { stripTypeScriptTypes } from 'node:module';
const root = fileURLToPath(new URL('../', import.meta.url));
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    if (['.git', 'node_modules'].includes(e.name)) return [];
    const target = path.join(dir, e.name);
    return e.isDirectory() ? walk(target) : [target];
  });
}
function run(args) {
  const r = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (r.error || r.status !== 0) process.exit(r.status || 1);
}

// The mods' TypeScript belongs to the plugin runtime, not Node: their test suites
// run under `claude plugin test`, and `claude-code` resolves only inside the engine.
// What this gate can still do is parse every `.ts` (the mods are the repo's only):
// `--check` does not strip types, so strip them here, then syntax-check the result
// as a module. `.tsx` holds JSX, which Node cannot parse at all; those files stay
// with `tsc -p <mod>` and `claude plugin validate`.
export function checkModTypes(dir = root) {
  const errors = [];
  for (const file of walk(dir).filter(f => f.endsWith('.ts') && !f.endsWith('.d.ts'))) {
    let stripped;
    try {
      stripped = stripTypeScriptTypes(fs.readFileSync(file, 'utf8'), { mode: 'strip' });
    } catch (error) {
      errors.push(`${path.relative(dir, file)}: ${error.message}`);
      continue;
    }
    const r = spawnSync(process.execPath, ['--no-warnings', '--check', '--input-type=module'], { cwd: dir, input: stripped, encoding: 'utf8' });
    if (r.error || r.status !== 0) errors.push(`${path.relative(dir, file)}: ${(r.stderr ?? String(r.error)).trim().split('\n').at(-1)}`);
  }
  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // stripTypeScriptTypes warns once per process; keep the gate's output clean.
  process.on('warning', () => {});
  for (const file of walk(root).filter(f => f.endsWith('.mjs'))) run(['--check', file]);
  const modErrors = checkModTypes(root);
  if (modErrors.length > 0) {
    console.error(modErrors.join('\n'));
    process.exit(1);
  }
  run(['scripts/check-pack.mjs']);
  // Full-repo leak audit, so CI scans every push even from a fresh clone or a
  // --no-verify commit (the .githooks pre-commit guard is opt-in per clone).
  run(['scripts/secret-guard.mjs', '--all']);
  run(['--test', ...fs.readdirSync(path.join(root, 'tests')).filter(f => f.endsWith('.test.mjs')).map(f => `tests/${f}`)]);
}
