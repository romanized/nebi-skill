import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-reaper-')));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

// reaper.mjs reads ~/.agents/nebi/accounts.json when it loads. Load it with an empty home, so it
// runs on the built-in accounts whatever registry the machine running the tests has.
async function importWithHome(home, specifier) {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  try {
    return await import(specifier);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
fs.mkdirSync(path.join(temp, 'empty-home'));
const {
  applyPlan, buildPlan, hasPendingLoop, installAgent, parseArgs, parseEtime, parseProcessList, readLog, renderPlan,
  renderPlist, renderStatus, resumeCommand, stableNode, templatePath, uninstallAgent,
} = await importWithHome(path.join(temp, 'empty-home'), '../claude-home/nebi/reaper.mjs');

test('the LaunchAgent runs node through Homebrew\'s opt link, so an upgrade plus cleanup cannot strand it', () => {
  const yes = () => true;
  assert.equal(stableNode('/opt/homebrew/Cellar/node/26.13.1_2/bin/node', yes), '/opt/homebrew/opt/node/bin/node');
  assert.equal(stableNode('/opt/homebrew/Cellar/node@22/22.9.0/bin/node', yes), '/opt/homebrew/opt/node@22/bin/node');
  assert.equal(stableNode('/opt/homebrew/Cellar/node/26.13.1_2/bin/node', () => false), '/opt/homebrew/Cellar/node/26.13.1_2/bin/node');
  assert.equal(stableNode('/Users/x/.nvm/versions/node/v26.1.0/bin/node', yes), '/Users/x/.nvm/versions/node/v26.1.0/bin/node');
});

// The reaper targets macOS (launchd, ps, POSIX project paths): its path-shaped tests skip on Windows.
const NOT_WINDOWS = { skip: process.platform === 'win32' && 'the reaper is macOS-only: POSIX paths, launchd and ps' };
const NOW = Date.parse('2026-12-01T12:00:00Z');
const HOUR = 3600000;
let count = 0;

/** A disposable home with the four config folders, shared projects, and a launcher folder. */
function makeHome() {
  const home = path.join(temp, `h${count++}`);
  fs.mkdirSync(path.join(home, '.claude/projects'), { recursive: true });
  for (const [folder] of [['.claude-max2'], ['.claude-team'], ['.claude-team2']]) {
    fs.mkdirSync(path.join(home, folder), { recursive: true });
    fs.symlinkSync(path.join(home, '.claude/projects'), path.join(home, folder, 'projects'), 'junction');
  }
  fs.mkdirSync(path.join(home, '.local/bin'), { recursive: true });
  return home;
}

let nextPid = 1000;
/** Writes a session record plus a transcript; returns the record. */
function addSession(home, over = {}) {
  const pid = over.pid ?? nextPid++;
  const folder = over.folder ?? '.claude';
  const cwd = over.cwd ?? path.join(home, 'Documents/GitHub/app');
  const record = {
    pid, sessionId: over.sessionId ?? `sess-${pid}`, cwd, name: over.name ?? `s${pid}`, kind: 'interactive', status: 'idle',
    statusUpdatedAt: NOW - 5 * HOUR, updatedAt: NOW - 5 * HOUR, messagingSocketPath: `/tmp/cc-socks/${pid}.sock`, ...over.record,
  };
  const dir = path.join(home, folder, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify(record));
  if (over.transcript !== undefined) {
    const projects = path.join(home, '.claude/projects', cwd.replace(/[/.]/g, '-'));
    fs.mkdirSync(projects, { recursive: true });
    fs.writeFileSync(path.join(projects, `${record.sessionId}.jsonl`), over.transcript);
  }
  return record;
}

const proc = (pid, ppid, command, over = {}) => ({ pid, ppid, rssKb: 300 * 1024, cpu: 0, elapsed: 7200, command, ...over });
const claudeProc = (record, over = {}) => proc(record.pid, 1, `/Users/x/.local/bin/claude --dangerously-skip-permissions -n ${record.name}`, over);

/** A fake machine: a process table, a clock and a log of every signal; nothing touches a real process. */
function fakeSystem(home, procs, over = {}) {
  const table = new Map(procs.map(p => [p.pid, { ...p }]));
  const signals = [];
  const quits = [];
  const sys = {
    home,
    node: '/opt/homebrew/bin/node',
    path: '/usr/bin:/bin',
    clock: NOW,
    now: () => sys.clock,
    sleep: async ms => { sys.clock += ms; },
    listProcesses: () => new Map([...table].map(([pid, p]) => [pid, { ...p }])),
    cwdOf: pid => over.cwds?.[pid] ?? '',
    signal: (pid, sig) => {
      signals.push([pid, sig]);
      if (over.dies?.[sig]?.includes(pid)) table.delete(pid);
      return true;
    },
    quitStudio: pid => { quits.push(pid); return true; },
    notify: (title, message) => { sys.notices.push([title, message]); return true; },
    notices: [],
    frontmostApp: () => over.front ?? '',
    exec: (cmd, args) => { sys.execs.push([cmd, ...args]); },
    execs: [],
    swap: () => 11000,
    uid: () => 501,
    selfPid: () => over.selfPid ?? 99999,
    messagingSocket: () => over.socket ?? '',
    signals,
    quits,
    table,
  };
  return sys;
}

const OPTS = { apply: false, idleHours: 3, fleetIdleHours: 12, studioIdleMin: 30 };
const decisionFor = (plan, name) => plan.decisions.find(d => d.name === name);

const tool = (name, extra = {}) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: extra }] } });
const say = text => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const userTurn = text => JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text }] } });
const toolResult = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } });

test('an idle session past the threshold is closed, with its children counted in the RAM it frees', async () => {
  const home = makeHome();
  const a = addSession(home, { name: 'old' });
  const sys = fakeSystem(home, [claudeProc(a), proc(5000, a.pid, 'node /x/mcp-server.js', { rssKb: 100 * 1024 })]);
  const plan = await buildPlan(OPTS, sys);
  const d = decisionFor(plan, 'old');
  assert.equal(d.action, 'close');
  assert.equal(d.idleHours, 5);
  assert.equal(d.children, 1);
  assert.equal(plan.freeMb, 400);
});

test('skips: not idle long enough, busy, the calling session, keep file, an unknown kind', async () => {
  const home = makeHome();
  const fresh = addSession(home, { name: 'fresh', record: { statusUpdatedAt: NOW - 1 * HOUR } });
  const busy = addSession(home, { name: 'busy', record: { status: 'busy' } });
  const me = addSession(home, { name: 'me' });
  const parent = addSession(home, { name: 'parent-of-reaper' });
  const kept = addSession(home, { name: 'kept' });
  const byId = addSession(home, { name: 'kept-by-id', sessionId: 'keep-this-id' });
  const bg = addSession(home, { name: 'bg', record: { kind: 'sdk' } });
  const lane = addSession(home, { name: 'mm-loop-9' });
  fs.mkdirSync(path.join(home, '.agents/nebi/reaper'), { recursive: true });
  fs.writeFileSync(path.join(home, '.agents/nebi/reaper/keep.txt'), '# never close\nkept\nkeep-this-id  # by id\nmm-*  # paused fleet lanes\n*\n');
  const reaperProc = proc(7000, parent.pid, 'node reaper.mjs');
  const sys = fakeSystem(home, [fresh, busy, me, parent, kept, byId, bg, lane].map(r => claudeProc(r)).concat(reaperProc), {
    selfPid: 7000, socket: me.messagingSocketPath,
  });
  const plan = await buildPlan(OPTS, sys);
  assert.match(decisionFor(plan, 'fresh').reason, /under 3 h/);
  assert.equal(decisionFor(plan, 'busy'), undefined);
  assert.match(decisionFor(plan, 'me').reason, /calling session/);
  assert.match(decisionFor(plan, 'parent-of-reaper').reason, /calling session/);
  assert.match(decisionFor(plan, 'kept').reason, /keep\.txt/);
  assert.match(decisionFor(plan, 'kept-by-id').reason, /keep\.txt/);
  assert.match(decisionFor(plan, 'mm-loop-9').reason, /keep\.txt/, 'a trailing * keeps every name with that prefix');
  assert.match(decisionFor(plan, 'bg').reason, /sdk session/);
  assert.equal(plan.decisions.filter(d => d.action === 'close').length, 0);
});

test('a stuck background session is stopped through claude stop as its account, never signalled', async () => {
  const home = makeHome();
  const stuck = addSession(home, { name: 'Branched session (Branch)', folder: '.claude-team2', sessionId: 'c0ffee42-0000-4000-8000-000000000001', record: { kind: 'bg' } });
  const fresh = addSession(home, { name: 'overnight', record: { kind: 'background', statusUpdatedAt: NOW - 1 * HOUR } });
  const broken = addSession(home, { name: 'unstoppable', sessionId: 'deadbeef-0000', record: { kind: 'bg' } });
  const sys = fakeSystem(home, [claudeProc(stuck), claudeProc(fresh), claudeProc(broken)]);
  const stops = [];
  sys.stopBackground = (configDir, id) => {
    stops.push([configDir, id]);
    if (id === 'c0ffee42') sys.table.delete(stuck.pid);
    return id === 'c0ffee42';
  };
  const plan = await buildPlan(OPTS, sys);
  const d = decisionFor(plan, 'Branched session (Branch)');
  assert.equal(d.action, 'stop');
  assert.match(d.resume, /claude attach c0ffee42$/, 'the resume line attaches, since a stopped background session keeps its conversation');
  assert.match(decisionFor(plan, 'overnight').reason, /under 3 h/, 'a background run that is still recent is left alone');
  const results = await applyPlan(plan, sys);
  assert.deepEqual(stops.sort(), [[path.join(home, '.claude'), 'deadbeef'], [path.join(home, '.claude-team2'), 'c0ffee42']]);
  assert.deepEqual(sys.signals, [], 'no background session gets a signal');
  assert.equal(results.find(r => r.name === 'Branched session (Branch)').result, 'stopped (claude stop)');
  assert.equal(results.find(r => r.name === 'unstoppable').result, 'stop failed');
  assert.ok(readLog(home).some(e => e.sessionId === stuck.sessionId), 'the stop is logged with the session id');
});

test('a dead pid or a recycled pid is not a session', async () => {
  const home = makeHome();
  const dead = addSession(home, { name: 'dead' });
  const recycled = addSession(home, { name: 'recycled' });
  const sys = fakeSystem(home, [proc(recycled.pid, 1, '/usr/sbin/cfprefsd')]);
  const plan = await buildPlan(OPTS, sys);
  assert.equal(plan.sessionsLive, 0);
  assert.equal(plan.decisions.length, 0);
  assert.ok(dead);
});

test('a child using more than 5% CPU keeps the session', async () => {
  const home = makeHome();
  const a = addSession(home, { name: 'working' });
  const b = addSession(home, { name: 'quiet' });
  const sys = fakeSystem(home, [
    claudeProc(a), proc(5001, a.pid, 'bash -c', { cpu: 0 }), proc(5002, 5001, 'node build.js', { cpu: 5.1 }),
    claudeProc(b), proc(5003, b.pid, 'node mcp.js', { cpu: 4.9 }),
  ]);
  const plan = await buildPlan(OPTS, sys);
  assert.match(decisionFor(plan, 'working').reason, /pid 5002 at 5\.1% CPU/);
  assert.equal(decisionFor(plan, 'quiet').action, 'close');
});

test('pending self-paced loops keep the session; a stop or a finished wakeup does not', NOT_WINDOWS, async () => {
  const home = makeHome();
  const cases = {
    wake: [say('check'), tool('ScheduleWakeup', { delaySeconds: 1200 })].join('\n'),
    cron: [tool('CronCreate', { cron: '*/10 * * * *' }), toolResult, say('scheduled')].join('\n'),
    cronStopped: [tool('CronCreate'), toolResult, tool('CronDelete'), toolResult].join('\n'),
    wakeFinished: [tool('ScheduleWakeup'), userTurn('wakeup fired'), say('done, not scheduling again')].join('\n'),
    none: [say('hello'), userTurn('bye')].join('\n'),
    old: [tool('ScheduleWakeup'), ...Array.from({ length: 320 }, () => say('filler'))].join('\n'),
  };
  const procs = [];
  for (const [name, transcript] of Object.entries(cases)) procs.push(claudeProc(addSession(home, { name, transcript })));
  const plan = await buildPlan(OPTS, fakeSystem(home, procs));
  for (const name of ['wake', 'cron']) assert.match(decisionFor(plan, name).reason, /pending loop/, name);
  for (const name of ['cronStopped', 'wakeFinished', 'none', 'old']) assert.equal(decisionFor(plan, name).action, 'close', name);
  assert.equal(hasPendingLoop([]), false);
});

test('the transcript is found through the shared projects symlink of another account', NOT_WINDOWS, async () => {
  const home = makeHome();
  const a = addSession(home, { name: 'teamlane', folder: '.claude-team', transcript: tool('CronCreate') });
  const plan = await buildPlan(OPTS, fakeSystem(home, [claudeProc(a)]));
  const d = decisionFor(plan, 'teamlane');
  assert.equal(d.account, 'c');
  assert.match(d.reason, /pending loop/);
});

test('hard exclusions: withdrawal-desk and friends are never closed', async () => {
  const home = makeHome();
  const names = ['withdrawal-desk', 'mailpit', 'postgres', 'docker', 'orbstack', 'railway', 'ollama'];
  const procs = names.map(n => claudeProc(addSession(home, { name: `lane-${n}`, cwd: path.join(home, 'Documents/GitHub', n) })));
  const plan = await buildPlan(OPTS, fakeSystem(home, procs));
  for (const n of names) assert.match(decisionFor(plan, `lane-${n}`).reason, new RegExp(`excluded: ${n}`));
});

test('fleet rule: an idle lane stays while a same-project session is busy, until it has been idle past the fleet limit', async () => {
  const home = makeHome();
  const cwd = path.join(home, 'Documents/GitHub/MeiMei-Roblox');
  const lead = addSession(home, { name: 'lead', cwd, record: { status: 'busy' } });
  const shellLane = addSession(home, { name: 'on-shell', cwd, record: { status: 'shell' } });
  const lane = addSession(home, { name: 'lane', cwd, record: { statusUpdatedAt: NOW - 5 * HOUR } });
  const stale = addSession(home, { name: 'stale-lane', cwd, record: { statusUpdatedAt: NOW - 13 * HOUR } });
  const other = addSession(home, { name: 'other-project', record: { statusUpdatedAt: NOW - 5 * HOUR } });
  const procs = [lead, shellLane, lane, stale, other].map(r => claudeProc(r));
  const plan = await buildPlan(OPTS, fakeSystem(home, procs));
  assert.match(decisionFor(plan, 'lane').reason, /fleet: lead is busy in the same project, idle under 12 h/);
  assert.equal(decisionFor(plan, 'stale-lane').action, 'close');
  assert.equal(decisionFor(plan, 'other-project').action, 'close');
  // The limit is configurable, and --make-room drops it to 2 h.
  const tight = await buildPlan({ ...OPTS, fleetIdleHours: 4 }, fakeSystem(home, procs));
  assert.equal(decisionFor(tight, 'lane').action, 'close');
  const room = await buildPlan(parseArgs(['--make-room']), fakeSystem(home, procs));
  assert.equal(decisionFor(room, 'lane').action, 'close');
  const loose = await buildPlan(parseArgs(['--fleet-idle-hours', '48']), fakeSystem(home, procs));
  assert.match(decisionFor(loose, 'stale-lane').reason, /fleet/);
  // Without a busy peer in the project the rule does not apply.
  const alone = await buildPlan(OPTS, fakeSystem(home, [lane, stale].map(r => claudeProc(r))));
  assert.equal(decisionFor(alone, 'lane').action, 'close');
});

test('options: defaults, --make-room, explicit flags win over --make-room', () => {
  assert.deepEqual(
    (({ idleHours, fleetIdleHours, studioIdleMin }) => ({ idleHours, fleetIdleHours, studioIdleMin }))(parseArgs([])),
    { idleHours: 12, fleetIdleHours: 24, studioIdleMin: 30 },
  );
  const room = parseArgs(['--make-room']);
  assert.deepEqual([room.idleHours, room.fleetIdleHours, room.studioIdleMin], [0.5, 2, 0]);
  assert.equal(parseArgs(['--make-room', '--idle-hours', '1']).idleHours, 1);
  assert.equal(parseArgs([]).apply, false);
  assert.throws(() => parseArgs(['--nope']), /unknown option/);
  assert.throws(() => parseArgs(['--idle-hours']), /number/);
});

test('process list and elapsed time parsing', () => {
  assert.equal(parseEtime('09-18:19:06'), 9 * 86400 + 18 * 3600 + 19 * 60 + 6);
  assert.equal(parseEtime('11:53'), 11 * 60 + 53);
  const table = parseProcessList('  1     0  17136   0.4 09-18:19:06 /sbin/launchd\n 42 1 100 61.5 40:00 node /a/b.js --flag\nnoise\n');
  assert.equal(table.size, 2);
  assert.deepEqual(table.get(42), { pid: 42, ppid: 1, rssKb: 100, cpu: 61.5, elapsed: 2400, command: 'node /a/b.js --flag' });
});

test('orphans: MCP servers with ppid 1 are killed, live ones and excluded ones are not', async () => {
  const home = makeHome();
  const live = addSession(home, { name: 'live', record: { status: 'busy' } });
  const sys = fakeSystem(home, [
    claudeProc(live),
    proc(6001, 1, 'node /x/chrome-devtools-mcp/bin/mcp.js'),
    proc(6002, 1, '/usr/bin/python3 -m some_mcp_server'),
    proc(6003, live.pid, 'node /x/mcp.js'), // a live session's child
    proc(6004, 1, 'node /x/postgres-mcp/index.js'),
    proc(6005, 1, 'node /x/mcp.js', { elapsed: 30 }), // too young to judge
    proc(6006, 1, 'node /x/server.js'), // not an MCP
    proc(6007, 1, '/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP'), // not a node, python, uv or bun
    proc(6008, 1, 'node /x/mcp.js'),
  ], { cwds: { 6008: '/Users/x/Documents/GitHub/withdrawal-desk/mcp' } });
  const plan = await buildPlan(OPTS, sys);
  const killed = plan.decisions.filter(d => d.action === 'kill').map(d => d.pid).sort();
  assert.deepEqual(killed, [6001, 6002]);
  assert.deepEqual(sys.signals, [], 'a dry run signals nothing');
});

test('runaway dev processes: need two hot samples, age, an allowed program and a cwd under GitHub', async () => {
  const home = makeHome();
  const github = path.join(home, 'Documents/GitHub');
  const hot = { cpu: 95, elapsed: 3600 };
  const sys = fakeSystem(home, [
    proc(7101, 1, 'node /x/vite.js', hot),
    proc(7102, 1, 'node /x/vite.js', hot), // cool by the second sample
    proc(7103, 1, 'node /x/vite.js', { cpu: 95, elapsed: 600 }), // too young
    proc(7104, 1, 'ruby server.rb', hot), // not an allowed program
    proc(7105, 1, 'node /x/vite.js', hot), // cwd outside GitHub
    proc(7106, 1, 'node /x/vite.js', hot), // withdrawal-desk
    proc(7107, 1, 'tsx watch src/index.ts', hot),
    proc(7108, 4242, 'node /x/vite.js', hot), // parent is alive: not an orphan
  ], { cwds: { 7101: `${github}/game`, 7102: `${github}/game`, 7103: `${github}/game`, 7104: `${github}/game`, 7105: '/tmp/x', 7106: `${github}/withdrawal-desk/web`, 7107: `${github}/site`, 7108: `${github}/game` } });
  const second = sys.listProcesses;
  let calls = 0;
  sys.listProcesses = () => {
    const table = second();
    if (++calls > 1) table.get(7102).cpu = 3;
    return table;
  };
  const plan = await buildPlan(OPTS, sys);
  assert.deepEqual(plan.decisions.filter(d => d.kind === 'runaway').map(d => d.pid).sort(), [7101, 7107]);
});

test('Studio: closes only after a quiet period measured across runs, and the state file carries it', async () => {
  const home = makeHome();
  const roblox = path.join(home, 'Documents/GitHub/MeiMei-Roblox');
  fs.mkdirSync(roblox, { recursive: true });
  fs.writeFileSync(path.join(roblox, 'default.project.json'), '{}');
  const web = path.join(home, 'Documents/GitHub/site');
  fs.mkdirSync(web, { recursive: true });
  const studio = proc(8000, 1, `/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio -task EditFile -localPlaceFile ${roblox}/build/MeiMei-a.rbxl`, { rssKb: 2048 * 1024 });
  const mcp = proc(8001, 6000, '/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP');
  const busyRoblox = addSession(home, { name: 'builder', cwd: roblox, record: { status: 'busy' } });
  const busyWeb = addSession(home, { name: 'web', cwd: web, record: { status: 'busy' } });

  // 1. A busy Roblox session keeps Studio and stamps the state.
  let sys = fakeSystem(home, [claudeProc(busyRoblox), studio, mcp]);
  let plan = await buildPlan(OPTS, sys);
  assert.equal(plan.decisions.find(d => d.kind === 'studio').action, 'skip');
  await applyPlan(plan, sys);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.agents/nebi/reaper/state.json'), 'utf8')), { lastBusyRobloxAt: NOW });

  // 2. 10 minutes later the session went idle: still inside the 30 minutes.
  fs.rmSync(path.join(home, '.claude/sessions', `${busyRoblox.pid}.json`));
  const idleRoblox = addSession(home, { ...{ pid: busyRoblox.pid, name: 'builder', cwd: roblox }, record: { status: 'idle', statusUpdatedAt: NOW } });
  sys = fakeSystem(home, [claudeProc(idleRoblox), claudeProc(busyWeb), studio]);
  sys.clock = NOW + 10 * 60000;
  plan = await buildPlan(OPTS, sys);
  assert.match(plan.decisions.find(d => d.kind === 'studio').reason, /10 min ago/);

  // 3. 31 minutes later: quit gracefully, once, with the quit request and no signal.
  sys.clock = NOW + 31 * 60000;
  plan = await buildPlan(OPTS, sys);
  const quit = plan.decisions.find(d => d.kind === 'studio');
  assert.equal(quit.action, 'quit');
  assert.equal(quit.rssKb, 2048 * 1024, 'the StudioMCP proxy is not counted as Studio');
  await applyPlan(plan, sys);
  assert.deepEqual(sys.quits, [8000]);
  assert.deepEqual(sys.signals.filter(([pid]) => pid === 8000), []);

  // 4. --make-room needs no waiting, but a busy Roblox session still protects Studio.
  sys = fakeSystem(home, [claudeProc(idleRoblox), studio]);
  sys.clock = NOW + 31 * 60000;
  assert.equal((await buildPlan(parseArgs(['--make-room']), sys)).decisions.find(d => d.kind === 'studio').action, 'quit');
  const again = addSession(home, { name: 'builder-2', cwd: roblox, record: { status: 'busy' } });
  sys = fakeSystem(home, [claudeProc(again), studio]);
  assert.equal((await buildPlan(parseArgs(['--make-room']), sys)).decisions.find(d => d.kind === 'studio').action, 'skip');
});

test('Studio: with no history, the first run starts the clock instead of quitting', async () => {
  const home = makeHome();
  const studio = proc(8100, 1, '/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio -task EditFile -localPlaceFile /private/tmp/claude-501/x/scratchpad/MeiMei-a.rbxl');
  const plan = await buildPlan(OPTS, fakeSystem(home, [studio]));
  assert.equal(plan.decisions[0].action, 'skip');
  assert.equal(plan.nextState.lastBusyRobloxAt, NOW);
  assert.equal(plan.decisions.length, 1);
  // No Studio running: nothing to decide.
  assert.equal((await buildPlan(OPTS, fakeSystem(home, []))).decisions.length, 0);
});

test('Roblox markers: *.project.json, rokit.toml and wally.toml all count', async () => {
  const home = makeHome();
  const studio = proc(8200, 1, '/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio');
  for (const marker of ['place.project.json', 'rokit.toml', 'wally.toml', 'README.md']) {
    const dir = path.join(home, `p-${marker}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, marker), '');
    const s = addSession(home, { name: marker, cwd: dir, record: { status: 'shell' } });
    const plan = await buildPlan(OPTS, fakeSystem(home, [claudeProc(s), studio]));
    const decision = plan.decisions.find(d => d.kind === 'studio');
    assert.equal(decision.action === 'skip' && /Roblox project/.test(decision.reason), marker !== 'README.md', marker);
    fs.rmSync(path.join(home, '.claude/sessions', `${s.pid}.json`));
  }
});

test('applying: SIGHUP first, SIGTERM after 10 s, never SIGKILL, and the log is written before the signal', async () => {
  const home = makeHome();
  const polite = addSession(home, { name: 'polite' });
  const stubborn = addSession(home, { name: 'stubborn' });
  const sys = fakeSystem(home, [claudeProc(polite), claudeProc(stubborn)], { dies: { SIGHUP: [polite.pid], SIGTERM: [stubborn.pid] } });
  const origSignal = sys.signal;
  sys.signal = (pid, sig) => {
    assert.ok(readLog(home).some(e => e.pid === pid), 'logged before closing');
    return origSignal(pid, sig);
  };
  const plan = await buildPlan(OPTS, sys);
  const before = sys.clock;
  const results = await applyPlan(plan, sys);
  assert.deepEqual(sys.signals, [[polite.pid, 'SIGHUP'], [stubborn.pid, 'SIGHUP'], [stubborn.pid, 'SIGTERM']]);
  assert.ok(sys.clock - before >= 10000, 'waited 10 s before escalating');
  assert.equal(results.find(r => r.name === 'polite').result, 'closed (SIGHUP)');
  assert.equal(results.find(r => r.name === 'stubborn').result, 'closed (SIGTERM)');
  const log = readLog(home);
  const entry = log.find(e => e.name === 'polite');
  assert.deepEqual(Object.keys(entry).sort(), ['account', 'idleHours', 'kind', 'name', 'pid', 'project', 'resume', 'rssMb', 'sessionId', 'time'].sort());
  assert.equal(log.at(-1).kind, 'run');
  assert.match(renderStatus(log), /Last runs:[\s\S]*Recently closed:[\s\S]*claude --resume/);
});

test('a closed session keeps what it was doing: logged, shown in a banner, listed in --status', NOT_WINDOWS, async () => {
  const home = makeHome();
  const transcript = [
    JSON.stringify({ type: 'ai-title', aiTitle: 'Laptop WiFi cutting out' }),
    userTurn('the wifi keeps dropping'),
    say('Checked the router.\n\n✅ Done — nothing runs until you are home; then say "do the modem"'),
    JSON.stringify({ type: 'last-prompt', lastPrompt: 'i will tell you when i am home' }),
    tool('Bash'),
    toolResult,
  ].join('\n');
  const known = addSession(home, { name: 'wifi', transcript });
  const bare = addSession(home, { name: 'bare' });
  const stuck = addSession(home, { name: 'stuck', transcript });
  const sys = fakeSystem(home, [known, bare, stuck].map(r => claudeProc(r)), { dies: { SIGHUP: [known.pid, bare.pid] } });
  const plan = await buildPlan(OPTS, sys);
  assert.deepEqual(
    (({ title, lastPrompt, lastStatus }) => ({ title, lastPrompt, lastStatus }))(decisionFor(plan, 'wifi')),
    { title: 'Laptop WiFi cutting out', lastPrompt: 'i will tell you when i am home', lastStatus: '✅ Done — nothing runs until you are home; then say "do the modem"' },
  );
  assert.match(renderPlan(plan), /about: Laptop WiFi cutting out[\s\S]*it ended: ✅ Done/);
  await applyPlan(plan, sys);
  const entry = readLog(home).find(e => e.name === 'wifi');
  assert.equal(entry.lastStatus, '✅ Done — nothing runs until you are home; then say "do the modem"');
  // One banner per session that really closed; a session that survived the signals gets none.
  assert.deepEqual(sys.notices.map(([title]) => title), ['Closed wifi (idle 5 h)', 'Closed bare (idle 5 h)']);
  assert.match(sys.notices[0][1], /^✅ Done — nothing runs.*resume: reaper --status$/);
  assert.match(sys.notices[1][1], /idle 5 h in app/);
  assert.match(renderStatus(readLog(home)), /wifi idle 5 h[\s\S]*about: Laptop WiFi cutting out[\s\S]*you asked: i will tell[\s\S]*it ended: ✅ Done[\s\S]*--resume sess-/);
});

test('a session that ignores SIGHUP and SIGTERM is reported, not killed harder', async () => {
  const home = makeHome();
  const a = addSession(home, { name: 'immortal' });
  const sys = fakeSystem(home, [claudeProc(a)]);
  const results = await applyPlan(await buildPlan(OPTS, sys), sys);
  assert.equal(results[0].result, 'still running');
  assert.ok(sys.signals.every(([, sig]) => sig !== 'SIGKILL'));
});

test('orphan kills use SIGTERM and only escalate for orphans', async () => {
  const home = makeHome();
  const sys = fakeSystem(home, [proc(9001, 1, 'node /x/mcp.js')], { dies: { SIGKILL: [9001] } });
  const results = await applyPlan(await buildPlan(OPTS, sys), sys);
  assert.deepEqual(sys.signals, [[9001, 'SIGTERM'], [9001, 'SIGKILL']]);
  assert.equal(results[0].result, 'killed (SIGKILL)');
});

test('dry run table shows what would close and the RAM it frees', async () => {
  const home = makeHome();
  const a = addSession(home, { name: 'old' });
  const plan = await buildPlan(OPTS, fakeSystem(home, [claudeProc(a)]));
  const text = renderPlan(plan);
  assert.match(text, /reaper dry run/);
  assert.match(text, /close {2}a old \(app\)\s+300 MB {2}idle 5 h/);
  assert.match(text, /Would free about 300 MB/);
});

test('resume line: the account launcher when it exists, else CLAUDE_CONFIG_DIR', () => {
  const rec = account => ({ account, cwd: '/Users/x/Documents/GitHub/app', sessionId: 'abc-123', configDir: `/Users/x/.claude-${account}` });
  const has = names => name => names.includes(name);
  const all = has(['claude-nebi', 'claude-omer', 'claude-team', 'claude-team2']);
  assert.equal(resumeCommand(rec('a'), { launcherExists: all }), 'cd /Users/x/Documents/GitHub/app && claude-nebi --resume abc-123');
  assert.equal(resumeCommand(rec('b'), { launcherExists: all }), 'cd /Users/x/Documents/GitHub/app && claude-omer --resume abc-123');
  assert.equal(resumeCommand(rec('c'), { launcherExists: all }), 'cd /Users/x/Documents/GitHub/app && claude-team --resume abc-123');
  assert.equal(resumeCommand(rec('d'), { launcherExists: all }), 'cd /Users/x/Documents/GitHub/app && claude-team2 --resume abc-123');
  assert.equal(resumeCommand(rec('a'), { launcherExists: has([]) }), 'cd /Users/x/Documents/GitHub/app && claude --resume abc-123');
  assert.equal(resumeCommand(rec('c'), { launcherExists: has([]) }), 'cd /Users/x/Documents/GitHub/app && CLAUDE_CONFIG_DIR=/Users/x/.claude-c claude --resume abc-123');
  const spaced = { ...rec('c'), cwd: "/Users/x/My Projects/it's" };
  assert.equal(resumeCommand(spaced, { launcherExists: all }), "cd '/Users/x/My Projects/it'\\''s' && claude-team --resume abc-123");
});

test('the resume line in the plan checks ~/.local/bin for the launcher', NOT_WINDOWS, async () => {
  const home = makeHome();
  const a = addSession(home, { name: 'team-lane', folder: '.claude-team' });
  fs.writeFileSync(path.join(home, '.local/bin/claude-team'), '');
  const withLauncher = (await buildPlan(OPTS, fakeSystem(home, [claudeProc(a)]))).decisions[0].resume;
  assert.match(withLauncher, /&& claude-team --resume sess-/);
  fs.rmSync(path.join(home, '.local/bin/claude-team'));
  const without = (await buildPlan(OPTS, fakeSystem(home, [claudeProc(a)]))).decisions[0].resume;
  assert.match(without, new RegExp(`CLAUDE_CONFIG_DIR=${home}/.claude-team claude --resume`));
});

test('launchd plist: template fills every placeholder, is valid, runs --apply every 20 min', NOT_WINDOWS, () => {
  const template = fs.readFileSync(templatePath(), 'utf8');
  const text = renderPlist(template, { node: '/opt/homebrew/bin/node', script: '/Users/x/.claude/nebi/reaper.mjs', home: '/Users/x', path: '/opt/homebrew/bin:/usr/bin' });
  assert.doesNotMatch(text, /\{\{/);
  assert.match(text, /<string>com\.nebi\.reaper<\/string>/);
  assert.match(text, /<string>\/Users\/x\/\.claude\/nebi\/reaper\.mjs<\/string>\s*<string>--apply<\/string>/);
  assert.match(text, /<key>StartInterval<\/key>\s*<integer>1200<\/integer>/);
  assert.equal((text.match(/\/Users\/x\/\.agents\/nebi\/reaper\/launchd\.log/g) ?? []).length, 2);
  assert.match(renderPlist('<string>{{HOME}}</string>', { node: '', script: '', home: 'a&b<c', path: '' }), /a&amp;b&lt;c/);
  assert.throws(() => renderPlist('{{NOPE}}', { node: '', script: '', home: '', path: '' }), /unknown placeholder/);
  if (process.platform === 'darwin') {
    const file = path.join(temp, 'check.plist');
    fs.writeFileSync(file, text);
    assert.doesNotThrow(() => fs.accessSync(file));
  }
});

test('--install writes the agent and bootstraps it in the gui domain; --uninstall removes it', () => {
  const home = makeHome();
  const sys = fakeSystem(home, []);
  const file = installAgent(sys, { script: '/Users/x/.claude/nebi/reaper.mjs' });
  assert.equal(file, path.join(home, 'Library/LaunchAgents/com.nebi.reaper.plist'));
  assert.match(fs.readFileSync(file, 'utf8'), /--apply/);
  assert.deepEqual(sys.execs, [
    ['launchctl', 'bootout', 'gui/501/com.nebi.reaper'],
    ['launchctl', 'bootstrap', 'gui/501', file],
  ]);
  uninstallAgent(sys);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(sys.execs.at(-1), ['launchctl', 'bootout', 'gui/501/com.nebi.reaper']);
});

test('the shipped template and tool exist where deploy expects them', () => {
  assert.ok(fs.existsSync(path.join(root, 'claude-home/nebi/reaper.mjs')));
  assert.ok(fs.existsSync(path.join(root, 'claude-home/nebi/launchd/com.nebi.reaper.plist')));
});

test('Studio: a hand-opened window, or Studio in front, is never quit; each build-output window quits by pid', async () => {
  const home = makeHome();
  const game = path.join(home, 'Documents/GitHub/Game');
  const own = proc(8300, 1, '/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio');
  const hand = proc(8301, 1, `/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio -task EditFile -localPlaceFile ${home}/Desktop/mine.rbxl`);
  const a = proc(8302, 1, `/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio -task EditFile -localPlaceFile ${game}/build/G-a.rbxl`, { rssKb: 1024 });
  const b = proc(8303, 1, '/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio -task EditFile -localPlaceFile /private/tmp/claude-501/s/scratchpad/G-b.rbxlx', { rssKb: 1024 });
  const room = parseArgs(['--make-room']);
  // Only hand-opened windows: nothing to quit.
  let plan = await buildPlan(room, fakeSystem(home, [own, hand]));
  assert.equal(plan.decisions.find(d => d.kind === 'studio').action, 'skip');
  assert.match(plan.decisions.find(d => d.kind === 'studio').reason, /opened by hand/);
  // Studio in front: someone is using it.
  plan = await buildPlan(room, fakeSystem(home, [own, a], { front: 'RobloxStudio' }));
  assert.match(plan.decisions.find(d => d.kind === 'studio').reason, /front window/);
  // Build-output windows quit one by one; the hand-opened ones stay.
  const sys = fakeSystem(home, [own, hand, a, b], { front: 'Ghostty' });
  plan = await buildPlan(room, sys);
  const quit = plan.decisions.find(d => d.kind === 'studio');
  assert.equal(quit.action, 'quit');
  assert.deepEqual(quit.pids, [8302, 8303]);
  assert.equal(quit.rssKb, 2048);
  await applyPlan(plan, sys);
  assert.deepEqual(sys.quits, [8302, 8303]);
  assert.deepEqual(sys.signals, []);
});
