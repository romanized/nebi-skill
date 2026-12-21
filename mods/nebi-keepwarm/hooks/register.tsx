// Nebi Keepwarm: keeps the main thread's prompt cache warm while the session
// waits on background sub-agents, a long command or Nebi himself.
//
// Claude Code caches the main thread's prompt for an hour (subscriber tier).
// Sub-agents have their own prefixes, so their work never refreshes it: in
// Nebi's transcripts (Dec 2026) a main thread idle over an hour while agents
// ran rebuilt its cache 60 times out of 60. Claude Code's own keepalive
// (`/v1/messages/cache_touch`) sits behind a server flag that is off here.
//
// So: 10 minutes before the expiry `$.session.usage()` reports, 50 minutes
// (NEBI_KEEPWARM_AFTER_MIN) into the cache's hour, one `$.model.fork` replays
// the main thread's last request with a one-line prompt. The API serves the prefix from
// the cache, which renews its hour; the fork adds nothing to the transcript.
// At most NEBI_KEEPWARM_PINGS (default 4) pings per idle stretch, so an
// abandoned session stops spending after about five hours; a real request
// starts a new stretch. A late timer (the laptop slept) or a ping that finds
// no cache gives up rather than pay for a rebuild nobody asked for. A 5-minute
// cache gets no ping at all, and an engine that reports no cache is timed from
// the last request this load saw.
//
// A thread big enough for Claude Code's idle compaction (200k tokens by
// default) is left to it: it compacts at 54 idle minutes whatever a ping does,
// so a ping there is wasted. Any compaction of the main thread also ends the
// stretch, since the prefix it kept warm is gone. Set `idleCompaction: false`
// to have such threads kept warm instead.
//
// It writes `~/.claude/nebi/keepwarm/<sessionId>.json` so `statusline.mjs`
// counts the cache timer from the latest ping and marks it armed (↻).
// It draws nothing. CONTRACT.md allows this one non-UI `$.model.fork`.
//
// Without this mod: the cache lapses an hour after the main thread's last
// request; the status line's cache timer still shows when.
import type { EngineInterface, Register } from 'claude-code'

import {
  CHECK_MS,
  MIN_HIT_TOKENS,
  PING_PROMPT,
  cachedTokens,
  idleCompactMinFrom,
  idleCompactionOn,
  keepwarmFile,
  maxPingsFrom,
  namesMod,
  outputTokens,
  pingAfterFrom,
  plan,
  statePath,
} from './parts'

const NAME = 'nebi-keepwarm'

// Module state: nothing is drawn, and after a hot reload clears it the reported
// expiry still says when to ping.
let config: { off: boolean; maxPings: number; pingAfterMs: number; idleCompactAt: number } | null = null
let lastCallAt: number | null = null
let pings = 0
// Output tokens answered pings spent this load: a fork leaves no transcript row to count them from.
let pingOutput = 0
let inFlight = false
let gaveUp = false
let timer: { cancel(): void } | null = null

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    if ((await settings($)).off) return result
    ensureTimer($)

    return result
  })

  // A main-loop step that got a response read or wrote the cache: a new stretch starts.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined || (await settings($)).off) return yield* next(e)

    const result = yield* next(e)
    if (result.stopReason !== null) {
      lastCallAt = await $.clock.now()
      pings = 0
      gaveUp = false
      ensureTimer($)
      await writeState($, (await nextStep($)) !== 'cold' && (await leftToIdleCompaction($)) === null)
    }

    return result
  })

  // A compacted main thread has a new prefix: nothing left worth keeping warm.
  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && e.trigger !== 'precompute' && result.skip === undefined && !(await settings($)).off) {
      gaveUp = true
      await writeState($, false)
      log($, 'main thread compacted; no pings until the next request')
    }

    return result
  })

  on('session.end', async ($, e, next) => {
    timer?.cancel()
    timer = null
    if (!(await settings($)).off) await writeState($, false)

    return next(e)
  })
}

async function settings($: EngineInterface) {
  if (config === null) {
    const off = namesMod(await $.env.get('NEBI_MODS_OFF').catch(() => undefined), NAME)
    // Verification sessions (nebi-mod-verify) never spend on pings unless the
    // run sets NEBI_KEEPWARM_PINGS itself, to prove a ping.
    const verify = (await $.env.get('NEBI_VERIFY').catch(() => undefined)) === '1'
    const pingsRaw = await $.env.get('NEBI_KEEPWARM_PINGS').catch(() => undefined)
    const maxPings = verify && pingsRaw === undefined ? 0 : maxPingsFrom(pingsRaw)
    const pingAfterMs = pingAfterFrom(await $.env.get('NEBI_KEEPWARM_AFTER_MIN').catch(() => undefined))
    // Unreadable settings count as Claude Code's default: idle compaction on.
    const idleOn = idleCompactionOn(
      await $.settings.read().catch(() => ({})),
      await $.env.get('DISABLE_COMPACT').catch(() => undefined),
      await $.env.get('DISABLE_AUTO_COMPACT').catch(() => undefined),
    )
    const idleCompactAt = idleOn ? idleCompactMinFrom(await $.env.get('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS').catch(() => undefined)) : Number.POSITIVE_INFINITY
    config = { off, maxPings, pingAfterMs, idleCompactAt }
  }

  return config
}

/** The main thread's size when Claude Code's idle compaction takes it before a ping would help, else null. */
async function leftToIdleCompaction($: EngineInterface): Promise<number | null> {
  const tokens = (await $.session.usage().catch(() => null))?.context.tokens ?? 0

  return tokens >= (await settings($)).idleCompactAt ? tokens : null
}

/** What to do now, by the cache Claude Code reports. */
async function nextStep($: EngineInterface) {
  const { maxPings, pingAfterMs } = await settings($)
  const report = (await $.session.usage().catch(() => null))?.promptCache

  return plan(await $.clock.now(), lastCallAt, pings, maxPings, pingAfterMs, report)
}

function ensureTimer($: EngineInterface) {
  if (timer === null) timer = $.clock.every(CHECK_MS, () => void tick($))
}

async function tick($: EngineInterface) {
  if (inFlight || gaveUp) return
  const step = await nextStep($)
  if (step === 'wait') return
  if (step === 'cold') {
    gaveUp = true
    await writeState($, false)

    return
  }

  const tokens = await leftToIdleCompaction($)
  if (tokens !== null) {
    gaveUp = true
    await writeState($, false)
    log($, `left to idle compaction: ${tokens} tokens`)

    return
  }

  inFlight = true
  try {
    const { maxPings } = await settings($)
    const reply = await $.model.fork({ prompt: PING_PROMPT })
    const read = cachedTokens(reply)
    if (reply.isAnswered) pingOutput += outputTokens(reply)
    if (reply.isAnswered && read >= MIN_HIT_TOKENS) {
      lastCallAt = await $.clock.now()
      pings += 1
      await writeState($, pings < maxPings)
      log($, `ping ${pings}/${maxPings}: ${read} cached tokens renewed, ${outputTokens(reply)} output tokens spent`)
    } else if (reply.isAnswered) {
      // It answered without the cache: the entry had lapsed or the model changed.
      gaveUp = true
      await writeState($, false)
      log($, 'ping found no cache; stopping until the next request')
    } else {
      // nothing-to-fork, an API error or an abort: try again on the next tick.
      log($, `ping not sent: ${reply.reason}`)
    }
  } catch (error) {
    log($, `ping failed: ${String(error)}`)
  } finally {
    inFlight = false
  }
}

// Written beside the file and renamed over it, so a reader meets the old file or
// the new one, never half of one. Readers take only names ending in .json, and
// the random part keeps two writes in flight apart.
async function replaceFile($: EngineInterface, path: string, text: string) {
  const temp = `${path}.${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    await $.fs.write(temp, text)
    await $.fs.rename(temp, path)
  } catch (error) {
    await $.fs.remove(temp).catch(() => undefined)
    throw error
  }
}

async function writeState($: EngineInterface, armed: boolean) {
  try {
    const home = (await $.env.get('HOME').catch(() => undefined)) ?? ''
    const sessionId = await $.session.id()
    if (home === '' || sessionId === '') return
    const { maxPings } = await settings($)
    const file = keepwarmFile(sessionId, lastCallAt, pings, maxPings, armed && maxPings > 0, await $.clock.now(), pingOutput)
    await replaceFile($, statePath(home, sessionId), `${JSON.stringify(file, null, 2)}\n`)
  } catch {
    // The status line falls back to the transcript: a failed write is harmless.
  }
}

function log($: EngineInterface, text: string) {
  try {
    $.ui.log(`[${NAME}] ${text}`, { to: 'debug' })
  } catch {
    // logging is best-effort
  }
}
