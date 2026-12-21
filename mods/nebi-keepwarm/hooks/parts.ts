// Pure logic for nebi-keepwarm: when to ping, and the file the status line reads.
// No `$` here: the validator refuses `$` passed into an imported function.

const MINUTE = 60_000

/** How often the timer looks. */
export const CHECK_MS = MINUTE
/** The cache lifetime a ping keeps; a 5-minute cache is left to lapse. */
const CACHE_MS = 60 * MINUTE
/** Ping once the cache was last renewed this long ago: 10 minutes before the 1-hour cache expires. */
export const PING_AFTER_MS = 50 * MINUTE
/**
 * How long after the ping time a timer may still ping. Later than that the
 * entry may be gone (a laptop that slept through the window), and a ping that
 * misses re-sends the whole prefix uncached, the cost a keepalive exists to
 * avoid, so a late timer gives up instead.
 */
export const LATE_GRACE_MS = 7 * MINUTE
export const LATE_MS = PING_AFTER_MS + LATE_GRACE_MS
/** Pings per idle stretch by default: warm for about 4 h 50 min after the last real request. */
export const DEFAULT_PINGS = 4
const MAX_PINGS = 24
/** A fork that read fewer cached tokens than this found no entry: the cache had lapsed or the model changed. */
export const MIN_HIT_TOKENS = 1024
export const PING_PROMPT = 'Prompt-cache keepalive from the nebi-keepwarm mod. Nothing to do: reply with the single word ok.'

/**
 * Claude Code (2.1.336) compacts an idle main thread itself at 90% of its cache
 * hour (54 minutes) once the last request carried this many tokens, read from
 * CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS with a floor of 100k. A fork is not a
 * main-thread request, so a ping neither delays nor cancels that compaction:
 * pinging such a thread pays to keep a prefix that is replaced minutes later.
 */
const IDLE_COMPACT_MIN_TOKENS = 200_000
const IDLE_COMPACT_FLOOR = 100_000

export type Plan = 'wait' | 'ping' | 'cold'

/** The main thread's cache as `$.session.usage()` reports it: `promptCache`, absent before the first response. */
export type CacheReport = { isWarm: boolean; expiresAt?: number; ttl: '5m' | '1h' }

/**
 * What the timer does now. `lastCallAt` is the main thread's newest request
 * that read or wrote its cache (a real step or a ping that hit); null before
 * the first one this load. It decides only without a `report`, or after a ping:
 * a hit renewed the cache whether or not the report counts forks.
 */
export function plan(now: number, lastCallAt: number | null, pings: number, maxPings: number, pingAfterMs = PING_AFTER_MS, report?: CacheReport): Plan {
  if (report?.ttl === '5m') return 'cold'
  const reportedAt = report?.isWarm && report.expiresAt !== undefined ? report.expiresAt - CACHE_MS : null
  const renewedAt = report === undefined || (pings > 0 && (lastCallAt ?? 0) > (reportedAt ?? 0)) ? lastCallAt : reportedAt
  if (renewedAt === null) return report === undefined ? 'wait' : 'cold'
  const age = now - renewedAt
  if (age < pingAfterMs) return 'wait'
  if (age >= pingAfterMs + LATE_GRACE_MS || pings >= maxPings) return 'cold'

  return 'ping'
}

/** `NEBI_KEEPWARM_PINGS`: pings per idle stretch, 0 turns pinging off; default 4, at most 24. */
export function maxPingsFrom(raw: string | undefined): number {
  const value = Number.parseInt((raw ?? '').trim(), 10)
  if (!Number.isFinite(value)) return DEFAULT_PINGS

  return Math.min(Math.max(value, 0), MAX_PINGS)
}

/** `NEBI_KEEPWARM_AFTER_MIN`: minutes into the cache's hour to ping, 1 to 55; default 50. A short value is for proving a ping in a test session. */
export function pingAfterFrom(raw: string | undefined): number {
  const value = Number.parseInt((raw ?? '').trim(), 10)
  if (!Number.isFinite(value)) return PING_AFTER_MS

  return Math.min(Math.max(value, 1), 55) * MINUTE
}

/** Kill switch: `NEBI_MODS_OFF` names `all` or this mod. */
export function namesMod(raw: string | undefined, name: string): boolean {
  return (raw ?? '').split(',').some(part => part.trim() === 'all' || part.trim() === name)
}

/** Cached tokens a fork read, whatever arm it resolved to; 0 when it carried no usage. */
export function cachedTokens(result: unknown): number {
  const usage = (result as { usage?: { cache_read_input_tokens?: unknown } } | null)?.usage
  const read = usage?.cache_read_input_tokens

  return typeof read === 'number' && Number.isFinite(read) ? read : 0
}

/**
 * Output tokens a fork spent, its thinking included: Opus 5.5 always thinks, at the
 * session's effort, so a one-word ping is not free. 0 when it carried no usage.
 */
export function outputTokens(result: unknown): number {
  const out = (result as { usage?: { output_tokens?: unknown } } | null)?.usage?.output_tokens

  return typeof out === 'number' && Number.isFinite(out) ? out : 0
}

export const stateDir = (home: string) => `${home}/.claude/nebi/keepwarm`
export const statePath = (home: string, sessionId: string) => `${stateDir(home)}/${sessionId}.json`

/**
 * What `statusline.mjs` reads. `warmAt` is the newest moment the main thread's
 * cache was read or written (a real request or a ping that hit); `armed` says
 * another ping will come before it lapses.
 */
export type KeepwarmFile = {
  version: 1
  sessionId: string
  warmAt: number | null
  pings: number
  maxPings: number
  armed: boolean
  updatedAt: number
  /** Output tokens every answered ping spent since this load, thinking included. */
  pingOutputTokens: number
}

export function keepwarmFile(sessionId: string, warmAt: number | null, pings: number, maxPings: number, armed: boolean, now: number, pingOutputTokens = 0): KeepwarmFile {
  return { version: 1, sessionId, warmAt, pings, maxPings, armed, updatedAt: now, pingOutputTokens }
}

/** The idle-compaction size from CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS, as Claude Code reads it: default 200k, never under 100k. */
export function idleCompactMinFrom(raw: string | undefined): number {
  const value = Number.parseInt((raw ?? '').trim(), 10)

  return Math.max(IDLE_COMPACT_FLOOR, Number.isFinite(value) && value > 0 ? value : IDLE_COMPACT_MIN_TOKENS)
}

const truthy = (raw: string | undefined) => /^(1|true|yes|on)$/i.test((raw ?? '').trim())

/**
 * Whether Claude Code compacts idle sessions here: on unless compaction is off
 * (DISABLE_COMPACT, DISABLE_AUTO_COMPACT, `autoCompactEnabled: false`) or
 * `idleCompaction: false` is set.
 */
export function idleCompactionOn(settings: unknown, disableCompact: string | undefined, disableAutoCompact: string | undefined): boolean {
  if (truthy(disableCompact) || truthy(disableAutoCompact)) return false
  const merged = (settings ?? {}) as { autoCompactEnabled?: unknown; idleCompaction?: unknown }

  return merged.autoCompactEnabled !== false && merged.idleCompaction !== false
}
