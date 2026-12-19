#!/usr/bin/env node
// show: puts one page in front of Nebi, so "sign in here" never means hunting through tabs.
//
//   show <url> [--in <agent browser>] [--until <regex>] [--minutes <n>] [--keep]
//
// The page opens alone in a new window of that agent Chrome (agent-chrome.mjs; default: the registry's
// default), which comes to the front. With --until it waits until the page's address matches (a sign-in
// that lands on its dashboard), closes the window (--keep leaves it) and exits 0; after --minutes (30)
// it gives up with exit 2, or 3 when Nebi closed the window. Run it in the background, one per step and
// chained with &&, so each next page appears when the last one is done. macOS only. Node built-ins only.
import { spawnSync } from 'node:child_process';
import { isEntry } from '../hooks/runtime.mjs';
import { browserPort } from './credits-browser.mjs';

const POLL_MS = 1000;
const WINDOW = { width: 1100, height: 860 };

/** A browser-level DevTools connection: `send(method, params)` resolves to the result. */
async function connect(port) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const socket = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('the agent Chrome refused the connection')); });
  const waiting = new Map();
  let last = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const settle = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) settle?.reject(new Error(message.error.message));
    else settle?.resolve(message.result);
  };
  return {
    send: (method, params = {}) => new Promise((resolve, reject) => {
      waiting.set(++last, { resolve, reject });
      socket.send(JSON.stringify({ id: last, method, params }));
    }),
    close: () => socket.close(),
  };
}

/** Brings the app with this process id to the front; `open -a` could pick another of the running Chromes. */
function bringToFront(pid) {
  const script = `ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Number(pid)}).activateWithOptions(3)`;
  return spawnSync('osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8' }).status === 0;
}

/** Opens the page in front; with `until`, resolves once its address matches: 'reached', 'closed' or 'timeout'. */
export async function show(url, { browser, until, minutes = 30, keep = false } = {}, { wait = (ms) => new Promise((r) => setTimeout(r, ms)), connectTo = connect, front = bringToFront, now = Date.now } = {}) {
  const page = await connectTo(browserPort(browser));
  try {
    // Run again, it brings back the window that is already open, minimised or buried, and keeps what was typed in it.
    const open = (await page.send('Target.getTargets')).targetInfos.find((t) => t.type === 'page' && t.url === url);
    const { targetId } = open ?? await page.send('Target.createTarget', { url, newWindow: true, ...WINDOW });
    const { windowId, bounds } = await page.send('Browser.getWindowForTarget', { targetId });
    if (bounds.windowState === 'minimized') await page.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    await page.send('Target.activateTarget', { targetId });
    const { processInfo } = await page.send('SystemInfo.getProcessInfo');
    front(processInfo.find((p) => p.type === 'browser').id);
    if (!until) return 'shown';
    for (const end = now() + minutes * 60_000; now() < end; await wait(POLL_MS)) {
      const { targetInfos } = await page.send('Target.getTargets');
      const target = targetInfos.find((t) => t.targetId === targetId);
      if (!target) return 'closed';
      if (!until.test(target.url)) continue;
      if (!keep) await page.send('Target.closeTarget', { targetId });
      return 'reached';
    }
    return 'timeout';
  } finally {
    page.close();
  }
}

const EXIT = { shown: 0, reached: 0, timeout: 2, closed: 3 };

if (isEntry(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const url = args[0];
  if (!/^https?:\/\//.test(url ?? '')) {
    console.error('usage: show <url> [--in <agent browser>] [--until <regex>] [--minutes <n>] [--keep]');
    process.exit(1);
  }
  try {
    const until = value('--until');
    const result = await show(url, { browser: value('--in'), until: until && new RegExp(until), minutes: Number(value('--minutes') ?? 30), keep: args.includes('--keep') });
    console.log(`${result}: ${url}`);
    process.exit(EXIT[result]);
  } catch (error) {
    console.error(`show: ${error.message}`);
    process.exit(1);
  }
}
