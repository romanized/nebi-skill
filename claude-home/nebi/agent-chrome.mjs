#!/usr/bin/env node
// agent-chrome: always-on Chrome browsers for agents, one per project browser.
// Each is a copy of one of Nebi's Chrome profiles (logins included) in its own
// user-data-dir with a localhost DevTools port, kept running by launchd. Every
// Claude session on every account reaches its project's copy over CDP, so no
// Claude account, browser extension or vendor app sits in the path.
//
//   agent-chrome status
//   agent-chrome seed <name> --profile "<Chrome profile folder>" --port <n> [--label <text>] [--force]
//   agent-chrome start [name]      start it when it is down and wait for its port
//   agent-chrome restart [name] [--force]   restart a crashed one; --force also kills one that
//                                  still answers on its port but whose pages hang
//   agent-chrome resolve [cwd]     the agent browser a folder uses, as JSON
//
// Without a name, start and restart act on the browser the current folder uses.
// The registry (~/.agents/nebi/agent-chrome/agents.json) is private: it names
// this Mac's profiles and ports. Which browser a project uses comes from its
// route (route.mjs): the browser whose source profile is the route's Chrome
// profile, else the registry's default. Node built-ins only.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveRoute } from './route.mjs'

const HOME = os.homedir()
const ROOT = process.env.NEBI_AGENT_CHROME_HOME || path.join(HOME, '.agents', 'nebi', 'agent-chrome')
const REGISTRY = path.join(ROOT, 'agents.json')
const CHROME_DATA = process.env.NEBI_CHROME_DATA || path.join(HOME, 'Library', 'Application Support', 'Google', 'Chrome')
const CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const LAUNCH_AGENTS = path.join(HOME, 'Library', 'LaunchAgents')
const START_WAIT_MS = 20_000

// Profile folders that hold caches, history, open tabs or extensions: copying
// them would cost gigabytes or reopen Nebi's own tabs in the agent browser.
// Cookies and saved passwords are skipped too: Chrome encrypts them with a key
// that differs per data folder (Chrome 136+, against cookie theft), so a copy
// could never read them. Agents sign in inside the copy with vault.mjs.
export const SKIPPED = [
  'Cookies', 'Cookies-journal', 'Network', 'Login Data', 'Login Data-journal',
  'Login Data For Account', 'Login Data For Account-journal', 'Device Bound Sessions', 'Device Bound Sessions-journal',
  'Cache', 'Code Cache', 'GPUCache', 'DawnWebGPUCache', 'DawnGraphiteCache', 'GrShaderCache', 'ShaderCache',
  'Service Worker', 'File System', 'Shared Dictionary', 'blob_storage', 'Download Service',
  'Extensions', 'Extension Scripts', 'Extension Rules', 'Extension State',
  'Local Extension Settings', 'Sync Extension Settings', 'Managed Extension Settings',
  'History', 'History-journal', 'Visited Links', 'Top Sites', 'Top Sites-journal', 'Favicons', 'Favicons-journal',
  'Sessions', 'Current Session', 'Current Tabs', 'Last Session', 'Last Tabs',
]

const die = (message) => { process.stderr.write(`agent-chrome: ${message}\n`); process.exit(1) }

function readJson (file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

// Temp file then rename, so a crash mid-write never leaves half a file behind.
function writeJson (file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(temp, file)
}

/** The registry: { version, default, browsers: { <name>: { profile, port, label } } }. */
export function readRegistry () {
  const registry = readJson(REGISTRY)
  return registry?.browsers && typeof registry.browsers === 'object' && !Array.isArray(registry.browsers) ? registry : { version: 1, default: null, browsers: {} }
}

const agentOf = (name, entry) => ({
  name,
  port: entry.port,
  label: entry.label || name,
  profile: entry.profile,
  dir: path.join(ROOT, name),
  launchLabel: `com.nebi.agent-chrome.${name}`,
})

/** The agent browser for a folder: the one copied from the route's Chrome profile, else the default; null when none is set up. */
export function resolveAgent (cwd, { env = process.env, registry = readRegistry() } = {}) {
  const entries = Object.entries(registry.browsers)
  if (!entries.length) return null
  const route = resolveRoute({ cwd, env })
  const match = route?.chromeProfile ? entries.find(([, entry]) => entry.profile === route.chromeProfile) : undefined
  const [name, entry] = match ?? entries.find(([key]) => key === registry.default) ?? entries[0]
  return agentOf(name, entry)
}

function named (name) {
  const entry = readRegistry().browsers[name]
  if (!entry) die(`no agent browser named "${name}"; see agent-chrome status`)
  return agentOf(name, entry)
}

/** True when the browser answers on its DevTools port. */
export async function isUp (port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })
    return response.ok
  } catch {
    return false
  }
}

/** True when anything at all listens on the port (Nebi's own Chrome can hold 9222 for its remote debugging). */
export function portBusy (port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.setTimeout(1000)
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
    socket.once('timeout', () => { socket.destroy(); resolve(false) })
  })
}

const uid = () => process.getuid()
const launchctl = (...args) => spawnSync('launchctl', args, { encoding: 'utf8' })

async function waitUp (port) {
  for (const end = Date.now() + START_WAIT_MS; Date.now() < end;) {
    if (await isUp(port)) return true
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  return false
}

/** Starts the agent browser through launchd when its port is down; true once it answers. */
export async function ensureRunning (agent) {
  if (await isUp(agent.port)) return true
  launchctl('kickstart', `gui/${uid()}/${agent.launchLabel}`)
  return waitUp(agent.port)
}

/**
 * Kills and restarts the agent browser. Every session shares it, so a browser that still
 * answers on its port is left alone unless force is set: a kill would close every session's tabs.
 * Returns 'answering' when it skipped the kill, else true once the port answers again.
 */
export async function restart (agent, { force = false } = {}) {
  if (!force && await isUp(agent.port)) return 'answering'
  launchctl('kickstart', '-k', `gui/${uid()}/${agent.launchLabel}`)
  return waitUp(agent.port)
}

const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** The launchd job: starts at login, comes back after a crash, stays down after Nebi quits it. */
export function plistFor (agent) {
  const args = [
    CHROME_BIN,
    `--user-data-dir=${agent.dir}`,
    `--remote-debugging-port=${agent.port}`,
    '--no-first-run',
    '--no-default-browser-check',
    // The copy keeps Nebi's Google sign-in for websites; sync stays off so agent tabs and history never reach his account.
    '--disable-sync',
  ]
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(agent.launchLabel)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
</dict>
</plist>
`
}

/** Copies a Chrome profile into <dir>/Default (site storage, settings, bookmarks; not cookies) and names it "Agent · <label>". */
export function seedProfile (source, dir, label) {
  const target = path.join(dir, 'Default')
  fs.mkdirSync(target, { recursive: true })
  const excludes = SKIPPED.flatMap((name) => ['--exclude', `/${name}`])
  execFileSync('rsync', ['-a', '--delete', ...excludes, `${source}/`, `${target}/`])

  const name = `Agent · ${label}`
  const prefs = readJson(path.join(target, 'Preferences')) ?? {}
  prefs.profile = { ...prefs.profile, name, exit_type: 'Normal', exited_cleanly: true }
  prefs.session = { ...prefs.session, restore_on_startup: 5 } // open a new tab, never Nebi's old ones
  writeJson(path.join(target, 'Preferences'), prefs)

  const state = readJson(path.join(path.dirname(source), 'Local State')) ?? {}
  const info = state.profile?.info_cache?.[path.basename(source)] ?? {}
  state.profile = {
    ...state.profile,
    info_cache: { Default: { ...info, name } },
    last_used: 'Default',
    last_active_profiles: ['Default'],
    profiles_order: ['Default'],
  }
  writeJson(path.join(dir, 'Local State'), state)
}

async function seed (name, options) {
  if (!/^[a-z0-9-]+$/.test(name)) die('name: lowercase letters, digits and dashes')
  const port = Number(options.port)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) die('--port: a free port such as 9222')
  if (!options.profile) die('--profile: the Chrome profile folder to copy, such as "Default" or "Profile 3"')
  const source = path.join(CHROME_DATA, options.profile)
  if (!fs.existsSync(path.join(source, 'Preferences'))) die(`no Chrome profile at ${source}`)

  const registry = readRegistry()
  const clash = Object.entries(registry.browsers).find(([key, entry]) => key !== name && entry.port === port)
  if (clash) die(`port ${port} already belongs to ${clash[0]}`)
  const agent = agentOf(name, { profile: options.profile, port, label: options.label || name })
  if (fs.existsSync(path.join(agent.dir, 'Default')) && !options.force) die(`${name} is already seeded; --force copies the profile again`)

  // Stop before touching the running copy when the registry exists but does not parse.
  if (fs.existsSync(REGISTRY) && !readJson(REGISTRY)?.browsers) die(`${REGISTRY} does not parse as a browser registry; fix or move it, then seed again`)
  const plist = path.join(LAUNCH_AGENTS, `${agent.launchLabel}.plist`)
  launchctl('bootout', `gui/${uid()}/${agent.launchLabel}`) // stop the old copy before overwriting its files
  await new Promise((resolve) => setTimeout(resolve, 1500))
  if (await portBusy(port)) die(`port ${port} is taken by another program; pick another --port`)
  seedProfile(source, agent.dir, agent.label)
  // Seeding takes a while: read the registry again just before writing so a browser added meanwhile survives,
  // and stop rather than overwrite a registry that exists but does not parse.
  if (fs.existsSync(REGISTRY) && !readJson(REGISTRY)?.browsers) die(`${REGISTRY} does not parse as a browser registry; fix or move it, then seed again`)
  const latest = readRegistry()
  latest.browsers[name] = { profile: options.profile, port, label: agent.label }
  latest.default ??= name
  writeJson(REGISTRY, latest)
  fs.mkdirSync(LAUNCH_AGENTS, { recursive: true })
  fs.writeFileSync(plist, plistFor(agent))
  const loaded = launchctl('bootstrap', `gui/${uid()}`, plist)
  if (loaded.status !== 0) die(`launchctl bootstrap failed: ${loaded.stderr.trim()}`)
  console.log(`${name}: copied ${options.profile}, port ${port}, ${(await waitUp(port)) ? 'running' : 'not answering yet'}`)
}

async function status () {
  const registry = readRegistry()
  const entries = Object.entries(registry.browsers)
  if (!entries.length) return console.log('no agent browsers yet: agent-chrome seed <name> --profile <folder> --port <n>')
  for (const [name, entry] of entries) {
    const up = await isUp(entry.port)
    console.log(`${name}${name === registry.default ? ' (default)' : ''}: ${entry.label}, copy of "${entry.profile}", port ${entry.port}, ${up ? 'up' : 'DOWN'}`)
  }
}

function parseOptions (args) {
  const options = {}
  const positional = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--force') options.force = true
    else if (args[i].startsWith('--')) options[args[i].slice(2)] = args[++i]
    else positional.push(args[i])
  }
  return { options, positional }
}

async function main () {
  const [command = 'status', ...rest] = process.argv.slice(2)
  const { options, positional } = parseOptions(rest)
  const pick = () => (positional[0] ? named(positional[0]) : resolveAgent(process.cwd()) ?? die('no agent browsers yet'))
  switch (command) {
    case 'status': return status()
    case 'seed': return seed(positional[0] ?? die('seed <name> --profile <folder> --port <n>'), options)
    case 'resolve': return console.log(JSON.stringify(resolveAgent(positional[0] ?? process.cwd())))
    case 'sync-logins':
      // Removed 2026-12-04: copying Nebi's session cookies into an agent Chrome signed him out of Gmail,
      // Shopify and other sites, in his own Chrome too (2026-12-01). Kept as a pointer for old notes.
      return die('sync-logins was removed: copying your Chrome\'s cookies signed you out of your sites. Sign the agent browser in with `node ~/.claude/nebi/vault.mjs fill <site> --submit`.')
    case 'start':
    case 'restart': {
      const agent = pick()
      const up = command === 'start' ? await ensureRunning(agent) : await restart(agent, { force: options.force })
      if (up === 'answering') {
        return console.log(`${agent.name} answers on port ${agent.port}; not restarted (that would close every session's tabs). If its pages still hang, run: agent-chrome restart ${agent.name} --force`)
      }
      console.log(`${agent.name}: ${up ? `up on port ${agent.port}` : 'still down after 20 s'}`)
      return up ? undefined : process.exit(2)
    }
    default: die('usage: agent-chrome [status|seed|start|restart|resolve]')
  }
}

const invokedDirectly = (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
})()
if (invokedDirectly) await main()
