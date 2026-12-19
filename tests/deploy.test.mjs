import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEPLOY = path.join(REPO_ROOT, 'deploy.mjs');
const TEMP_DIRS = [];

function tempDir(prefix = 'nebi-deploy-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function run(home, args = [], script = DEPLOY) {
  return spawnSync(process.execPath, [script, ...args, '--home', home], {
    cwd: path.dirname(script),
    encoding: 'utf8',
  });
}

// A Nebi hook is either the plain node command or the hookc-gated form that ends with it.
function isOwnHook(hookCommand, command) {
  return hookCommand === command || hookCommand.endsWith(` -- ${command}`);
}

function ownHookCount(groups, command) {
  return groups.flatMap((group) => group.hooks).filter((hook) => isOwnHook(hook.command, command)).length;
}

function quoteForCurrentPlatform(value) {
  if (process.platform === 'win32') return `"${value.replace(/"/g, '\\"')}"`;
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

function nodeCommandForCurrentPlatform(script) {
  return `node ${quoteForCurrentPlatform(script)}`;
}

test.after(() => {
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

test('deploy preserves user state, replaces only exact Nebi hooks, and is idempotent', () => {
  const home = tempDir();
  const nebihook = `node "${path.join(home, '.claude', 'hooks', 'steer-channel.mjs')}"`;
  const externalHook = 'node "/tmp/not-nebi/steer-channel.mjs"';
  const settingsPath = path.join(home, '.claude', 'settings.json');
  const agentsPath = path.join(home, '.codex', 'AGENTS.md');
  const initialSettings = {
    preserve: { answer: 42 },
    hooks: {
      CustomEvent: [{ hooks: [{ command: 'echo custom' }] }],
      PreToolUse: [
        { matcher: 'external', hooks: [{ command: externalHook }] },
        { hooks: [{ command: nebihook }] },
      ],
    },
  };
  writeJson(settingsPath, initialSettings);
  fs.mkdirSync(path.dirname(agentsPath), { recursive: true });
  fs.writeFileSync(agentsPath, 'custom Codex instructions\n');
  fs.mkdirSync(path.join(home, '.claude', 'nebi'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'my own doctrine\n');
  fs.writeFileSync(path.join(home, '.claude', 'nebi', 'failure-log.md'), 'keep Claude runtime\n');
  fs.writeFileSync(path.join(home, '.claude', 'nebi', 'current-work.md'), 'keep Claude work\n');

  const first = run(home);
  assert.equal(first.status, 0, first.stderr);
  const settings = readJson(settingsPath);
  const expectedSteer = nodeCommandForCurrentPlatform(path.join(home, '.claude', 'hooks', 'steer-channel.mjs'));
  assert.deepEqual(settings.preserve, initialSettings.preserve);
  assert.equal(settings.hooks.CustomEvent[0].hooks[0].command, 'echo custom');
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, externalHook);
  assert.equal(ownHookCount(settings.hooks.PreToolUse, expectedSteer), 1);
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'nebi', 'failure-log.md'), 'utf8'), 'keep Claude runtime\n');
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'nebi', 'current-work.md'), 'utf8'), 'keep Claude work\n');
  assert.deepEqual(readJson(`${settingsPath}.nebi-bak`), initialSettings);
  assert.equal(fs.readFileSync(`${agentsPath}.nebi-bak`, 'utf8'), 'custom Codex instructions\n');
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md.nebi-bak'), 'utf8'), 'my own doctrine\n');
  assert.equal(fs.existsSync(path.join(home, '.cursor')), false, 'deploy touches only Claude Code and Codex');

  const beforeSecondSettings = fs.readFileSync(settingsPath, 'utf8');
  const second = run(home);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), beforeSecondSettings);
  assert.deepEqual(readJson(`${settingsPath}.nebi-bak`), initialSettings);
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md.nebi-bak'), 'utf8'), 'my own doctrine\n', 'the first backup stays');
});

test('malformed nested settings or hook shapes fail before any deployment write', () => {
  const cases = [
    ['settings hooks is an array', '.claude/settings.json', { hooks: [] }],
    ['settings event is an object', '.claude/settings.json', { hooks: { SessionStart: {} } }],
    ['settings group has no hook array', '.claude/settings.json', { hooks: { Stop: [{ hooks: {} }] } }],
    ['Codex Stop is malformed', '.codex/hooks.json', { hooks: { Stop: [{ hooks: {} }] } }],
  ];
  for (const [name, relative, malformed] of cases) {
    const home = tempDir();
    const malformedPath = path.join(home, relative);
    const sentinel = path.join(home, '.claude', 'CLAUDE.md');
    writeJson(malformedPath, malformed);
    fs.mkdirSync(path.dirname(sentinel), { recursive: true });
    fs.writeFileSync(sentinel, `sentinel ${name}\n`);
    const result = run(home);
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, /Preflight failed/);
    assert.deepEqual(readJson(malformedPath), malformed);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), `sentinel ${name}\n`);
    assert.equal(fs.existsSync(path.join(home, '.codex', 'AGENTS.md')), false);
  }
});

test('--check and --dry-run validate without creating target paths', () => {
  for (const flag of ['--check', '--dry-run']) {
    const home = tempDir();
    fs.writeFileSync(path.join(home, 'sentinel.txt'), flag);
    const before = fs.readdirSync(home).sort();
    const result = run(home, [flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /No target files were created/);
    assert.deepEqual(fs.readdirSync(home).sort(), before);
  }
});

test('odd target paths are shell-quoted in generated command strings', () => {
  const home = path.join(tempDir(), "odd ' $HOME `not-a-command`");
  const result = run(home);
  assert.equal(result.status, 0, result.stderr);
  const settings = readJson(path.join(home, '.claude', 'settings.json'));
  const script = path.join(home, '.claude', 'nebi', 'statusline.mjs');
  assert.equal(settings.statusLine.command, nodeCommandForCurrentPlatform(script));
  const hook = settings.hooks.PreToolUse.flatMap((group) => group.hooks).find((h) => h.command.includes('steer-channel.mjs'));
  assert.ok(
    isOwnHook(hook.command, nodeCommandForCurrentPlatform(path.join(home, '.claude', 'hooks', 'steer-channel.mjs'))),
    hook.command,
  );
  if (process.platform !== 'win32') {
    const executed = spawnSync('/bin/sh', ['-c', settings.statusLine.command], { encoding: 'utf8' });
    assert.equal(executed.status, 0, executed.stderr);
    // The gated hook command must survive the odd path too: no hookc binary here, so it runs the hook.
    const gated = spawnSync('/bin/sh', ['-c', hook.command], { encoding: 'utf8', input: '{"tool_name":"Read","tool_input":{}}' });
    assert.equal(gated.status, 0, gated.stderr);
  }
});

test('CLI rejects invalid arguments and unsafe backup suffixes before writes', () => {
  const home = tempDir();
  for (const args of [['--unknown'], ['--home'], ['../escape']]) {
    const result = run(home, args);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.equal(fs.existsSync(path.join(home, '.claude')), false);
  }
});

test('--help is non-mutating', () => {
  const home = tempDir();
  const result = run(home, ['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Usage: node deploy\.mjs/m);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false);
});

test('Codex adapters deploy with native timeouts, preserve external hooks/config, and verify detects drift without writes', () => {
  const home = tempDir();
  const hookFile = path.join(home, '.codex/hooks.json');
  const configFile = path.join(home, '.codex/config.toml');
  const old = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo external' }] }] } };
  writeJson(hookFile, old);
  fs.writeFileSync(configFile, 'model = "preserve-choice"\n');
  const deployed = run(home);
  assert.equal(deployed.status, 0, deployed.stderr);
  const hooks = readJson(hookFile).hooks;
  assert.equal(hooks.Stop[0].hooks[0].command, 'echo external');
  assert.equal(hooks.SessionEnd.at(-1).hooks[0].timeout, 3);
  assert.equal(hooks.PostToolUse.at(-1).matcher, 'Bash|Edit|Write|MultiEdit|apply_patch');
  assert.equal(fs.readFileSync(configFile, 'utf8'), 'model = "preserve-choice"\n');
  assert.deepEqual(readJson(`${hookFile}.nebi-bak`), old);
  const verified = run(home, ['--verify']);
  assert.equal(verified.status, 0, verified.stderr);
  const script = path.join(home, '.codex/hooks/tool-ledger.mjs');
  fs.appendFileSync(script, '\n// local drift\n');
  const failed = run(home, ['--verify']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Drift: .*tool-ledger/);
  assert.match(fs.readFileSync(script, 'utf8'), /local drift/);
  const second = run(home);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readJson(hookFile).hooks.Stop.length, 2);
});

test('installed verification ignores JSON object key order but detects changed hook values', () => {
  const home = tempDir();
  assert.equal(run(home).status, 0);
  const file = path.join(home, '.claude/settings.json');
  const settings = readJson(file);
  const group = settings.hooks.PostToolUse.at(-1);
  settings.hooks.PostToolUse[settings.hooks.PostToolUse.length - 1] = {
    matcher: group.matcher, hooks: group.hooks,
  };
  writeJson(file, settings);
  const before = fs.readFileSync(file, 'utf8');
  const verified = run(home, ['--verify']);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'verification stays read-only');
  settings.hooks.PostToolUse.at(-1).hooks[0].timeout += 1;
  writeJson(file, settings);
  const changed = run(home, ['--verify']);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /Configuration drift: Claude/);
});

test('missing required masters fail before target writes and discovered resources deploy automatically', () => {
  const clone = tempDir('nebi-deploy-clone-');
  const repo = path.join(clone, 'repo');
  fs.cpSync(REPO_ROOT, repo, {
    recursive: true,
    filter: (source) => path.basename(source) !== '.git',
  });
  const clonedDeploy = path.join(repo, 'deploy.mjs');
  const resource = path.join(
    repo,
    'claude-home',
    'skills',
    'nebi-debugging',
    'references',
    'new-skill-resource.txt',
  );
  fs.mkdirSync(path.dirname(resource), { recursive: true });
  fs.writeFileSync(resource, 'deploy me\n');
  const resourceHome = tempDir();
  const resourceResult = run(resourceHome, [], clonedDeploy);
  assert.equal(resourceResult.status, 0, resourceResult.stderr);
  assert.equal(
    fs.readFileSync(
      path.join(resourceHome, '.claude', 'skills', 'nebi-debugging', 'references', 'new-skill-resource.txt'),
      'utf8',
    ),
    'deploy me\n',
  );
  assert.equal(
    fs.readFileSync(
      path.join(resourceHome, '.agents', 'skills', 'nebi-debugging', 'references', 'new-skill-resource.txt'),
      'utf8',
    ),
    'deploy me\n',
  );

  fs.unlinkSync(path.join(repo, 'claude-home', 'CLAUDE.md'));
  const missingHome = tempDir();
  const sentinel = path.join(missingHome, '.claude', 'sentinel.txt');
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, 'unchanged\n');
  const missingResult = run(missingHome, [], clonedDeploy);
  assert.notEqual(missingResult.status, 0);
  assert.match(missingResult.stderr, /CLAUDE\.md/);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'unchanged\n');
});

test('a symlinked master is rejected before a target write', { skip: process.platform === 'win32' }, () => {
  const clone = tempDir('nebi-deploy-symlink-');
  const repo = path.join(clone, 'repo');
  fs.cpSync(REPO_ROOT, repo, {
    recursive: true,
    filter: (source) => path.basename(source) !== '.git',
  });
  const skillResources = path.join(repo, 'claude-home', 'skills', 'nebi-debugging', 'references');
  fs.mkdirSync(skillResources, { recursive: true });
  fs.symlinkSync(
    path.join(repo, 'claude-home', 'hooks', 'steer-channel.mjs'),
    path.join(skillResources, 'unexpected-link.mjs'),
  );
  const home = tempDir();
  const result = run(home, ['--check'], path.join(repo, 'deploy.mjs'));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must not contain symlinks/);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false);
});

test('a symlinked explicit master is rejected before a target write', { skip: process.platform === 'win32' }, () => {
  const clone = tempDir('nebi-deploy-master-symlink-');
  const repo = path.join(clone, 'repo');
  fs.cpSync(REPO_ROOT, repo, {
    recursive: true,
    filter: (source) => path.basename(source) !== '.git',
  });
  const codexMaster = path.join(repo, 'codex-home', 'AGENTS.md');
  const realFile = `${codexMaster}.real`;
  fs.renameSync(codexMaster, realFile);
  fs.symlinkSync(realFile, codexMaster);
  const home = tempDir();
  const result = run(home, ['--check'], path.join(repo, 'deploy.mjs'));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing, non-files, or symlinks/);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false);
});
test('failure events are registered and preserve unrelated failure hooks', () => {
  const home = tempDir();
  const target = path.join(home, '.claude/settings.json');
  const external = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo external-failure' }] };
  writeJson(target, { hooks: { PostToolUseFailure: [external] } });
  assert.equal(run(home).status, 0);
  const groups = readJson(target).hooks.PostToolUseFailure;
  assert.deepEqual(groups[0], external);
  assert.match(groups[1].hooks[0].command, /tool-ledger\.mjs/);
  assert.equal(run(home).status, 0);
  assert.equal(readJson(target).hooks.PostToolUseFailure.length, 2);
});

test('settings keep user excludes and budget, exclude ~/AGENTS.md once, and wire feedback capture in both clients', () => {
  const home = tempDir();
  const settingsPath = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({ claudeMdExcludes: ['/work/legacy/CLAUDE.md'], skillListingBudgetFraction: 0.05 }));
  for (let i = 0; i < 2; i += 1) assert.equal(run(home).status, 0);
  const settings = readJson(settingsPath);
  assert.deepEqual(settings.claudeMdExcludes, ['/work/legacy/CLAUDE.md', path.join(home, 'AGENTS.md'), path.join(REPO_ROOT, 'claude-home', 'CLAUDE.md')]);
  assert.equal(settings.skillListingBudgetFraction, 0.05, 'an explicit user budget wins');
  const capture = nodeCommandForCurrentPlatform(path.join(home, '.claude', 'hooks', 'feedback-capture.mjs'));
  const receipt = nodeCommandForCurrentPlatform(path.join(home, '.claude', 'hooks', 'model-receipt.mjs'));
  assert.deepEqual(settings.hooks.UserPromptSubmit.flatMap((g) => g.hooks.map((h) => h.command)), [capture, receipt]);
  const codex = readJson(path.join(home, '.codex', 'hooks.json'));
  assert.equal(JSON.stringify(codex.hooks.UserPromptSubmit).includes('feedback-capture.mjs'), true);
  for (const client of ['.claude', '.codex']) {
    assert.equal(fs.existsSync(path.join(home, client, 'nebi', 'upstreams.mjs')), true);
    assert.equal(fs.existsSync(path.join(home, client, 'nebi', 'upstreams.json')), true);
  }
  assert.equal(run(home, ['--verify']).status, 0);

  const fresh = tempDir();
  assert.equal(run(fresh).status, 0);
  assert.equal(readJson(path.join(fresh, '.claude', 'settings.json')).skillListingBudgetFraction, 0.01);
});

test('bindings parity report notes the parked Codex core instead of warning split-brain', () => {
  const home = tempDir();
  const result = run(home);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /split-brain/);
  assert.match(result.stdout, /codex-home\/AGENTS\.md is parked/);
});

test('doctrine-owned settings are set on every run while other keys survive', () => {
  const home = tempDir();
  const settingsPath = path.join(home, '.claude', 'settings.json');
  writeJson(settingsPath, {
    theme: 'dark',
    showTurnDuration: true,
    spinnerTipsEnabled: true,
    terminalProgressBarEnabled: true,
    model: 'opus[1m]',
    env: { KEEP_ME: 'yes', DISABLE_AUTOUPDATER: '0' },
    enabledPlugins: {
      'stripe@claude-plugins-official': true,
      'nebi-beacon@nebi-mods': false,
      'nebi-aside@nebi-mods': true,
      'cc-plugin-you-should-know@builtin': true,
      'modern-web-guidance@googlechrome': true,
    },
    worktree: { symlinkDirectories: ['.cache'], baseRef: 'fresh' },
    extraKnownMarketplaces: { other: { source: { source: 'github', repo: 'someone/plugins' } } },
  });
  assert.equal(run(home).status, 0);
  const settings = readJson(settingsPath);
  assert.deepEqual(settings.worktree, { symlinkDirectories: ['.cache'], baseRef: 'head' });
  assert.deepEqual(settings.extraKnownMarketplaces, {
    other: { source: { source: 'github', repo: 'someone/plugins' } },
    'nebi-mods': { source: { source: 'directory', path: path.join(REPO_ROOT, 'mods') } },
  });
  assert.equal(settings.statusLine.refreshInterval, 5);
  assert.equal(settings.model, 'opus[1m]');
  for (const [key, value] of Object.entries({
    theme: 'auto', showTurnDuration: false, awaySummaryEnabled: false,
    bashEditDiffEnabled: false, spinnerTipsEnabled: false, promptSuggestionEnabled: false,
    terminalProgressBarEnabled: false, preferredNotifChannel: 'terminal_bell',
  })) assert.equal(settings[key], value, key);
  assert.deepEqual(settings.env, {
    KEEP_ME: 'yes',
    // The LaunchAgent replaces the in-session updater on macOS only; elsewhere the
    // user's own DISABLE_AUTOUPDATER value survives untouched.
    DISABLE_AUTOUPDATER: process.platform === 'darwin' ? '1' : '0',
    CLAUDE_CODE_IDLE_THRESHOLD_MINUTES: '100000000',
    CLAUDE_CODE_IDLE_TOKEN_THRESHOLD: '1000000000000',
    CLAUDE_CODE_SUBAGENT_MODEL: 'opus',
    CLAUDE_CODE_ARTIFACT_AUTO_OPEN: '0',
  });
  const mods = ['nebi-beacon', 'nebi-constellation', 'nebi-quiet', 'nebi-replies', 'nebi-receipt',
    'nebi-browser', 'nebi-session-guard', 'nebi-red-button', 'nebi-wispr', 'nebi-keepwarm'];
  // Every mod folder in the marketplace is either deployed on or retired off.
  const marketplace = readJson(path.join(REPO_ROOT, 'mods', '.claude-plugin', 'marketplace.json'));
  for (const plugin of marketplace.plugins) assert.ok(mods.includes(plugin.name), `${plugin.name} is enabled by deploy`);
  assert.deepEqual(settings.enabledPlugins, {
    'stripe@claude-plugins-official': true,
    'nebi-beacon@nebi-mods': true,
    'nebi-aside@nebi-mods': false,
    'cc-plugin-you-should-know@builtin': false,
    ...Object.fromEntries(mods.map((name) => [`${name}@nebi-mods`, true])),
    'nebi-fleet-radar@nebi-mods': false,
    'nebi-plan-rail@nebi-mods': false,
    // Retired 2026-12-18: the lead passes the model Nebi names on each dispatch; nothing rewrites spawns.
    'nebi-model-lock@nebi-mods': false,
    'modern-web-guidance@googlechrome': false,
  });

  const first = fs.readFileSync(settingsPath, 'utf8');
  assert.equal(run(home).status, 0);
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), first, 'a second deploy changes nothing');
  assert.equal(run(home, ['--verify']).status, 0);
  writeJson(settingsPath, { ...readJson(settingsPath), theme: 'dark' });
  const drifted = run(home, ['--verify']);
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /Configuration drift: Claude/);
  writeJson(settingsPath, { ...readJson(settingsPath), theme: 'auto', worktree: { baseRef: 'fresh' } });
  assert.match(run(home, ['--verify']).stderr, /Configuration drift: Claude/, 'verify covers worktree.baseRef');
});

// A deploy run from a worktree must not repoint a working marketplace entry at that worktree.
test('an existing nebi-mods marketplace entry is kept, and a missing one fails --verify', () => {
  const home = tempDir();
  const settingsPath = path.join(home, '.claude', 'settings.json');
  const own = { source: { source: 'directory', path: '/elsewhere/nebi-skill/mods' } };
  writeJson(settingsPath, { extraKnownMarketplaces: { 'nebi-mods': own } });
  assert.equal(run(home).status, 0);
  assert.deepEqual(readJson(settingsPath).extraKnownMarketplaces, { 'nebi-mods': own });
  assert.equal(run(home, ['--verify']).status, 0);
  const { extraKnownMarketplaces, ...rest } = readJson(settingsPath);
  writeJson(settingsPath, rest);
  assert.match(run(home, ['--verify']).stderr, /Configuration drift: Claude/);
  writeJson(settingsPath, { ...rest, worktree: 'head' });
  assert.match(run(home, ['--check']).stderr, /worktree must be a JSON object/);
});

test('settings.json is replaced by rename, never rewritten in place, and a symlink keeps its link', () => {
  const home = tempDir();
  const settingsPath = path.join(home, '.claude', 'settings.json');
  writeJson(settingsPath, { keep: 1 });
  // A hard link shares the file's bytes: an in-place write would change it too.
  const twin = path.join(home, 'settings.twin.json');
  fs.linkSync(settingsPath, twin);
  assert.equal(run(home).status, 0);
  assert.deepEqual(readJson(twin), { keep: 1 }, 'the old file was not written in place');
  assert.equal(readJson(settingsPath).keep, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(settingsPath)).filter((name) => name.endsWith('.tmp')), [], 'no temp file left behind');

  if (process.platform === 'win32') return;
  const linked = tempDir();
  const real = path.join(linked, 'dotfiles', 'settings.json');
  writeJson(real, { keep: 2 });
  fs.mkdirSync(path.join(linked, '.claude'), { recursive: true });
  fs.symlinkSync(real, path.join(linked, '.claude', 'settings.json'));
  assert.equal(run(linked).status, 0);
  assert.equal(fs.lstatSync(path.join(linked, '.claude', 'settings.json')).isSymbolicLink(), true);
  assert.equal(readJson(real).outputStyle, 'Nebi');
});

test('settings.json keeps its file mode, and a dangling symlink keeps its link', { skip: process.platform === 'win32' }, () => {
  const home = tempDir();
  const settingsPath = path.join(home, '.claude', 'settings.json');
  writeJson(settingsPath, { keep: 1 });
  fs.chmodSync(settingsPath, 0o600);
  assert.equal(run(home).status, 0);
  assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);

  const linked = tempDir();
  const real = path.join(linked, 'dotfiles', 'settings.json');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.mkdirSync(path.join(linked, '.claude'), { recursive: true });
  fs.symlinkSync(real, path.join(linked, '.claude', 'settings.json'));
  assert.equal(run(linked).status, 0);
  assert.equal(fs.lstatSync(path.join(linked, '.claude', 'settings.json')).isSymbolicLink(), true);
  assert.equal(readJson(real).outputStyle, 'Nebi');
});

test('legacy bash and PowerShell sweep hooks are removed, unrelated ones stay', () => {
  const home = tempDir();
  const settingsPath = path.join(home, '.claude', 'settings.json');
  const sh = path.join(home, '.claude', 'nebi', 'session-start-sweep.sh');
  const ps1 = path.join(home, '.claude', 'nebi', 'session-start-sweep.ps1');
  const unrelated = [
    { type: 'command', command: 'bash /tmp/elsewhere/session-start-sweep.sh' },
    { type: 'command', command: `bash ${sh} --extra` },
  ];
  writeJson(settingsPath, {
    hooks: {
      SessionStart: [
        { hooks: [{ type: 'command', command: 'bash', args: [sh], timeout: 20 }] },
        { hooks: [{ type: 'command', command: `bash '${sh}'`, timeout: 20 }] },
        { hooks: [{ type: 'command', command: `bash ${sh}` }, ...unrelated] },
        { hooks: [{ type: 'command', command: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${ps1}"` }] },
        { hooks: [{ type: 'command', command: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1] }] },
      ],
    },
  });
  assert.equal(run(home).status, 0);
  const hooks = readJson(settingsPath).hooks.SessionStart.flatMap((group) => group.hooks);
  assert.deepEqual(hooks.map((hook) => hook.command), [
    ...unrelated.map((hook) => hook.command),
    nodeCommandForCurrentPlatform(path.join(home, '.claude', 'hooks', 'session-start.mjs')),
    nodeCommandForCurrentPlatform(path.join(home, '.claude', 'hooks', 'compact-guard.mjs')),
  ]);
  const settings = readJson(settingsPath);
  const guard = settings.hooks.SessionStart.find((group) => group.matcher === 'compact');
  assert.equal(guard.hooks[0].command, nodeCommandForCurrentPlatform(path.join(home, '.claude', 'hooks', 'compact-guard.mjs')));
  assert.deepEqual(settings.hooks.PreCompact.flatMap((group) => group.hooks).map((hook) => hook.command),
    [nodeCommandForCurrentPlatform(path.join(home, '.claude', 'hooks', 'compact-guard.mjs'))]);
  assert.equal(fs.existsSync(path.join(home, '.claude', 'hooks', 'compact-guard.mjs')), true);
  assert.equal(run(home).status, 0, 'a second deploy replaces the guard entries instead of adding more');
  assert.equal(readJson(settingsPath).hooks.PreCompact.length, 1);
  assert.equal(readJson(settingsPath).hooks.SessionStart.filter((group) => group.matcher === 'compact').length, 1);
});

test('workflow lint is wired to Claude PreToolUse on Workflow, once after a second deploy', () => {
  const home = tempDir();
  for (let i = 0; i < 2; i += 1) assert.equal(run(home).status, 0);
  const settings = readJson(path.join(home, '.claude', 'settings.json'));
  const lint = nodeCommandForCurrentPlatform(path.join(home, '.claude', 'hooks', 'workflow-lint.mjs'));
  const groups = settings.hooks.PreToolUse.filter((group) => group.hooks.some((hook) => hook.command === lint));
  assert.deepEqual(groups.map((group) => [group.matcher, group.hooks.length, group.hooks[0].timeout]), [['Workflow', 1, 5]]);
  assert.equal(fs.existsSync(path.join(home, '.claude', 'hooks', 'workflow-lint.mjs')), true);
  assert.equal(JSON.stringify(readJson(path.join(home, '.codex', 'hooks.json'))).includes('workflow-lint'), false);
});

test('actions guard is wired for Bash and for Write/Edit on its state files, once each after a second deploy', () => {
  const home = tempDir();
  for (let i = 0; i < 2; i += 1) assert.equal(run(home).status, 0);
  const settings = readJson(path.join(home, '.claude', 'settings.json'));
  const guard = path.join(home, '.claude', 'hooks', 'actions-guard.mjs');
  const groups = settings.hooks.PreToolUse.filter((group) => group.hooks.some((hook) => hook.command.includes(guard)));
  assert.deepEqual(groups.map((group) => group.matcher), ['Bash', 'Write|Edit|MultiEdit|NotebookEdit']);
  for (const file of ['shell-words.mjs', 'check-chain.mjs']) assert.equal(fs.existsSync(path.join(home, '.claude', 'hooks', file)), true, file);
});

test('model receipt is wired to Claude Agent/Workflow PostToolUse, UserPromptSubmit and Stop, once each', () => {
  const home = tempDir();
  for (let i = 0; i < 2; i += 1) assert.equal(run(home).status, 0);
  const settings = readJson(path.join(home, '.claude', 'settings.json'));
  const receipt = nodeCommandForCurrentPlatform(path.join(home, '.claude', 'hooks', 'model-receipt.mjs'));
  const wiring = Object.entries(settings.hooks).flatMap(([event, groups]) => groups
    .filter((group) => group.hooks.some((hook) => hook.command === receipt))
    .map((group) => [event, group.matcher ?? null, group.hooks.length, group.hooks[0].timeout]));
  assert.deepEqual(wiring.sort(), [
    ['PostToolUse', 'Agent|Task|Workflow', 1, 10],
    ['Stop', null, 1, 10],
    ['UserPromptSubmit', null, 1, 10],
  ]);
  for (const file of ['model-receipt.mjs', 'workflow-lint.mjs']) {
    assert.equal(fs.existsSync(path.join(home, '.claude', 'hooks', file)), true, `${file} is deployed`);
  }
  assert.equal(JSON.stringify(readJson(path.join(home, '.codex', 'hooks.json'))).includes('model-receipt'), false);
});

test('a non-object env or enabledPlugins fails preflight', () => {
  for (const settings of [{ env: ['DISABLE_AUTOUPDATER=1'] }, { enabledPlugins: 'all' }]) {
    const home = tempDir();
    const settingsPath = path.join(home, '.claude', 'settings.json');
    writeJson(settingsPath, settings);
    const result = run(home);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Preflight failed/);
    assert.deepEqual(readJson(settingsPath), settings);
  }
});

test('the browser route, its router and the Claude-only mod-verify skill deploy to Claude only', () => {
  const home = tempDir();
  assert.equal(run(home).status, 0);
  for (const rel of ['nebi/route.mjs', 'nebi/browsers.json', 'nebi/browser-open', 'skills/nebi-mod-verify/SKILL.md']) {
    assert.deepEqual(
      fs.readFileSync(path.join(home, '.claude', rel)),
      fs.readFileSync(path.join(REPO_ROOT, 'claude-home', rel)),
      rel,
    );
  }
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(home, '.claude/nebi/browser-open')).mode & 0o111, 0o111, 'browser-open stays executable');
  }
  assert.equal(fs.existsSync(path.join(home, '.agents/skills/nebi-mod-verify')), false);
  assert.equal(fs.existsSync(path.join(home, '.codex/nebi/browser-open')), false);
  const skillFiles = [];
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) =>
    entry.isDirectory() ? walk(path.join(dir, entry.name)) : skillFiles.push(entry.name));
  walk(path.join(home, '.claude/skills'));
  assert.equal(skillFiles.some((name) => name.endsWith('.pyc') || name === '.DS_Store'), false, 'no local run cruft');
});

test('macOS gets the hourly claude update LaunchAgent, written idempotently and never loaded for a staged home', () => {
  const home = tempDir();
  const plist = path.join(home, 'Library', 'LaunchAgents', 'com.nebi.claude-update.plist');
  const first = run(home);
  assert.equal(first.status, 0, first.stderr);
  if (process.platform !== 'darwin') {
    assert.equal(fs.existsSync(plist), false);
    return;
  }
  assert.match(first.stdout, /com\.nebi\.claude-update .*: written; not loaded \(staged --home\)/);
  const text = fs.readFileSync(plist, 'utf8');
  assert.match(text, /<key>Label<\/key>\s*<string>com\.nebi\.claude-update<\/string>/);
  assert.match(text, /<string>\/bin\/sh<\/string>\s*<string>-c<\/string>\s*<string>date \+==%Y-%m-%dT%H:%M:%S%z; claude update; node ~\/\.claude\/nebi\/accounts\.mjs refresh<\/string>/);
  assert.match(text, /<key>StartInterval<\/key>\s*<integer>3600<\/integer>/);
  assert.match(text, /<key>PATH<\/key>\s*<string>[^<]+<\/string>/);
  const lint = spawnSync('plutil', ['-lint', plist], { encoding: 'utf8' });
  assert.equal(lint.status, 0, lint.stdout + lint.stderr);
  const second = run(home);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /com\.nebi\.claude-update .*: unchanged; not loaded \(staged --home\)/);
  assert.equal(fs.readFileSync(plist, 'utf8'), text);
  fs.rmSync(plist);
  const missing = run(home, ['--verify']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Claude update agent/);
});

test('DISABLE_AUTOUPDATER is set only on macOS, where the LaunchAgent replaces the in-session updater', () => {
  const home = tempDir();
  assert.equal(run(home).status, 0);
  const env = readJson(path.join(home, '.claude', 'settings.json')).env;
  if (process.platform === 'darwin') assert.equal(env.DISABLE_AUTOUPDATER, '1');
  else assert.equal(Object.hasOwn(env, 'DISABLE_AUTOUPDATER'), false, 'no LaunchAgent off macOS, so the in-session updater stays on');
  assert.equal(run(home, ['--verify']).status, 0);
});

test('a failed launchctl bootstrap restores the previous plist and re-loads it before failing', { skip: process.platform !== 'darwin' }, () => {
  const home = tempDir();
  const plist = path.join(home, 'Library', 'LaunchAgents', 'com.nebi.claude-update.plist');
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  const previous = '<?xml version="1.0"?><plist>previous agent</plist>\n';
  fs.writeFileSync(plist, previous);
  const bin = path.join(home, 'fake-bin');
  fs.mkdirSync(bin);
  const calls = path.join(home, 'launchctl-calls.log');
  const boots = path.join(home, 'bootstrap-count');
  const fake = `#!/bin/sh
echo "$1" >> ${JSON.stringify(calls)}
case "$1" in
  print) exit 0 ;;
  bootout) exit 0 ;;
  bootstrap)
    n=$(cat ${JSON.stringify(boots)} 2>/dev/null || echo 0)
    n=$((n + 1))
    echo "$n" > ${JSON.stringify(boots)}
    if [ "$n" -eq 1 ]; then echo 'bootstrap failed: 5: Input/output error' >&2; exit 5; fi
    exit 0
    ;;
esac
exit 0
`;
  fs.writeFileSync(path.join(bin, 'launchctl'), fake);
  fs.chmodSync(path.join(bin, 'launchctl'), 0o755);
  // HOME points at the disposable home, so the real home is never touched and the
  // launchctl path (normally real-home only) runs against the fake binary.
  const result = spawnSync(process.execPath, [DEPLOY], {
    cwd: path.dirname(DEPLOY),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /launchctl bootstrap com\.nebi\.claude-update failed/);
  assert.equal(fs.readFileSync(plist, 'utf8'), previous, 'the previous plist is put back');
  const log = fs.readFileSync(calls, 'utf8');
  assert.equal((log.match(/^bootstrap$/gm) ?? []).length, 2, 'the previous agent is bootstrapped again');
});

// A deployed script whose relative import was not deployed crashes on first use
// (2026-12-04: account-registry.mjs was imported by six scripts but not shipped).
test('every relative import of a deployed script is deployed too', () => {
  const home = tempDir();
  const result = run(home);
  assert.equal(result.status, 0, result.stderr);
  const root = path.join(home, '.claude');
  const scripts = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (/\.(mjs|js)$/.test(entry.name)) scripts.push(full);
    }
  };
  walk(root);
  assert.ok(scripts.length > 10, `only ${scripts.length} scripts deployed`);
  const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g;
  const missing = [];
  for (const file of scripts) {
    const text = fs.readFileSync(file, 'utf8');
    for (const [, spec] of text.matchAll(IMPORT)) {
      if (!fs.existsSync(path.resolve(path.dirname(file), spec))) missing.push(`${path.relative(root, file)} -> ${spec}`);
    }
  }
  assert.deepEqual(missing, []);
});

// Per-model windows (written by /autocompact or the "auto" offer) beat the top-level key,
// so deploy must rewrite them too or the doctrine window never applies.
test('deploy rewrites per-model autoCompactWindow overrides to the doctrine window', () => {
  const home = tempDir();
  const settingsPath = path.join(home, '.claude', 'settings.json');
  writeJson(settingsPath, { autoCompactWindow: 550000, modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 550000, other: 1 }, sonnet: { effort: 'high' } } });
  const result = run(home);
  assert.equal(result.status, 0, result.stderr);
  const settings = readJson(settingsPath);
  assert.equal(settings.autoCompactWindow, 400000);
  assert.deepEqual(settings.modelSettings['claude-opus-5-5'], { autoCompactWindow: 400000, other: 1 });
  assert.deepEqual(settings.modelSettings.sonnet, { effort: 'high' });
  assert.equal(run(home, ['--verify']).status, 0);
});

// A version bump in mods/ is not live until `claude plugin update`: --verify must say so.
test('deploy --verify fails when an installed nebi mod lags its repo version', () => {
  const home = tempDir();
  assert.equal(run(home).status, 0);
  const repoVersion = readJson(path.join(REPO_ROOT, 'mods', 'nebi-red-button', '.claude-plugin', 'plugin.json')).version;
  const installed = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
  writeJson(installed, { version: 2, plugins: { 'nebi-red-button@nebi-mods': [{ scope: 'project', projectPath: '/Users/x', version: '0.0.1' }], 'other@elsewhere': [{ scope: 'user', version: '9' }] } });
  const stale = run(home, ['--verify']);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr + stale.stdout, /Mod behind the repo: nebi-red-button 0\.0\.1 installed \(project\), repo [\d.]+: claude plugin update nebi-red-button@nebi-mods --scope project \(run in \/Users\/x\)/);
  writeJson(installed, { version: 2, plugins: { 'nebi-red-button@nebi-mods': [{ scope: 'user', version: repoVersion }] } });
  assert.equal(run(home, ['--verify']).status, 0);
});

// `claude plugin update` calls a cache up to date when the version matches, so an edit without a
// bump never goes live. Tests and READMEs may change freely.
test('deploy --verify fails when a mod changed at the same version, and ignores tests and READMEs', () => {
  const home = tempDir();
  assert.equal(run(home).status, 0);
  const repoMod = path.join(REPO_ROOT, 'mods', 'nebi-quiet');
  const version = readJson(path.join(repoMod, '.claude-plugin', 'plugin.json')).version;
  const cache = path.join(tempDir('nebi-mod-cache-'), 'nebi-quiet', version);
  fs.cpSync(repoMod, cache, { recursive: true, filter: (src) => !src.includes('node_modules') });
  const installed = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
  const entry = { version, installPath: cache };
  writeJson(installed, { version: 2, plugins: { 'nebi-quiet@nebi-mods': [{ scope: 'user', ...entry }, { scope: 'project', projectPath: '/p', ...entry }] } });
  assert.equal(run(home, ['--verify']).status, 0, 'an exact cache copy passes');

  fs.writeFileSync(path.join(cache, 'README.md'), 'cache-only notes\n');
  fs.mkdirSync(path.join(cache, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(cache, 'tests', 'extra.test.ts'), '// changed\n');
  assert.equal(run(home, ['--verify']).status, 0, 'tests and READMEs are not shipped code');

  const hook = fs.readdirSync(path.join(cache, 'hooks')).find((name) => name.endsWith('.ts') || name.endsWith('.tsx'));
  fs.appendFileSync(path.join(cache, 'hooks', hook), '\n// stale cache\n');
  const stale = run(home, ['--verify']);
  assert.notEqual(stale.status, 0);
  const lines = (stale.stderr.match(/content differs at same version/g) ?? []).length;
  assert.equal(lines, 1, 'one line per cache folder, not per scope');
  assert.match(stale.stderr, new RegExp(`Mod behind the repo: nebi-quiet ${version.replace(/\./g, '\\.')} installed \\(user\\): content differs at same version: bump mods/nebi-quiet/\\.claude-plugin/plugin\\.json`));
});

test('the parked codex-browser SKILL.md deploys to Claude only, and --verify covers it', () => {
  const home = tempDir();
  assert.equal(run(home).status, 0);
  const installed = path.join(home, '.claude', 'skills', 'codex-browser', 'SKILL.md');
  assert.deepEqual(fs.readFileSync(installed), fs.readFileSync(path.join(REPO_ROOT, 'claude-home', 'skills', 'codex-browser', 'SKILL.md')));
  assert.equal(fs.existsSync(path.join(home, '.agents', 'skills', 'codex-browser')), false);
  fs.writeFileSync(installed, 'old text\n');
  assert.match(run(home, ['--verify']).stderr, /Drift: .*codex-browser/);
});
