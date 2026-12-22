#!/usr/bin/env node
/**
 * What is outdated in a project: Roblox tools (rokit, aftman), Wally packages, npm dependencies, and for a Roblox
 * project the plugins Studio got from the Creator Store.
 *
 *   node freshness.mjs [dir]            ask the registries now and list everything behind
 *   node freshness.mjs --refresh <dir>  the same without output (session-start.mjs starts it in the background)
 *
 * Session start only reads the cache, so it never waits for the network. Tools and Wally packages count from any
 * newer version, npm packages from a newer major: minor npm updates are too many to be news.
 * Gotcha: typescript-eslint has no TypeScript 7 support (its peer range ends below 6.1), so a project that lints
 * with it, eslint-config-next included, is not called behind on TypeScript.
 * Gotcha: Studio updates a store plugin only when its Auto Update box is ticked, and then as it starts. The file does
 * not say which version it is, so the check compares the day Studio downloaded it with the store's last change.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CACHE = process.env.NEBI_FRESHNESS_CACHE || path.join(os.homedir(), '.agents', 'nebi', 'freshness.json');
const DAY = 86_400_000;
const SKIP = new Set(['node_modules', '.git', 'Packages', 'ServerPackages', 'DevPackages', 'dist', 'build']);
const TYPESCRIPT_LINTERS = ['typescript-eslint', '@typescript-eslint/parser', 'eslint-config-next'];

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
const numbers = (version) => (/(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version) ?? []).slice(1).map((n) => Number(n ?? 0));

/** True when `latest` is newer than `have`; for npm only when its major is. */
export function isBehind(kind, have, latest) {
  const [a, b] = [numbers(have), numbers(latest)];
  if (kind === 'plugin') return latest.slice(0, 10) > have; // "2026-12-19 Rojo" against "2026-07-04"
  if (!a.length || !b.length || /\d-/.test(latest)) return false; // a pre-release is not news (Prisma tagged 8.0.0-rc as latest)
  if (kind === 'npm') return b[0] > a[0];
  const at = b.findIndex((n, i) => n !== a[i]);
  return at >= 0 && b[at] > a[at];
}

function npmPins(file) {
  const pkg = readJson(file);
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const lintsTypescript = TYPESCRIPT_LINTERS.some((name) => name in deps);
  return Object.entries(deps)
    .filter(([name, spec]) => /^[\^~>=v ]*\d/.test(String(spec)) && !(name === 'typescript' && lintsTypescript))
    .map(([name, spec]) => ({ kind: 'npm', name, have: String(spec) }));
}

const toolPins = (text) => [...text.matchAll(/^\s*[\w-]+\s*=\s*"([\w.-]+\/[\w.-]+)@([^"]+)"/gm)]
  .map(([, name, have]) => ({ kind: 'tool', name, have }));
const wallyPins = (text) => [...text.matchAll(/^\s*[\w-]+\s*=\s*"([\w-]+\/[\w-]+)@([^"]+)"/gm)]
  .map(([, name, have]) => ({ kind: 'wally', name, have }));

/** The Creator Store plugins in Studio: Documents/Roblox/<user>/InstalledPlugins/<asset>/<version>/Plugin.rbxm. */
function pluginPins() {
  const home = process.env.NEBI_ROBLOX_HOME || path.join(os.homedir(), 'Documents', 'Roblox');
  const list = (dir) => { try { return fs.readdirSync(dir).map((name) => path.join(dir, name)); } catch { return []; } };
  return list(home).flatMap((user) => list(path.join(user, 'InstalledPlugins'))).flatMap((asset) => {
    const downloads = list(asset).map((version) => { try { return fs.statSync(path.join(version, 'Plugin.rbxm')).mtimeMs; } catch { return 0; } });
    const last = Math.max(0, ...downloads);
    return last ? [{ kind: 'plugin', name: path.basename(asset), have: new Date(last).toISOString().slice(0, 10) }] : [];
  });
}

/** Every pinned version in the project folder and one level below it, each name once with its oldest pin. */
export function pins(dir) {
  let below = [];
  try { below = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name)).map((e) => path.join(dir, e.name)); } catch { return []; }
  const found = new Map();
  for (const folder of [dir, ...below]) {
    const here = [
      ...npmPins(path.join(folder, 'package.json')),
      ...toolPins(read(path.join(folder, 'rokit.toml')) || read(path.join(folder, 'aftman.toml'))),
      ...wallyPins(read(path.join(folder, 'wally.toml'))),
    ];
    for (const pin of here) {
      const key = `${pin.kind}:${pin.name}`;
      if (!found.has(key) || isBehind('tool', pin.have, found.get(key).have)) found.set(key, pin);
    }
  }
  const all = [...found.values()];
  return all.some((pin) => pin.kind === 'tool' || pin.kind === 'wally') ? [...all, ...pluginPins()] : all;
}

async function newest({ kind, name }) {
  const get = (url, options) => fetch(url, { signal: AbortSignal.timeout(10_000), ...options });
  if (kind === 'npm') return (await (await get(`https://registry.npmjs.org/${name.replace('/', '%2F')}/latest`)).json()).version;
  if (kind === 'tool') return (await get(`https://github.com/${name}/releases/latest`, { redirect: 'manual' })).headers.get('location')?.split('/tag/')[1];
  if (kind === 'plugin') {
    const { Updated, Name } = await (await get(`https://economy.roblox.com/v2/assets/${name}/details`)).json();
    return Updated && `${Updated.slice(0, 10)} ${Name}`;
  }
  const index = await get(`https://raw.githubusercontent.com/UpliftGames/wally-index/main/${name.toLowerCase()}`);
  if (!index.ok) return undefined;
  const versions = (await index.text()).trim().split('\n').map((line) => JSON.parse(line).package.version).filter((v) => !v.includes('-'));
  return versions.reduce((best, v) => (isBehind('wally', best, v) ? v : best));
}

/** Ask the registries for every pin the cache does not know from the last day. */
export async function refresh(dir, { cache = CACHE, now = Date.now(), lookup = newest } = {}) {
  const stale = pins(dir).filter(({ kind, name }) => !(now - readJson(cache)[`${kind}:${name}`]?.at < DAY));
  const answers = {};
  for (let i = 0; i < stale.length; i += 8) {
    await Promise.all(stale.slice(i, i + 8).map(async (pin) => {
      const latest = await lookup(pin).catch(() => undefined);
      answers[`${pin.kind}:${pin.name}`] = { latest, at: now }; // no answer is remembered too: a private package stays quiet for a day
    }));
  }
  if (!stale.length) return;
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  const temporary = `${cache}.${process.pid}`;
  fs.writeFileSync(temporary, JSON.stringify({ ...readJson(cache), ...answers })); // read again: another project may have written meanwhile
  fs.renameSync(temporary, cache);
}

/** The pins that are behind according to the cache, Roblox tools first. */
export function behind(dir, { cache = CACHE } = {}) {
  const known = readJson(cache);
  return pins(dir)
    .map((pin) => ({ ...pin, latest: known[`${pin.kind}:${pin.name}`]?.latest }))
    .filter((pin) => pin.latest && isBehind(pin.kind, pin.have, pin.latest))
    .sort((a, b) => (a.kind === 'npm') - (b.kind === 'npm'));
}

const show = ({ kind, name, have, latest }) => kind === 'plugin' ? `${latest.slice(11)} (downloaded ${have}, store has ${latest.slice(0, 10)})` : `${kind === 'npm' ? name : name.split('/')[1]} ${have.replace(/^[^\d]*/, '')} → ${latest.replace(/^v/, '')}`;

/** One line for session start, or null. Starts a background refresh when the cache misses something or is a day old. */
export function behindLine(dir, { cache = CACHE, now = Date.now(), start = startRefresh } = {}) {
  const known = readJson(cache);
  const wanted = pins(dir);
  if (!wanted.length) return null;
  if (wanted.some(({ kind, name }) => !(now - known[`${kind}:${name}`]?.at < DAY))) start(dir);
  const rows = behind(dir, { cache });
  if (!rows.length) return null;
  const list = (some) => some.slice(0, 6).map(show).join(', ') + (some.length > 6 ? ` and ${some.length - 6} more` : '');
  const roblox = rows.filter((row) => row.kind === 'tool' || row.kind === 'wally');
  const plugins = rows.filter((row) => row.kind === 'plugin');
  const npm = rows.filter((row) => row.kind === 'npm');
  return ['Outdated here, and Nebi wants his projects current.',
    roblox.length && `Roblox tools and packages: ${list(roblox)}. After his task, update them in their own commit, run the project's checks and tell him in a line; with other sessions live in this project, tell the lead instead.`,
    plugins.length && `Studio plugins: ${list(plugins)}. Studio updates these as it starts when Auto Update is ticked under Plugins > Manage Plugins; that box is Nebi's, so tell him in a line.`,
    npm.length && `New major npm versions: ${list(npm)}. Only name them in a line when the task touches them.`,
    `Full list: node ${fileURLToPath(import.meta.url)}`].filter(Boolean).join(' ');
}

function startRefresh(dir) {
  spawn(process.execPath, [fileURLToPath(import.meta.url), '--refresh', dir], { detached: true, stdio: 'ignore' }).unref();
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const quiet = process.argv[2] === '--refresh';
  const dir = path.resolve(process.argv[quiet ? 3 : 2] ?? '.');
  await refresh(dir);
  if (!quiet) {
    const rows = behind(dir);
    console.log(rows.length ? rows.map(show).join('\n') : `Nothing outdated in ${dir} (${pins(dir).length} pins checked).`);
  }
}
