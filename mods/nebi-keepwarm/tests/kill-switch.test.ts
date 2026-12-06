import { describe, expect, mock, test } from 'claude-code/testing'

const MIN = 60_000

// Its own file: the mod memoises NEBI_MODS_OFF per load.
describe('nebi-keepwarm kill switch', () => {
  for (const surface of ['terminal', 'desktop'] as const) {
    test(`NEBI_MODS_OFF=nebi-keepwarm never pings or writes, on ${surface}`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_790_930_000_000 })
      mock.env(on, { HOME: '/Users/n', NEBI_MODS_OFF: 'nebi-quiet, nebi-keepwarm' })
      const seen = { forks: 0, writes: 0 }
      on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
      on('session.end', (_: any, e: any) => ({ sessionId: e.sessionId }))
      on('session.id', () => ({ value: 'sess-1' }))
      on('fs.write', () => {
        seen.writes++
        return { value: undefined }
      })
      on('model.fork', () => {
        seen.forks++
        return { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 0 } } }
      })
      on('turn.step', async function* (_: any, e: any) {
        yield { kind: 'stop', stopReason: 'end_turn', usage: null }
        return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
      } as any)

      await $.session.start({ surface, isInteractive: true, cwd: '/w' } as any)
      for await (const _ of ($ as any).turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 2 })) {
        // drained
      }
      await clock.advance(120 * MIN)
      expect(seen).toEqual({ forks: 0, writes: 0 })
      await $.session.end({ reason: 'other', sessionId: 'sess-1' } as any)
    })
  }
})
