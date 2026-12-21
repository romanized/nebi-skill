import { describe, expect, mock, test } from 'claude-code/testing'

import { DEFAULT_PINGS, LATE_MS, PING_AFTER_MS, cachedTokens, idleCompactMinFrom, idleCompactionOn, maxPingsFrom, outputTokens, pingAfterFrom, plan } from '../hooks/parts'

const HOME = '/Users/n'
const SESSION = 'sess-1'
const FILE = `${HOME}/.claude/nebi/keepwarm/${SESSION}.json`
const T0 = 1_790_930_000_000
const MIN = 60_000
const SUMMARY = [{ role: 'user', text: 'summary of the work so far', toolUses: [] }]

type World = {
  forks: string[]
  writes: string[]
  last: () => Record<string, unknown>
  cacheRead: number
  answered: boolean
  // The main thread's size each step reports, and the settings Claude Code runs under.
  context: number
  settings: Record<string, unknown>
  // What `$.session.usage()` reports of the cache: its lifetime (null: an engine
  // that reports none), when it expires, and whether a ping moves that.
  ttl: '5m' | '1h' | null
  expiresAt: number | null
  countsForks: boolean
  // Temporary files not yet renamed or removed; `isFull` breaks every write.
  temps: Map<string, string>
  isFull: boolean
}

// The engine beneath the mod: a clock, HOME, a file system that records the
// keepwarm file, and a fork that reports how much of the cache it read.
function world(on: any, settings: Record<string, unknown> = {}): World & { clock: ReturnType<typeof mock.clock> } {
  const clock = mock.clock(on, { now: T0 })
  mock.env(on, { HOME })
  const w: World = { forks: [], writes: [], last: () => ({}), cacheRead: 400_000, answered: true, context: 80_000, settings, ttl: '1h', expiresAt: null, countsForks: false, temps: new Map(), isFull: false }
  const renew = () => {
    w.expiresAt = clock.now() + (w.ttl === '5m' ? 5 : 60) * MIN
  }
  w.last = () => JSON.parse(w.writes[w.writes.length - 1] ?? '{}')
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.end', (_: any, e: any) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: SESSION }))
  // `writes` holds what landed: a temporary file renamed into place.
  on('fs.write', (_: any, e: any) => {
    w.temps.set(e.path, e.text)
    return w.isFull ? { deny: 'ENOSPC' } : { value: undefined }
  })
  on('fs.rename', (_: any, e: any) => {
    if (e.to === FILE) w.writes.push(w.temps.get(e.from) ?? '')
    w.temps.delete(e.from)
    return { value: undefined }
  })
  on('fs.remove', (_: any, e: any) => (w.temps.delete(e.path) ? { value: undefined } : { deny: 'ENOENT' }))
  on('session.usage', () => {
    const promptCache = w.ttl === null || w.expiresAt === null ? {} : { promptCache: { isWarm: w.expiresAt > clock.now(), expiresAt: w.expiresAt, ttl: w.ttl } }
    return { value: { startedAt: T0, context: { tokens: w.context, window: 1_000_000 }, rateLimits: [], ...promptCache } }
  })
  on('ui.log', () => ({ value: undefined }))
  on('settings.read', () => ({ value: w.settings }))
  on('session.compact', (_: any, e: any) => (e.trigger === 'manual' ? { skip: 'nothing to compact' } : { messages: SUMMARY }))
  on('model.fork', (_: any, e: any) => {
    w.forks.push(e.prompt)
    if (w.countsForks && w.answered && w.cacheRead > 0) renew()
    const usage = { input_tokens: 20, output_tokens: 2, cache_read_input_tokens: w.cacheRead, cache_creation_input_tokens: 0 }
    return { value: w.answered ? { isAnswered: true, text: 'ok', usage } : { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage } }
  })
  on('turn.step', async function* (_: any, e: any) {
    const usage = { model: 'claude-opus-5-5', input_tokens: 10, output_tokens: 50, cache_read_input_tokens: w.context - 10, cache_creation_input_tokens: 0 }
    if (e.agentId === undefined) renew()
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer: 'hi', toolUses: [], stopReason: 'end_turn', usage }
  } as any)

  return Object.assign(w, { clock })
}

// One model step that got a response, in the main loop or a sub-agent.
async function step($: any, agentId?: string) {
  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 2, ...(agentId === undefined ? {} : { agentId }) })
  for await (const _ of stream) {
    // drained
  }
}

describe('nebi-keepwarm plan', () => {
  test('waits under 50 minutes, pings inside the window, gives up when late or spent', () => {
    expect(plan(T0, null, 0, 4)).toBe('wait')
    expect(plan(T0 + PING_AFTER_MS - 1, T0, 0, 4)).toBe('wait')
    expect(plan(T0 + PING_AFTER_MS, T0, 0, 4)).toBe('ping')
    expect(plan(T0 + LATE_MS, T0, 0, 4)).toBe('cold')
    expect(plan(T0 + PING_AFTER_MS, T0, 4, 4)).toBe('cold')
    expect(plan(T0 + PING_AFTER_MS, T0, 0, 0)).toBe('cold')
    // A short ping time for a test session keeps the same grace.
    expect(plan(T0 + MIN, T0, 0, 1, MIN)).toBe('ping')
    expect(plan(T0 + 8 * MIN, T0, 0, 1, MIN)).toBe('cold')
  })

  test('the reported expiry decides: 10 minutes before it, never when cold or on a 5-minute cache', () => {
    const report = (left: number, ttl: '5m' | '1h' = '1h') => ({ isWarm: left > 0, expiresAt: T0 + left, ttl })
    const at = (cache: any, lastCallAt: number | null = null, pings = 0) => plan(T0, lastCallAt, pings, 4, PING_AFTER_MS, cache)
    expect(at(report(10 * MIN + 1))).toBe('wait')
    expect(at(report(10 * MIN))).toBe('ping')
    expect(at(report(3 * MIN))).toBe('cold')
    expect(at(report(0))).toBe('cold')
    expect(at({ isWarm: false, ttl: '1h' })).toBe('cold')
    expect(at(report(4 * MIN, '5m'))).toBe('cold')
    // The report wins over the last request this load saw, whichever is later.
    expect(at(report(10 * MIN), T0 - 40 * MIN)).toBe('ping')
    expect(at(report(0), T0 - 10 * MIN)).toBe('cold')
    // A ping that hit renewed the cache even where the report leaves forks out.
    expect(at(report(0), T0 - 10 * MIN, 1)).toBe('wait')
    expect(at(report(0), T0 - 50 * MIN, 1)).toBe('ping')
    expect(at(report(4 * MIN, '5m'), T0 - 50 * MIN, 1)).toBe('cold')
    // No report: timed from the last request, as before.
    expect(at(undefined)).toBe('wait')
    expect(at(undefined, T0 - 50 * MIN)).toBe('ping')
  })

  test('NEBI_KEEPWARM_AFTER_MIN parses with a default and bounds', () => {
    expect(pingAfterFrom(undefined)).toBe(PING_AFTER_MS)
    expect(pingAfterFrom('0')).toBe(MIN)
    expect(pingAfterFrom('2')).toBe(2 * MIN)
    expect(pingAfterFrom('90')).toBe(55 * MIN)
  })

  test('NEBI_KEEPWARM_PINGS parses with a default and bounds', () => {
    expect(maxPingsFrom(undefined)).toBe(DEFAULT_PINGS)
    expect(maxPingsFrom('junk')).toBe(DEFAULT_PINGS)
    expect(maxPingsFrom('0')).toBe(0)
    expect(maxPingsFrom('-3')).toBe(0)
    expect(maxPingsFrom('99')).toBe(24)
  })

  test('idle compaction: size from CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS, on unless switched off', () => {
    expect(idleCompactMinFrom(undefined)).toBe(200_000)
    expect(idleCompactMinFrom('150000')).toBe(150_000)
    expect(idleCompactMinFrom('5000')).toBe(100_000)
    expect(idleCompactMinFrom('junk')).toBe(200_000)
    expect(idleCompactionOn({}, undefined, undefined)).toBe(true)
    expect(idleCompactionOn({ idleCompaction: false }, undefined, undefined)).toBe(false)
    expect(idleCompactionOn({ autoCompactEnabled: false }, undefined, undefined)).toBe(false)
    expect(idleCompactionOn({}, '1', undefined)).toBe(false)
    expect(idleCompactionOn({}, undefined, 'true')).toBe(false)
    expect(idleCompactionOn(null, '0', undefined)).toBe(true)
  })

  test('cached tokens come from any fork arm', () => {
    expect(cachedTokens({ isAnswered: true, usage: { cache_read_input_tokens: 5 } })).toBe(5)
    expect(cachedTokens({ isAnswered: false, reason: 'nothing-to-fork' })).toBe(0)
    expect(cachedTokens(null)).toBe(0)
  })

  test('output tokens come from any fork arm', () => {
    expect(outputTokens({ isAnswered: true, usage: { output_tokens: 412 } })).toBe(412)
    expect(outputTokens({ isAnswered: false, reason: 'nothing-to-fork' })).toBe(0)
    expect(outputTokens(null)).toBe(0)
  })
})

describe('nebi-keepwarm', () => {
  for (const surface of ['terminal', 'desktop'] as const) {
    for (const cache of ['reported without pings', 'reported with pings', 'not reported']) test(`keeps an idle main thread warm, at most the cap, cache ${cache}, on ${surface}`, async ($, on) => {
      const w = world(on)
      w.countsForks = cache === 'reported with pings'
      if (cache === 'not reported') w.ttl = null
      await $.session.start({ surface, isInteractive: true, cwd: '/w' } as any)
      await step($)
      expect(w.last()).toMatchObject({ sessionId: SESSION, warmAt: T0, pings: 0, armed: true })

      await w.clock.advance(49 * MIN)
      expect(w.forks).toHaveLength(0)
      await w.clock.advance(1 * MIN)
      expect(w.forks).toHaveLength(1)
      expect(w.last()).toMatchObject({ warmAt: T0 + 50 * MIN, pings: 1, armed: true })

      // Three more pings, 50 minutes apart, then the cap ends the stretch.
      await w.clock.advance(49 * MIN)
      expect(w.forks).toHaveLength(1)
      await w.clock.advance(MIN)
      expect(w.forks).toHaveLength(2)
      await w.clock.advance(100 * MIN)
      expect(w.forks).toHaveLength(4)
      expect(w.last()).toMatchObject({ pings: 4, armed: false })
      await w.clock.advance(120 * MIN)
      expect(w.forks).toHaveLength(4)

      // A real request starts a new stretch.
      await step($)
      await w.clock.advance(50 * MIN)
      expect(w.forks).toHaveLength(5)
      await $.session.end({ reason: 'other', sessionId: SESSION } as any)
    })

    test(`a 5-minute cache gets no ping, on ${surface}`, async ($, on) => {
      const w = world(on)
      w.ttl = '5m'
      await $.session.start({ surface, isInteractive: true, cwd: '/w' } as any)
      await step($)
      expect(w.last()).toMatchObject({ warmAt: T0, pings: 0, armed: false })
      await w.clock.advance(120 * MIN)
      expect(w.forks).toHaveLength(0)

      // The next request caches for an hour: pinging starts.
      w.ttl = '1h'
      await step($)
      expect(w.last()).toMatchObject({ armed: true })
      await w.clock.advance(50 * MIN)
      expect(w.forks).toHaveLength(1)
      await $.session.end({ reason: 'other', sessionId: SESSION } as any)
    })

    test(`a write that fails leaves the old file and no temporary one, on ${surface}`, async ($, on) => {
      const w = world(on)
      await $.session.start({ surface, isInteractive: true, cwd: '/w' } as any)
      await step($)
      const landed = w.writes.length
      w.isFull = true
      await step($)
      expect(w.writes).toHaveLength(landed)
      expect(w.temps.size).toBe(0)
      w.isFull = false
      await step($)
      expect(w.writes).toHaveLength(landed + 1)
      await $.session.end({ reason: 'other', sessionId: SESSION } as any)
    })

    test(`sub-agent steps neither count as main requests nor reset the clock, on ${surface}`, async ($, on) => {
      const w = world(on)
      await $.session.start({ surface, isInteractive: true, cwd: '/w' } as any)
      await step($)
      await w.clock.advance(30 * MIN)
      await step($, 'agent-1')
      await w.clock.advance(20 * MIN)
      // 50 minutes after the main step, whatever the agents did.
      expect(w.forks).toHaveLength(1)
      await $.session.end({ reason: 'other', sessionId: SESSION } as any)
    })

    test(`a ping that finds no cache stops pinging until the next request, on ${surface}`, async ($, on) => {
      const w = world(on)
      await $.session.start({ surface, isInteractive: true, cwd: '/w' } as any)
      await step($)
      w.cacheRead = 0
      await w.clock.advance(50 * MIN)
      expect(w.forks).toHaveLength(1)
      await w.clock.advance(50 * MIN)
      expect(w.forks).toHaveLength(1)
      expect(w.last()).toMatchObject({ armed: false })

      w.cacheRead = 400_000
      await step($)
      await w.clock.advance(50 * MIN)
      expect(w.forks).toHaveLength(2)
      await $.session.end({ reason: 'other', sessionId: SESSION } as any)
    })

    test(`a thread big enough for idle compaction is left to it, on ${surface}`, async ($, on) => {
      const w = world(on)
      w.context = 250_000
      await $.session.start({ surface, isInteractive: true, cwd: '/w' } as any)
      await step($)
      expect(w.last()).toMatchObject({ armed: false })
      await w.clock.advance(120 * MIN)
      expect(w.forks).toHaveLength(0)

      // Smaller again (after a compaction): pinging resumes from the next request.
      w.context = 60_000
      await step($)
      expect(w.last()).toMatchObject({ armed: true })
      await w.clock.advance(50 * MIN)
      expect(w.forks).toHaveLength(1)
      await $.session.end({ reason: 'other', sessionId: SESSION } as any)
    })

    test(`with idleCompaction off a big thread is kept warm, on ${surface}`, async ($, on) => {
      const w = world(on, { idleCompaction: false })
      w.context = 250_000
      await $.session.start({ surface, isInteractive: true, cwd: '/w' } as any)
      await step($)
      expect(w.last()).toMatchObject({ armed: true })
      await w.clock.advance(50 * MIN)
      expect(w.forks).toHaveLength(1)
      await $.session.end({ reason: 'other', sessionId: SESSION } as any)
    })

    test(`a main-thread compaction ends the stretch; a skipped or sub-agent one does not, on ${surface}`, async ($, on) => {
      const w = world(on)
      await $.session.start({ surface, isInteractive: true, cwd: '/w' } as any)
      await step($)
      await ($ as any).session.compact({ trigger: 'manual', messages: SUMMARY })
      await ($ as any).session.compact({ trigger: 'auto', agentId: 'agent-1', messages: SUMMARY })
      await ($ as any).session.compact({ trigger: 'precompute', messages: SUMMARY })
      expect(w.last()).toMatchObject({ armed: true })
      await ($ as any).session.compact({ trigger: 'auto', messages: SUMMARY })
      expect(w.last()).toMatchObject({ armed: false })
      await w.clock.advance(120 * MIN)
      expect(w.forks).toHaveLength(0)
      await $.session.end({ reason: 'other', sessionId: SESSION } as any)
    })

    test(`an API error retries on the next minute, on ${surface}`, async ($, on) => {
      const w = world(on)
      await $.session.start({ surface, isInteractive: true, cwd: '/w' } as any)
      await step($)
      w.answered = false
      await w.clock.advance(50 * MIN)
      expect(w.forks).toHaveLength(1)
      w.answered = true
      await w.clock.advance(MIN)
      expect(w.forks).toHaveLength(2)
      expect(w.last()).toMatchObject({ pings: 1, armed: true })
      await $.session.end({ reason: 'other', sessionId: SESSION } as any)
    })
  }
})
