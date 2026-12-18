// Live Claude Code sessions on this Mac, read from every config folder's sessions/*.json
// (~/.claude, ~/.claude-max2 and so on). peers.mjs prints them; session-start.mjs and
// compact-guard.mjs import liveSessions() to name the sessions sharing a project or checkout.
// Plain file reads and a signal-0 probe per record: no process is started.
// A record counts as live when its pid answers and its socket file exists, so a
// stale record whose pid was reused by another program can still slip through.
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

const isAlive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/**
 * One entry per live session: { folder, pid, sessionId, cwd, name, status, socket }.
 * A sessions folder reached twice through a symlink is read once.
 */
export function liveSessions(home = homedir()) {
  const seen = new Set()
  const sessions = []
  for (const folder of readdirSync(home).filter(name => name.startsWith('.claude'))) {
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
      if (!record || typeof record !== 'object') continue
      const socket = record.messagingSocketPath
      if (!record.pid || !socket || !existsSync(socket) || !isAlive(record.pid)) continue
      sessions.push({
        folder,
        pid: record.pid,
        sessionId: typeof record.sessionId === 'string' ? record.sessionId : '',
        cwd: typeof record.cwd === 'string' ? record.cwd : '',
        name: typeof record.name === 'string' ? record.name : '',
        status: typeof record.status === 'string' ? record.status : '',
        socket,
      })
    }
  }
  return sessions
}

/**
 * True when the record is the session running this code: its session id, its messaging
 * socket (CLAUDE_CODE_MESSAGING_SOCKET) or its pid (a hook's parent process) matches.
 */
export function isSelf(session, { sessionId, socket = process.env.CLAUDE_CODE_MESSAGING_SOCKET, pid = process.ppid } = {}) {
  return Boolean((sessionId && session.sessionId === sessionId) || (socket && session.socket === socket) || session.pid === pid)
}

/**
 * The project a directory belongs to, by path alone (no git call): a worktree under
 * <parent>/.worktrees/<project>/<branch> or <repo>/.claude/worktrees/<name> counts as its project.
 */
export function projectKey(cwd) {
  const parts = resolve(cwd).split(sep).filter(Boolean)
  const shared = parts.lastIndexOf('.worktrees')
  if (shared >= 0 && parts[shared + 1]) return parts[shared + 1]
  const own = parts.findIndex((part, i) => i > 0 && part === '.claude' && parts[i + 1] === 'worktrees')
  if (own > 0) return parts[own - 1]
  return parts.at(-1) ?? ''
}

/**
 * Two directories in one project: the same project key, or one inside the other. The home
 * folder and the filesystem root hold every project, so a session there matches only itself.
 */
export function sameProject(a, b, home = homedir()) {
  if (!a || !b) return false
  const [x, y] = [resolve(a), resolve(b)]
  if (x === y) return true
  const broad = dir => dir === resolve(home) || dir === resolve(sep)
  if (broad(x) || broad(y)) return false
  return x.startsWith(y + sep) || y.startsWith(x + sep) || projectKey(x) === projectKey(y)
}

/** Named sessions first, by name; unnamed ones after, by pid. */
export const byName = (x, y) => (!x.name - !y.name) || x.name.localeCompare(y.name) || x.pid - y.pid

/** `"name" (status)`, or `an unnamed session (pid N, status)`; `clean` cuts and flattens the name. */
export function describe(session, clean = text => text) {
  const status = clean(session.status || 'status unknown').slice(0, 16)
  return session.name ? `"${clean(session.name)}" (${status})` : `an unnamed session (pid ${session.pid}, ${status})`
}
