#!/usr/bin/env node
// reaper: keeps a small Mac usable by closing what nobody is working on.
//
//   1. Idle Claude Code sessions on every account (and their MCP children go with them). A background
//      session (claude --bg, a branch sent to agent view) outlives its terminal by design, and one that
//      hits a usage limit or waits on a question sits there for days: it gets `claude stop`, which keeps
//      its conversation (claude attach brings it back), under the same idle rules.
//   2. Orphaned MCP servers and runaway dev processes left behind by dead sessions.
//   3. Roblox Studio windows an agent opened on a build-output place, when no Claude session has
//      worked on a Roblox project for a while and Studio is not the front window.
//
// Usage: node ~/.claude/nebi/reaper.mjs [--apply] [--make-room] [--json]
//          [--idle-hours N] [--fleet-idle-hours N] [--studio-idle-min N]
//        node ~/.claude/nebi/reaper.mjs --install | --uninstall | --status
//
// Default is a dry run. --apply acts. --make-room is the pre-flight before a big Roblox test: sessions
// idle 30 min, fleet lanes idle 2 h, Studio closed as soon as no Roblox session is busy.
// Sessions are closed the way closing their terminal tab would: SIGHUP, then SIGTERM. Never SIGKILL.
// Files: ~/.agents/nebi/reaper/{keep.txt, log.jsonl, state.json, launchd.log}
import { execFileSync } from 'node:child_process'
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { accountsByFolder, launchersById, readAccounts } from './account-registry.mjs'

// Config folder to account and account to launcher, from ~/.agents/nebi/accounts.json (account-registry.mjs).
const REGISTRY = readAccounts(homedir())
export const ACCOUNTS = accountsByFolder(REGISTRY)
export const LAUNCHERS = launchersById(REGISTRY)
// The default account, which runs from ~/.claude without CLAUDE_CONFIG_DIR.
const MAIN_ACCOUNT = ACCOUNTS['.claude']
export const LABEL = 'com.nebi.reaper'
// 12 h, not 3: Nebi found 3 h closed sessions he still meant to come back to (2026-12-01).
export const DEFAULTS = { idleHours: 12, fleetIdleHours: 24, studioIdleMin: 30 }
export const MAKE_ROOM = { idleHours: 0.5, fleetIdleHours: 2, studioIdleMin: 0 }

// Session kinds Claude Code's background daemon owns: sessions/<pid>.json says 'bg', `claude agents` 'background'.
const BACKGROUND_KINDS = new Set(['bg', 'background'])
const EXCLUDED = /withdrawal-desk|mailpit|postgres|docker|orbstack|railway|ollama/i
const LOOP_TOOLS = new Set(['ScheduleWakeup', 'CronCreate'])
const LOOP_TAIL_LINES = 300
const CPU_BUSY = 5
const RUNAWAY_CPU = 50
const RUNAWAY_MIN_AGE_S = 30 * 60
const ORPHAN_MIN_AGE_S = 2 * 60
const RUNAWAY_RUNTIME = /^(node|vite-node|tsx|bun|deno|python[\d.]*|lune|esbuild)$/i
const MCP_RUNTIME = /^(node|python[\d.]*|uv|bun)$/i
const STUDIO_EXE = /\/RobloxStudio\.app\/Contents\/MacOS\/RobloxStudio(\s|$)/
// Only windows an agent opened on a build-output place file may be quit (the same rule as
// MeiMei's tools/dev/studio_close.sh). A Studio Nebi opened himself has no such file.
const PLACE_FILE = /-localPlaceFile\s+(\S+\.rbxlx?)/
const ROBLOX_MARKERS = [/^default\.project\.json$/, /\.project\.json$/, /^rokit\.toml$/, /^wally\.toml$/]

// ---------- the real machine, behind small functions the tests replace ----------

export function realSystem({ home = homedir() } = {}) {
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 })
  return {
    now: () => Date.now(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    listProcesses: () => parseProcessList(run('ps', ['-axo', 'pid=,ppid=,rss=,pcpu=,etime=,command='])),
    cwdOf: pid => {
      try {
        const line = run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).split('\n').find(l => l.startsWith('n'))
        return line ? line.slice(1) : ''
      } catch {
        return ''
      }
    },
    signal: (pid, sig) => {
      try {
        process.kill(pid, sig)
        return true
      } catch {
        return false
      }
    },
    // A normal quit of one Studio process (NSRunningApplication terminate), never a kill: a
    // killed Studio once logged Nebi out. An unsaved-changes dialog keeps the window open.
    quitStudio: pid => {
      try {
        run('osascript', ['-l', 'JavaScript', '-e', `ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Number(pid)}).terminate`])
        return true
      } catch {
        return false
      }
    },
    frontmostApp: () => {
      try {
        return run('osascript', ['-e', 'tell application "System Events" to get name of first process whose frontmost is true']).trim()
      } catch {
        return ''
      }
    },
    // A macOS banner. The text goes in as argv, so quotes in a session's status line cannot break out.
    notify: (title, message) => {
      try {
        run('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, message])
        return true
      } catch {
        return false
      }
    },
    exec: (cmd, args) => run(cmd, args),
    // `claude stop <id>` for a background session, run as its account. The default account runs
    // without CLAUDE_CONFIG_DIR: pointing it at ~/.claude would read the wrong global config.
    // Absolute path, because launchd's PATH has no ~/.local/bin.
    stopBackground: (configDir, id) => {
      const bin = join(home, '.local/bin/claude')
      const env = { ...process.env }
      if (configDir === join(home, '.claude')) delete env.CLAUDE_CONFIG_DIR
      else env.CLAUDE_CONFIG_DIR = configDir
      try {
        execFileSync(existsSync(bin) ? bin : 'claude', ['stop', id], { env, stdio: 'ignore', timeout: 30000 })
        return true
      } catch {
        return false
      }
    },
    swap: () => {
      try {
        const match = /used = ([\d.]+)M/.exec(run('sysctl', ['-n', 'vm.swapusage']))
        return match ? Math.round(Number(match[1])) : null
      } catch {
        return null
      }
    },
    uid: () => process.getuid(),
    selfPid: () => process.pid,
    messagingSocket: () => process.env.CLAUDE_CODE_MESSAGING_SOCKET ?? '',
    home,
    node: stableNode(process.execPath),
    path: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
  }
}

/**
 * Homebrew's versioned node (.../Cellar/node/26.13.1_2/bin/node) disappears at the next upgrade plus
 * `brew cleanup`, which would silently stop the LaunchAgent; its opt link (.../opt/node/bin/node) follows
 * every upgrade. Any other node is kept as it is.
 */
export function stableNode(execPath, exists = existsSync) {
  const match = /^(.*)\/Cellar\/(node(?:@[\d.]+)?)\/[^/]+\/bin\/node$/.exec(execPath)
  const link = match ? `${match[1]}/opt/${match[2]}/bin/node` : null
  return link && exists(link) ? link : execPath
}

// ---------- process table ----------

/** "[[dd-]hh:]mm:ss" to seconds. */
export function parseEtime(text) {
  const [days, rest] = text.includes('-') ? text.split('-') : ['0', text]
  const parts = rest.split(':').map(Number)
  while (parts.length < 3) parts.unshift(0)
  return Number(days) * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2]
}

export function parseProcessList(text) {
  const table = new Map()
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.*)$/.exec(line)
    if (!match) continue
    const [, pid, ppid, rss, cpu, etime, command] = match
    table.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), rssKb: Number(rss), cpu: Number(cpu), elapsed: parseEtime(etime), command })
  }
  return table
}

/** The program a command line runs: first word's basename, or Python for a framework Python.app. */
export function runtimeOf(command) {
  if (/\/Python\.app\/Contents\/MacOS\/Python(\s|$)/.test(command)) return 'python'
  return basename(command.split(/\s+/)[0] ?? '')
}

export function descendantsOf(table, pid) {
  const children = new Map()
  for (const proc of table.values()) children.set(proc.ppid, [...(children.get(proc.ppid) ?? []), proc])
  const found = []
  const queue = [pid]
  while (queue.length) {
    for (const child of children.get(queue.pop()) ?? []) {
      found.push(child)
      queue.push(child.pid)
    }
  }
  return found
}

export function ancestorsOf(table, pid) {
  const chain = new Set()
  let current = table.get(pid)
  while (current && current.ppid > 1 && !chain.has(current.ppid)) {
    chain.add(current.ppid)
    current = table.get(current.ppid)
  }
  return chain
}

// ---------- session records ----------

/** Live and stale session records from every ~/.claude* folder; shared folders count once. */
export function readSessions(home, table) {
  const seen = new Set()
  const sessions = []
  let folders = []
  try {
    folders = readdirSync(home).filter(name => name.startsWith('.claude')).sort()
  } catch {
    return sessions
  }
  for (const folder of folders) {
    const dir = join(home, folder, 'sessions')
    if (!existsSync(dir)) continue
    const real = realpathSync(dir)
    if (seen.has(real)) continue
    seen.add(real)
    for (const file of readdirSync(dir).filter(name => name.endsWith('.json'))) {
      let record
      try {
        record = JSON.parse(readFileSync(join(dir, file), 'utf8'))
      } catch {
        continue
      }
      if (!record.pid || !record.sessionId) continue
      const proc = table.get(record.pid)
      sessions.push({
        ...record,
        folder,
        configDir: join(home, folder),
        account: ACCOUNTS[folder] ?? folder,
        // A recycled pid must not look like a session: its command has to be a claude.
        live: Boolean(proc && /claude/i.test(proc.command)),
      })
    }
  }
  return sessions
}

/** The id `claude stop` and `claude attach` take for a background session. */
export const backgroundId = session => String(session.sessionId).slice(0, 8)

export function resumeCommand(session, { launcherExists }) {
  const cwd = /^[\w@%+=:,./-]+$/.test(session.cwd) ? session.cwd : `'${session.cwd.replace(/'/g, `'\\''`)}'`
  const how = BACKGROUND_KINDS.has(session.kind) ? `attach ${backgroundId(session)}` : `--resume ${session.sessionId}`
  const launcher = LAUNCHERS[session.account]
  if (launcher && launcherExists(launcher)) return `cd ${cwd} && ${launcher} ${how}`
  if (session.account === MAIN_ACCOUNT) return `cd ${cwd} && claude ${how}`
  return `cd ${cwd} && CLAUDE_CONFIG_DIR=${session.configDir} claude ${how}`
}

export function readKeepList(home) {
  try {
    return new Set(
      readFileSync(join(home, '.agents/nebi/reaper/keep.txt'), 'utf8')
        .split('\n').map(line => line.replace(/#.*/, '').trim()).filter(Boolean),
    )
  } catch {
    return new Set()
  }
}

/** A keep-list line matches a session name or id exactly, or as a prefix when it ends in `*` (`mm-*`). */
export function isKept(keep, ...values) {
  return values.some(v => v && (keep.has(v) || [...keep].some(k => k.endsWith('*') && k.length > 1 && v.startsWith(k.slice(0, -1)))))
}

// ---------- transcripts ----------

export function transcriptPath(session, home) {
  const name = `${session.sessionId}.jsonl`
  const encoded = [session.cwd.replace(/[/.]/g, '-'), session.cwd.replace(/[^A-Za-z0-9]/g, '-')]
  const roots = new Set()
  for (const base of [session.configDir, ...readdirSync(home).filter(n => n.startsWith('.claude')).map(n => join(home, n))]) {
    try {
      roots.add(realpathSync(join(base, 'projects')))
    } catch { /* no projects folder here */ }
  }
  for (const root of roots) {
    for (const folder of encoded) {
      const file = join(root, folder, name)
      if (existsSync(file)) return file
    }
  }
  for (const root of roots) {
    try {
      for (const folder of readdirSync(root)) {
        const file = join(root, folder, name)
        if (existsSync(file)) return file
      }
    } catch { /* unreadable root */ }
  }
  return null
}

export function tailLines(file, count, maxBytes = 8 * 1024 * 1024) {
  const size = statSync(file).size
  const length = Math.min(size, maxBytes)
  const buffer = Buffer.alloc(length)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, buffer, 0, length, size - length)
  } finally {
    closeSync(fd)
  }
  const lines = buffer.toString('utf8').split('\n')
  if (length < size) lines.shift() // the first line is cut in half
  return lines.filter(Boolean).slice(-count)
}

const contentOf = line => {
  try {
    const content = JSON.parse(line)?.message?.content
    return { type: JSON.parse(line)?.type, items: Array.isArray(content) ? content : [] }
  } catch {
    return { type: '', items: [] }
  }
}

/**
 * Does the transcript tail show a self-paced loop that is still waiting to run?
 * A ScheduleWakeup or CronCreate call is pending until a later CronDelete stops it. A wakeup is also
 * over when it fired and the agent answered without scheduling another one (a user turn, then an
 * assistant turn, after the last wakeup). A recurring cron keeps firing, so only CronDelete stops it.
 */
export function hasPendingLoop(lines) {
  let last = -1
  let lastTool = ''
  let stopped = -1
  let user = -1
  let answeredAfterUser = -1
  lines.forEach((line, index) => {
    const { type, items } = contentOf(line)
    for (const item of items) {
      if (item?.type !== 'tool_use') continue
      if (LOOP_TOOLS.has(item.name)) {
        last = index
        lastTool = item.name
      } else if (item.name === 'CronDelete') {
        stopped = index
      }
    }
    if (type === 'user' && !items.some(item => item?.type === 'tool_result')) user = index
    if (type === 'assistant' && user > last && last >= 0 && answeredAfterUser < 0) answeredAfterUser = index
  })
  if (last < 0 || stopped > last) return false
  if (lastTool === 'ScheduleWakeup' && answeredAfterUser > last) return false
  return true
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/**
 * What a session was about, so a closed one can be recognised later: Claude Code's own title for it,
 * the last thing Nebi asked, and the last line of its last reply (the doctrine's ✅/⏳/❓ status line).
 * Fields that the transcript tail does not have are left out.
 */
export function sessionTopic(lines) {
  let title = ''
  let lastPrompt = ''
  let lastStatus = ''
  for (const line of lines) {
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record?.type === 'ai-title' && record.aiTitle) title = record.aiTitle
    else if (record?.type === 'last-prompt' && record.lastPrompt) lastPrompt = record.lastPrompt
    else if (record?.type === 'assistant' && Array.isArray(record.message?.content)) {
      const text = record.message.content.filter(item => item?.type === 'text').map(item => item.text).join('\n')
      const last = text.split('\n').map(l => l.trim()).filter(Boolean).at(-1)
      if (last) lastStatus = last
    }
  }
  const oneLine = text => clip(text.replace(/\s+/g, ' ').trim(), 200)
  return {
    ...(title ? { title: oneLine(title) } : {}),
    ...(lastPrompt ? { lastPrompt: oneLine(lastPrompt) } : {}),
    ...(lastStatus ? { lastStatus: oneLine(lastStatus) } : {}),
  }
}

// ---------- roblox ----------

export function isRobloxProject(cwd, listDir) {
  let names
  try {
    names = listDir(cwd)
  } catch {
    return false
  }
  return names.some(name => ROBLOX_MARKERS.some(marker => marker.test(name)))
}

// ---------- planning ----------

const mb = kb => Math.round(kb / 1024)
const hours = ms => Math.round((ms / 3600000) * 10) / 10

export function exclusionOf(...texts) {
  const match = EXCLUDED.exec(texts.filter(Boolean).join('\n'))
  return match ? match[0].toLowerCase() : null
}

function planSessions({ sessions, table, opts, now, keep, home, self }) {
  const decisions = []
  const liveSessions = sessions.filter(s => s.live)
  const launcherExists = name => existsSync(join(home, '.local/bin', name))
  for (const session of liveSessions) {
    if (session.status !== 'idle') continue
    const tree = descendantsOf(table, session.pid)
    const proc = table.get(session.pid)
    const idleMs = now - (session.statusUpdatedAt ?? session.updatedAt ?? now)
    const base = {
      kind: 'session', pid: session.pid, sessionId: session.sessionId, account: session.account, name: session.name ?? '',
      project: basename(session.cwd ?? ''), cwd: session.cwd ?? '', idleHours: hours(idleMs),
      rssKb: proc.rssKb + tree.reduce((sum, p) => sum + p.rssKb, 0), children: tree.length,
      resume: resumeCommand(session, { launcherExists }),
    }
    const skip = reason => decisions.push({ ...base, action: 'skip', reason })
    const peer = liveSessions.find(other => other.pid !== session.pid && other.cwd === session.cwd && ['busy', 'shell'].includes(other.status))
    const hot = tree.find(p => p.cpu > CPU_BUSY)
    const excluded = exclusionOf(session.cwd, session.name)
    const idleLimit = opts.idleHours * 3600000
    const background = BACKGROUND_KINDS.has(session.kind)
    let file
    let lines
    if (idleMs < idleLimit) skip(`idle ${base.idleHours} h, under ${opts.idleHours} h`)
    else if (session.messagingSocketPath && session.messagingSocketPath === self.socket || self.pids.has(session.pid)) skip('this is the calling session')
    else if (excluded) skip(`excluded: ${excluded}`)
    else if (isKept(keep, session.name, session.sessionId)) skip('in keep.txt')
    else if (session.kind && session.kind !== 'interactive' && !background) skip(`${session.kind} session`)
    else if (peer && idleMs < opts.fleetIdleHours * 3600000) skip(`fleet: ${peer.name || peer.pid} is ${peer.status} in the same project, idle under ${opts.fleetIdleHours} h`)
    else if (hot) skip(`child pid ${hot.pid} at ${hot.cpu}% CPU`)
    else if ((file = transcriptPath(session, home)) && hasPendingLoop(lines = tailLines(file, LOOP_TAIL_LINES))) skip('pending loop (ScheduleWakeup or CronCreate)')
    else if (background) decisions.push({ ...base, action: 'stop', configDir: session.configDir, backgroundId: backgroundId(session), reason: `background session idle ${base.idleHours} h`, ...sessionTopic(lines ?? []) })
    else decisions.push({ ...base, action: 'close', reason: `idle ${base.idleHours} h`, ...sessionTopic(lines ?? []) })
  }
  return decisions
}

async function planOrphans({ table, sessions, sys, self }) {
  const deadSessions = new Set(sessions.filter(s => !s.live).map(s => s.pid))
  const orphaned = proc => (proc.ppid === 1 || deadSessions.has(proc.ppid)) && !self.pids.has(proc.pid)
  const out = []

  const mcp = [...table.values()].filter(p => orphaned(p) && p.elapsed >= ORPHAN_MIN_AGE_S && MCP_RUNTIME.test(runtimeOf(p.command)) && /mcp/i.test(p.command))
  for (const proc of mcp) {
    const cwd = sys.cwdOf(proc.pid)
    const excluded = exclusionOf(cwd, proc.command)
    if (excluded) continue
    out.push({ kind: 'orphan-mcp', action: 'kill', pid: proc.pid, label: runtimeOf(proc.command), detail: proc.command.slice(0, 90), cwd, reason: 'MCP server whose session is gone', rssKb: proc.rssKb })
  }

  const hot = [...table.values()].filter(p => orphaned(p) && p.cpu > RUNAWAY_CPU && p.elapsed >= RUNAWAY_MIN_AGE_S && RUNAWAY_RUNTIME.test(runtimeOf(p.command)) && !out.some(o => o.pid === p.pid))
  if (hot.length) {
    await sys.sleep(5000)
    const second = sys.listProcesses()
    for (const proc of hot) {
      const again = second.get(proc.pid)
      if (!again || again.command !== proc.command || again.cpu <= RUNAWAY_CPU) continue
      const cwd = sys.cwdOf(proc.pid)
      if (!cwd.startsWith(join(sys.home, 'Documents/GitHub'))) continue
      if (exclusionOf(cwd, proc.command)) continue
      out.push({ kind: 'runaway', action: 'kill', pid: proc.pid, label: runtimeOf(proc.command), detail: proc.command.slice(0, 90), cwd, reason: `${again.cpu}% CPU for 5 s+, running ${Math.round(proc.elapsed / 60)} min`, rssKb: again.rssKb })
    }
  }
  return out
}

/** The place file a Studio process was opened on, when it is build output an agent made. */
export function buildOutputPlace(command, home) {
  const file = PLACE_FILE.exec(command)?.[1]
  if (!file) return null
  if (file.startsWith('/private/tmp/claude-501/') || file.startsWith('/tmp/claude-501/')) return file
  if (file.startsWith(join(home, 'Documents/GitHub/')) && file.includes('/build/')) return file
  return null
}

function planStudio({ table, sessions, opts, now, state, home, front }) {
  const procs = [...table.values()].filter(p => STUDIO_EXE.test(p.command))
  const listDir = dir => readdirSync(dir)
  const busyRoblox = sessions.filter(s => s.live && ['busy', 'shell'].includes(s.status) && s.cwd && isRobloxProject(s.cwd, listDir))
  const lastBusy = busyRoblox.length ? now : state.lastBusyRobloxAt ?? null
  const nextState = { ...state, ...(lastBusy ? { lastBusyRobloxAt: lastBusy } : {}) }
  if (!procs.length) return { decision: null, state: nextState }
  const base = { kind: 'studio', pid: procs[0].pid, label: 'RobloxStudio', rssKb: procs.reduce((sum, p) => sum + p.rssKb, 0) }
  const idleMin = opts.studioIdleMin
  if (busyRoblox.length) return { decision: { ...base, action: 'skip', reason: `${busyRoblox[0].name || busyRoblox[0].pid} is working on a Roblox project` }, state: nextState }
  const ours = procs.filter(p => buildOutputPlace(p.command, home))
  if (!ours.length) return { decision: { ...base, action: 'skip', reason: 'only Studio windows opened by hand, not on a build-output place' }, state: nextState }
  if (/^RobloxStudio$/i.test(front ?? '')) return { decision: { ...base, action: 'skip', reason: 'Studio is the front window, someone is using it' }, state: nextState }
  Object.assign(base, { pid: ours[0].pid, pids: ours.map(p => p.pid), rssKb: ours.reduce((sum, p) => sum + p.rssKb, 0), label: ours.length > 1 ? `RobloxStudio ×${ours.length}` : 'RobloxStudio' })
  if (idleMin > 0 && lastBusy === null) {
    // No history yet: start the clock now instead of closing Studio on the first run.
    return { decision: { ...base, action: 'skip', reason: `no Roblox session seen yet, waiting ${idleMin} min` }, state: { ...nextState, lastBusyRobloxAt: now } }
  }
  const quietMin = lastBusy === null ? Infinity : (now - lastBusy) / 60000
  if (quietMin < idleMin) return { decision: { ...base, action: 'skip', reason: `Roblox session busy ${Math.round(quietMin)} min ago, under ${idleMin} min` }, state: nextState }
  return { decision: { ...base, action: 'quit', reason: idleMin === 0 ? 'no busy Roblox session right now' : `no busy Roblox session for ${Number.isFinite(quietMin) ? Math.round(quietMin) : idleMin + '+'} min` }, state: nextState }
}

export function reaperDir(home) {
  return join(home, '.agents/nebi/reaper')
}

function readState(home) {
  try {
    return JSON.parse(readFileSync(join(reaperDir(home), 'state.json'), 'utf8'))
  } catch {
    return {}
  }
}

export async function buildPlan(opts, sys) {
  const home = sys.home
  const now = sys.now()
  const table = sys.listProcesses()
  const sessions = readSessions(home, table)
  const self = { socket: sys.messagingSocket(), pids: new Set([sys.selfPid(), ...ancestorsOf(table, sys.selfPid())]) }
  const keep = readKeepList(home)
  const sessionDecisions = planSessions({ sessions, table, opts, now, keep, home, self })
  const studio = planStudio({ table, sessions, opts, now, state: readState(home), home, front: sys.frontmostApp?.() ?? '' })
  const orphans = await planOrphans({ table, sessions, sys, self })
  const decisions = [...sessionDecisions, ...(studio.decision ? [studio.decision] : []), ...orphans]
  const acting = decisions.filter(d => ['close', 'stop', 'quit', 'kill'].includes(d.action))
  return {
    time: new Date(now).toISOString(),
    mode: opts.apply ? 'apply' : 'dry-run',
    opts: { idleHours: opts.idleHours, fleetIdleHours: opts.fleetIdleHours, studioIdleMin: opts.studioIdleMin, makeRoom: Boolean(opts.makeRoom) },
    swapMb: sys.swap(),
    sessionsLive: sessions.filter(s => s.live).length,
    decisions,
    freeMb: mb(acting.reduce((sum, d) => sum + d.rssKb, 0)),
    nextState: studio.state,
  }
}

// ---------- acting ----------

function appendLog(home, entry) {
  const dir = reaperDir(home)
  mkdirSync(dir, { recursive: true })
  appendFileSync(join(dir, 'log.jsonl'), `${JSON.stringify(entry)}\n`)
}

const stillAlive = (sys, pid) => sys.listProcesses().has(pid)

async function waitGone(sys, pid, ms) {
  for (let waited = 0; waited < ms; waited += 250) {
    if (!stillAlive(sys, pid)) return true
    await sys.sleep(250)
  }
  return !stillAlive(sys, pid)
}

/** SIGHUP, 10 s of grace, then SIGTERM. A Claude session is never sent SIGKILL. */
export async function closeSession(sys, pid) {
  sys.signal(pid, 'SIGHUP')
  if (await waitGone(sys, pid, 10000)) return 'closed (SIGHUP)'
  sys.signal(pid, 'SIGTERM')
  if (await waitGone(sys, pid, 5000)) return 'closed (SIGTERM)'
  return 'still running'
}

/** Orphans have no terminal to hang up: SIGTERM, then SIGKILL after 5 s for a stuck one. */
export async function killOrphan(sys, pid) {
  sys.signal(pid, 'SIGTERM')
  if (await waitGone(sys, pid, 5000)) return 'killed (SIGTERM)'
  sys.signal(pid, 'SIGKILL')
  return (await waitGone(sys, pid, 2000)) ? 'killed (SIGKILL)' : 'still running'
}

/** Title and body of the banner for one closed session: who it was and what it had been doing. */
export function closeNotice(d) {
  const about = d.lastStatus || d.title || (d.lastPrompt ? `you asked: ${d.lastPrompt}` : `idle ${d.idleHours} h in ${d.project}`)
  return [`Closed ${d.name || d.project} (idle ${d.idleHours} h)`, clip(`${about} · resume: reaper --status`, 240)]
}

export async function applyPlan(plan, sys) {
  const home = sys.home
  const results = []
  for (const d of plan.decisions) {
    if (d.action === 'close' || d.action === 'stop') {
      const topic = Object.fromEntries(['title', 'lastPrompt', 'lastStatus'].filter(key => d[key]).map(key => [key, d[key]]))
      appendLog(home, {
        time: new Date(sys.now()).toISOString(), kind: 'session', account: d.account, name: d.name, project: d.project,
        idleHours: d.idleHours, rssMb: mb(d.rssKb), pid: d.pid, sessionId: d.sessionId, resume: d.resume, ...topic,
      })
      // A background session is stopped through Claude Code, never signalled: a failed stop is reported.
      const result = d.action === 'stop'
        ? (sys.stopBackground(d.configDir, d.backgroundId) && await waitGone(sys, d.pid, 10000) ? 'stopped (claude stop)' : 'stop failed')
        : await closeSession(sys, d.pid)
      if (result.startsWith('closed') || result.startsWith('stopped')) sys.notify?.(...closeNotice(d))
      results.push({ ...d, result })
    } else if (d.action === 'quit') {
      appendLog(home, { time: new Date(sys.now()).toISOString(), kind: 'studio', rssMb: mb(d.rssKb), reason: d.reason })
      const asked = (d.pids ?? [d.pid]).filter(pid => sys.quitStudio(pid))
      results.push({ ...d, result: asked.length ? `quit requested (${asked.length})` : 'quit failed' })
    } else if (d.action === 'kill') {
      appendLog(home, { time: new Date(sys.now()).toISOString(), kind: d.kind, pid: d.pid, command: d.detail, cwd: d.cwd, rssMb: mb(d.rssKb), reason: d.reason })
      results.push({ ...d, result: await killOrphan(sys, d.pid) })
    }
  }
  mkdirSync(reaperDir(home), { recursive: true })
  writeFileSync(join(reaperDir(home), 'state.json'), `${JSON.stringify(plan.nextState)}\n`)
  appendLog(home, {
    time: new Date(sys.now()).toISOString(), kind: 'run', mode: plan.opts.makeRoom ? 'make-room' : 'apply',
    sessions: results.filter(r => r.kind === 'session').length,
    orphans: results.filter(r => r.kind === 'orphan-mcp' || r.kind === 'runaway').length,
    studio: results.some(r => r.kind === 'studio'), freedMb: plan.freeMb,
  })
  return results
}

// ---------- output ----------

/** The topic of a closed or closing session, one labelled line per known field. */
function topicLines(d, indent) {
  return [['about', d.title], ['you asked', d.lastPrompt], ['it ended', d.lastStatus]]
    .filter(([, value]) => value).map(([label, value]) => `${indent}${label}: ${value}`)
}

export function renderPlan(plan, results = null) {
  const lines = []
  const o = plan.opts
  const verb = plan.mode === 'apply' ? 'reaper' : 'reaper dry run'
  const swap = plan.swapMb == null ? '' : `, swap used ${Math.round(plan.swapMb / 1024 * 10) / 10} GB`
  lines.push(`${verb}${o.makeRoom ? ' (make-room)' : ''}: ${plan.sessionsLive} live sessions${swap}; sessions idle >= ${o.idleHours} h (fleet lanes ${o.fleetIdleHours} h), Studio idle >= ${o.studioIdleMin} min`)
  const acts = plan.decisions.filter(d => d.action !== 'skip')
  const skips = plan.decisions.filter(d => d.action === 'skip')
  const resultOf = d => results?.find(r => r.pid === d.pid && r.kind === d.kind)?.result ?? ''
  const who = d => (d.kind === 'session' ? `${d.account} ${d.name || d.pid} (${d.project})` : `${d.label} pid ${d.pid}`)
  if (!acts.length) lines.push('Nothing to close.')
  else {
    const width = Math.max(...acts.map(d => who(d).length)) + 2
    for (const d of acts) {
      const verb = { close: 'close', stop: 'stop ', quit: 'quit ', kill: 'kill ' }[d.action]
      lines.push(`  ${verb}  ${who(d).padEnd(width)} ${String(mb(d.rssKb)).padStart(5)} MB  ${d.reason}${resultOf(d) ? `  -> ${resultOf(d)}` : ''}`)
      lines.push(...topicLines(d, '         '))
    }
  }
  if (skips.length) {
    lines.push('Kept:')
    for (const d of skips) lines.push(`  keep   ${who(d)}  ${d.reason}`)
  }
  lines.push(`${plan.mode === 'apply' ? 'Freed' : 'Would free'} about ${plan.freeMb} MB.`)
  return lines.join('\n')
}

export function readLog(home) {
  try {
    return readFileSync(join(reaperDir(home), 'log.jsonl'), 'utf8').split('\n').filter(Boolean).flatMap(line => {
      try {
        const entry = JSON.parse(line)
        // A hand-written close (no kind, `at` for the time) still shows up in --status.
        return [entry.kind ? entry : { kind: 'session', time: entry.at, idleHours: '?', rssMb: '?', ...entry }]
      } catch {
        return []
      }
    })
  } catch {
    return []
  }
}

/** "2026-12-01 18:58" in the Mac's own time zone; the log keeps UTC. */
function localTime(stamp) {
  const date = new Date(stamp)
  if (Number.isNaN(date.getTime())) return String(stamp)
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function renderStatus(entries, { runs = 5, closed = 10 } = {}) {
  if (!entries.length) return 'No reaper runs logged yet.'
  const out = ['Last runs:']
  for (const e of entries.filter(x => x.kind === 'run').slice(-runs)) {
    out.push(`  ${localTime(e.time)}  ${e.mode}: ${e.sessions} sessions, ${e.orphans} orphans${e.studio ? ', Studio' : ''}, ~${e.freedMb} MB`)
  }
  if (out.length === 1) out.push('  (none, only individual closes)')
  out.push('Recently closed:')
  for (const e of entries.filter(x => x.kind === 'session').slice(-closed)) {
    out.push(`  ${localTime(e.time)}  ${e.account} ${e.name} idle ${e.idleHours} h, ${e.rssMb} MB`, ...topicLines(e, '      '), `      ${e.resume}`)
  }
  return out.join('\n')
}

// ---------- launchd ----------

export function templatePath() {
  return join(dirname(fileURLToPath(import.meta.url)), 'launchd', `${LABEL}.plist`)
}

const xml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function renderPlist(template, { node, script, home, path }) {
  const values = { NODE: node, SCRIPT: script, HOME: home, PATH: path, LOG: join(reaperDir(home), 'launchd.log') }
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (!(key in values)) throw new Error(`unknown placeholder {{${key}}} in the plist template`)
    return xml(values[key])
  })
}

export const agentPath = home => join(home, 'Library/LaunchAgents', `${LABEL}.plist`)

export function installAgent(sys, { template = readFileSync(templatePath(), 'utf8'), script = fileURLToPath(import.meta.url) } = {}) {
  const file = agentPath(sys.home)
  mkdirSync(dirname(file), { recursive: true })
  mkdirSync(reaperDir(sys.home), { recursive: true })
  writeFileSync(file, renderPlist(template, { node: sys.node, script, home: sys.home, path: sys.path }))
  const domain = `gui/${sys.uid()}`
  try {
    sys.exec('launchctl', ['bootout', `${domain}/${LABEL}`])
  } catch { /* not loaded yet */ }
  sys.exec('launchctl', ['bootstrap', domain, file])
  return file
}

export function uninstallAgent(sys) {
  const file = agentPath(sys.home)
  try {
    sys.exec('launchctl', ['bootout', `gui/${sys.uid()}/${LABEL}`])
  } catch { /* not loaded */ }
  rmSync(file, { force: true })
  return file
}

// ---------- command line ----------

export function parseArgs(argv) {
  const opts = { apply: false, makeRoom: false, json: false, install: false, uninstall: false, status: false, help: false }
  const given = {}
  const number = (flag, key) => {
    const value = Number(argv[argv.indexOf(flag) + 1])
    if (!Number.isFinite(value) || value < 0) throw new Error(`${flag} needs a number of at least 0`)
    given[key] = value
  }
  for (const arg of argv) {
    if (arg === '--apply') opts.apply = true
    else if (arg === '--make-room') opts.makeRoom = true
    else if (arg === '--json') opts.json = true
    else if (arg === '--install') opts.install = true
    else if (arg === '--uninstall') opts.uninstall = true
    else if (arg === '--status') opts.status = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--idle-hours') number(arg, 'idleHours')
    else if (arg === '--fleet-idle-hours') number(arg, 'fleetIdleHours')
    else if (arg === '--studio-idle-min') number(arg, 'studioIdleMin')
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`)
  }
  return { ...opts, ...DEFAULTS, ...(opts.makeRoom ? MAKE_ROOM : {}), ...given }
}

const HELP = `reaper: close idle Claude sessions, orphaned MCP servers and idle Roblox Studio.
  (no flags)            dry run: show what would close and the RAM it frees
  --apply               do it
  --make-room           pre-flight for a big Roblox test: sessions idle 30 min, fleet lanes 2 h, Studio as soon as no Roblox session is busy
  --idle-hours N        session idle threshold (default ${DEFAULTS.idleHours})
  --fleet-idle-hours N  idle threshold when a session in the same project is busy (default ${DEFAULTS.fleetIdleHours})
  --studio-idle-min N   minutes without a busy Roblox session before Studio quits (default ${DEFAULTS.studioIdleMin})
  --json                machine-readable output
  --install | --uninstall | --status   LaunchAgent every 20 min (--apply), or the last runs and closed sessions
                        with what each was doing and its resume line (each close also shows a macOS banner)
Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line; a trailing * matches a prefix, e.g. mm-*).`

export async function main(argv, sys = realSystem(), out = text => process.stdout.write(`${text}\n`)) {
  const opts = parseArgs(argv)
  if (opts.help) return out(HELP)
  if (opts.install) return out(`LaunchAgent ${LABEL} installed and loaded: ${installAgent(sys)}`)
  if (opts.uninstall) return out(`LaunchAgent ${LABEL} removed: ${uninstallAgent(sys)}`)
  if (opts.status) return out(opts.json ? JSON.stringify(readLog(sys.home), null, 2) : renderStatus(readLog(sys.home)))
  const plan = await buildPlan(opts, sys)
  const results = opts.apply ? await applyPlan(plan, sys) : null
  out(opts.json ? JSON.stringify({ ...plan, results }, null, 2) : renderPlan(plan, results))
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`reaper: ${error.message}\n`)
    process.exit(1)
  })
}
