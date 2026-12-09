#!/usr/bin/env node
// One dependency-free entry point, including Windows (no shell glob expansion).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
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
// The checks run in parallel (one node per file, capped at the core count); errors
// keep file order.
function syntaxCheck(source, cwd) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--no-warnings', '--check', '--input-type=module'], { cwd, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', error => resolve(String(error)));
    child.on('close', status => resolve(status === 0 ? null : stderr.trim().split('\n').at(-1)));
    child.stdin.end(source);
  });
}

export async function checkModTypes(dir = root) {
  const files = walk(dir).filter(f => f.endsWith('.ts') && !f.endsWith('.d.ts'));
  const results = new Array(files.length).fill(null);
  let next = 0;
  async function worker() {
    while (next < files.length) {
      const i = next++;
      let stripped;
      try {
        stripped = stripTypeScriptTypes(fs.readFileSync(files[i], 'utf8'), { mode: 'strip' });
      } catch (error) {
        results[i] = `${path.relative(dir, files[i])}: ${error.message}`;
        continue;
      }
      const problem = await syntaxCheck(stripped, dir);
      if (problem !== null) results[i] = `${path.relative(dir, files[i])}: ${problem}`;
    }
  }
  const width = Math.max(1, Math.min(os.availableParallelism(), files.length));
  await Promise.all(Array.from({ length: width }, worker));
  return results.filter(r => r !== null);
}

// Every live mod (mods/nebi-*; retired ones sit in mods/retired), for `claude plugin test`.
export function modSuites(dir = root) {
  const mods = path.join(dir, 'mods');
  if (!fs.existsSync(mods)) return [];
  return fs.readdirSync(mods, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name.startsWith('nebi-'))
    .map(e => `mods/${e.name}`)
    .sort();
}

// The mod suites need the claude CLI, which CI runners do not have. Runs every
// suite, then fails if any failed.
function runModSuites() {
  const cli = process.env.CI ? null : spawnSync('claude', ['--version'], { stdio: 'ignore' });
  if (!cli || cli.error || cli.status !== 0) {
    console.log('mod suites skipped: no claude CLI');
    return;
  }
  const failed = modSuites(root).filter(mod => {
    const r = spawnSync('claude', ['plugin', 'test', mod], { cwd: root, stdio: 'inherit' });
    return r.error || r.status !== 0;
  });
  if (failed.length > 0) {
    console.error(`mod suites failed: ${failed.join(', ')}`);
    process.exit(1);
  }
}

// realpath: import.meta.url is the real path, so a symlinked entry would otherwise run nothing.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  // stripTypeScriptTypes warns once per process; keep the gate's output clean.
  process.on('warning', () => {});
  for (const file of walk(root).filter(f => f.endsWith('.mjs'))) run(['--check', file]);
  const modErrors = await checkModTypes(root);
  if (modErrors.length > 0) {
    console.error(modErrors.join('\n'));
    process.exit(1);
  }
  run(['scripts/check-pack.mjs']);
  // Full-repo leak audit, so CI scans every push even from a fresh clone or a
  // --no-verify commit (the .githooks pre-commit guard is opt-in per clone).
  run(['scripts/secret-guard.mjs', '--all']);
  run(['--test', ...fs.readdirSync(path.join(root, 'tests')).filter(f => f.endsWith('.test.mjs')).map(f => `tests/${f}`)]);
  runModSuites();
}
