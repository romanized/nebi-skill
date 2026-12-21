import { describe, expect, mock, test } from 'claude-code/testing'

const MIN = 60_000
const T0 = 1_790_930_000_000

// Its own file: a fresh load that has seen no request is what a hot reload leaves.
describe('nebi-keepwarm after a hot reload', () => {
  for (const [i, surface] of (['terminal', 'desktop'] as const).entries()) {
    test(`a warm cache still gets its ping, a big thread is still left to idle compaction, on ${surface}`, async ($, on) => {
      // Tests in one file share the load, so each starts hours after the last one's ping.
      const start = T0 + i * 600 * MIN
      const clock = mock.clock(on, { now: start })
      mock.env(on, { HOME: '/Users/n' })
      let forks = 0
      let tokens = 80_000
      on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
      on('session.end', (_: any, e: any) => ({ sessionId: e.sessionId }))
      on('session.id', () => ({ value: 'sess-1' }))
      on('settings.read', () => ({ value: {} }))
      on('ui.log', () => ({ value: undefined }))
      on('fs.write', () => ({ value: undefined }))
      on('fs.rename', () => ({ value: undefined }))
      // The last request ran 30 minutes before the reload.
      on('session.usage', () => ({
        value: { startedAt: T0, context: { tokens, window: 1_000_000 }, rateLimits: [], promptCache: { isWarm: clock.now() < start + 30 * MIN, expiresAt: start + 30 * MIN, ttl: '1h' } },
      }) as any)
      on('model.fork', () => {
        forks++
        return { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 0 } } } as any
      })

      await $.session.start({ surface, isInteractive: true, cwd: '/w' } as any)
      await clock.advance(19 * MIN)
      expect(forks).toBe(0)
      await clock.advance(MIN)
      expect(forks).toBe(1)

      // 50 minutes later the thread is big enough for idle compaction, by the reported size alone.
      tokens = 250_000
      await clock.advance(60 * MIN)
      expect(forks).toBe(1)
      await $.session.end({ reason: 'other', sessionId: 'sess-1' } as any)
    })
  }
})
