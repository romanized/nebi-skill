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
//   agent-chrome restart [name]    restart a hung or crashed one
//   agent-chrome sync-logins [name]  copy the logins of Nebi's own Chrome profile into its agent copy; off unless
//                                    NEBI_ALLOW_COOKIE_SYNC=1, since it signed Nebi out of his sites (agents use vault.mjs)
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
// could never read them. sync-logins brings the cookies over instead.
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

function writeJson (file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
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

async function restart (agent) {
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

  const plist = path.join(LAUNCH_AGENTS, `${agent.launchLabel}.plist`)
  launchctl('bootout', `gui/${uid()}/${agent.launchLabel}`) // stop the old copy before overwriting its files
  await new Promise((resolve) => setTimeout(resolve, 1500))
  if (await portBusy(port)) die(`port ${port} is taken by another program; pick another --port`)
  seedProfile(source, agent.dir, agent.label)
  registry.browsers[name] = { profile: options.profile, port, label: agent.label }
  registry.default ??= name
  writeJson(REGISTRY, registry)
  fs.mkdirSync(LAUNCH_AGENTS, { recursive: true })
  fs.writeFileSync(plist, plistFor(agent))
  const loaded = launchctl('bootstrap', `gui/${uid()}`, plist)
  if (loaded.status !== 0) die(`launchctl bootstrap failed: ${loaded.stderr.trim()}`)
  console.log(`${name}: copied ${options.profile}, port ${port}, ${(await waitUp(port)) ? 'running' : 'not answering yet'}`)
}

// ---- sync-logins ------------------------------------------------------------
const SYNC_WAIT_MS = 120_000 // time for Nebi to click Allow in his Chrome

/** A minimal CDP client over Node's WebSocket: send(method, params, sessionId). */
async function connectCdp (url, waitMs = 10_000) {
  const socket = new WebSocket(url)
  const pending = new Map()
  let next = 0
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer from the browser')), waitMs)
    socket.onopen = () => { clearTimeout(timer); resolve() }
    socket.onerror = () => { clearTimeout(timer); reject(new Error('the browser refused the connection')) }
  })
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data)
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result)
  }
  socket.onclose = () => { for (const waiter of pending.values()) waiter.reject(new Error('the browser closed the connection')) }
  const send = (method, params = {}, sessionId, timeoutMs = 30_000) => new Promise((resolve, reject) => {
    const id = ++next
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)) }, timeoutMs)
    pending.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value) }, reject: (error) => { clearTimeout(timer); reject(error) } })
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
  return { send, close: () => socket.close() }
}

/** The DevTools address of Nebi's own Chrome, from the file its remote debugging writes. */
function ownChromeAddress () {
  let lines
  try { lines = fs.readFileSync(path.join(CHROME_DATA, 'DevToolsActivePort'), 'utf8').trim().split('\n') } catch { lines = [] }
  if (lines.length < 2) die('remote debugging is off in your Chrome: open chrome://inspect/#remote-debugging and turn it on')
  return `ws://127.0.0.1:${lines[0]}${lines[1]}`
}

/** The profile folder a browser context belongs to, read from a chrome://version tab opened in it and closed again. */
async function profileOf (chrome, browserContextId) {
  const { targetId } = await chrome.send('Target.createTarget', { url: 'chrome://version', browserContextId, background: true })
  try {
    const { sessionId } = await chrome.send('Target.attachToTarget', { targetId, flatten: true })
    for (let tries = 0; tries < 20; tries++) {
      const { result } = await chrome.send('Runtime.evaluate', { expression: 'document.body?.innerText ?? ""', returnByValue: true }, sessionId)
      const found = /Profile Path\s*\n?\s*(\/[^\n]+)/.exec(result.value ?? '')
      if (found) return path.basename(found[1].trim())
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    return null
  } finally {
    await chrome.send('Target.closeTarget', { targetId }).catch(() => {})
  }
}

// Storage.getCookies returns more fields than Storage.setCookies takes.
const COOKIE_FIELDS = ['name', 'value', 'domain', 'path', 'secure', 'httpOnly', 'sameSite', 'priority', 'sourceScheme', 'sourcePort', 'partitionKey']
export const cookieParam = (cookie) => ({
  ...Object.fromEntries(COOKIE_FIELDS.filter((key) => cookie[key] !== undefined).map((key) => [key, cookie[key]])),
  ...(cookie.session || !(cookie.expires > 0) ? {} : { expires: cookie.expires }),
})

/** Copies the cookies of the agent's source profile from Nebi's running Chrome into the agent browser. Prints counts, never values. */
async function syncLogins (agent) {
  if (!(await ensureRunning(agent))) die(`${agent.name} is not running; agent-chrome start ${agent.name}`)
  console.log('Your Chrome may ask to allow remote debugging: click Allow (waiting up to 2 minutes).')
  const chrome = await connectCdp(ownChromeAddress(), SYNC_WAIT_MS)
  try {
    const { targetInfos } = await chrome.send('Target.getTargets', {}, undefined, SYNC_WAIT_MS)
    const contexts = [...new Set(targetInfos.map((target) => target.browserContextId).filter(Boolean))]
    let source = null
    for (const id of contexts) {
      if ((await profileOf(chrome, id).catch(() => null)) === agent.profile) { source = id; break }
    }
    // Chrome's remote debugging shows only the profile it was turned on in.
    if (!source) die(`your Chrome's remote debugging does not show profile "${agent.profile}" (it shows only the profile it was turned on in, with a window open). Log in once inside the agent browser instead, or let agents sign in with vault.mjs`)
    const { cookies } = await chrome.send('Storage.getCookies', { browserContextId: source })
    const info = await (await fetch(`http://127.0.0.1:${agent.port}/json/version`)).json()
    const target = await connectCdp(info.webSocketDebuggerUrl)
    try {
      let copied = 0
      // In batches: one refused cookie (a domain Chrome now rejects) fails only its batch, which is retried one by one.
      for (let i = 0; i < cookies.length; i += 200) {
        const batch = cookies.slice(i, i + 200).map(cookieParam)
        try {
          await target.send('Storage.setCookies', { cookies: batch })
          copied += batch.length
        } catch {
          for (const cookie of batch) await target.send('Storage.setCookies', { cookies: [cookie] }).then(() => copied++, () => {})
        }
      }
      const sites = new Set(cookies.map((cookie) => cookie.domain.replace(/^\./, ''))).size
      console.log(`${agent.name}: copied ${copied} of ${cookies.length} cookies (${sites} sites) from "${agent.profile}"`)
    } finally {
      target.close()
    }
  } finally {
    chrome.close()
  }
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
      // 2026-12-01: copying Nebi's session cookies into an agent Chrome got Gmail, Shopify and other sites
      // signed out, in his own Chrome too. Agents sign in with vault.mjs; this runs only when Nebi unlocks it.
      if (process.env.NEBI_ALLOW_COOKIE_SYNC !== '1') die('sync-logins is off: copying your Chrome\'s cookies into an agent Chrome signed you out of Gmail, Shopify and other sites (2026-12-01). Sign the agent browser in with `node ~/.claude/nebi/vault.mjs fill <site> --submit` instead. Only Nebi unlocks it, with NEBI_ALLOW_COOKIE_SYNC=1.')
      return syncLogins(pick())
    case 'start':
    case 'restart': {
      const agent = pick()
      const up = command === 'start' ? await ensureRunning(agent) : await restart(agent)
      console.log(`${agent.name}: ${up ? `up on port ${agent.port}` : 'still down after 20 s'}`)
      return up ? undefined : process.exit(2)
    }
    default: die('usage: agent-chrome [status|seed|start|restart|sync-logins|resolve]')
  }
}

const invokedDirectly = (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
})()
if (invokedDirectly) await main()
