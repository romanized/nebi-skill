import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { show } from '../claude-home/nebi/show.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-show-'));
const before = process.env.NEBI_AGENT_CHROME_HOME;
fs.writeFileSync(path.join(home, 'agents.json'), JSON.stringify({ default: 'main', browsers: { main: { port: 1 } } }));
process.env.NEBI_AGENT_CHROME_HOME = home;
after(() => {
  if (before === undefined) delete process.env.NEBI_AGENT_CHROME_HOME; else process.env.NEBI_AGENT_CHROME_HOME = before;
  fs.rmSync(home, { recursive: true, force: true });
});

const LOGIN = 'https://site.example/login';

/** A Chrome with these tabs; `then` changes them on every poll after the page is in front. */
function chrome(tabs, then = () => {}) {
  const calls = [];
  const front = [];
  let clock = 0;
  const replies = {
    'Target.getTargets': () => ({ targetInfos: tabs }),
    'Target.createTarget': ({ url }) => { tabs.push({ targetId: 'new', type: 'page', url }); return { targetId: 'new' }; },
    'Browser.getWindowForTarget': ({ targetId }) => ({ windowId: 7, bounds: { windowState: tabs.find((t) => t.targetId === targetId).state ?? 'normal' } }),
    'SystemInfo.getProcessInfo': () => ({ processInfo: [{ type: 'GPU', id: 2 }, { type: 'browser', id: 42 }] }),
  };
  return { calls, front, deps: {
    connectTo: async () => ({ send: async (method, params) => { calls.push([method, params]); return replies[method]?.(params) ?? {}; }, close: () => calls.push(['closed']) }),
    front: (pid) => front.push(pid), wait: async (ms) => { clock += ms; then(tabs); }, now: () => clock,
  } };
}
const did = (c, method) => c.calls.filter(([m]) => m === method).map(([, params]) => params);

test('opens the page alone in front, waits for the sign-in, then closes that window only', async () => {
  const c = chrome([{ targetId: 'other', type: 'page', url: 'https://other.example/' }], (tabs) => { tabs.at(-1).url = 'https://site.example/home'; });
  assert.equal(await show(LOGIN, { until: /\/home$/ }, c.deps), 'reached');
  assert.equal(did(c, 'Target.createTarget')[0].newWindow, true);
  assert.deepEqual(c.front, [42]);
  assert.deepEqual(did(c, 'Target.closeTarget'), [{ targetId: 'new' }]);
});

test('run again, it brings back the minimised window instead of opening a second one', async () => {
  const c = chrome([{ targetId: 'lost', type: 'page', url: LOGIN, state: 'minimized' }]);
  assert.equal(await show(LOGIN, {}, c.deps), 'shown');
  assert.deepEqual(did(c, 'Target.createTarget'), []);
  assert.deepEqual(did(c, 'Browser.setWindowBounds'), [{ windowId: 7, bounds: { windowState: 'normal' } }]);
  assert.deepEqual(did(c, 'Target.activateTarget'), [{ targetId: 'lost' }]);
});

test('says when the window was closed, or nothing happened in time', async () => {
  assert.equal(await show(LOGIN, { until: /\/home$/ }, chrome([], (tabs) => { tabs.length = 0; }).deps), 'closed');
  assert.equal(await show(LOGIN, { until: /\/home$/, minutes: 1 }, chrome([]).deps), 'timeout');
});
