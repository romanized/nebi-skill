import { describe, expect, mock, test } from 'claude-code/testing'

// Its own file: whether a run is unattended is kept per module load, and a file shares one load.
const CWD = '/Users/nebi/Documents/GitHub/shop'
const ok = () => ({ exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false })

describe('nebi-red-button in a run nobody watches', () => {
  test('claude -p: a destructive call is denied at once, with no hold file and no push; safe calls run', async ($, on) => {
    mock.clock(on, { now: 1_000_000 })
    mock.env(on, { HOME: '/Users/nebi' })
    const seen = { writes: [] as string[], pushed: [] as string[], ran: [] as string[] }
    on('session.start', (_, e) => ({ cwd: e.cwd }) as any)
    on('session.cwd', () => ({ value: CWD }))
    on('session.id', () => ({ value: 'sess-1' }))
    on('command.register', (_, e) => ({ value: { command: e.name } }) as any)
    on('fs.write', (_, e) => {
      seen.writes.push(e.path)
      return { value: undefined }
    })
    on('ui.log', () => ({ value: undefined }))
    on('ui.toast', () => ({ value: undefined }))
    on('process.run', async () => ({ value: ok() }))
    on('tool.call', (_, e) => {
      const call = e as unknown as { tool: string; command?: string; message?: string }
      if (call.tool === 'PushNotification') {
        seen.pushed.push(String(call.message))
        return { result: 'sent' } as any
      }
      seen.ran.push(String(call.command ?? call.tool))
      return { result: 'ran' } as any
    })

    await $.session.start({ surface: null, isInteractive: false, cwd: CWD } as any)
    const denied = await $.tool.call({ tool: 'Bash', command: 'rm -rf ~/src' } as any)
    expect(denied).toMatchObject({ deny: expect.stringContaining('in a run nobody is watching') })
    expect(denied).toMatchObject({ deny: expect.stringContaining('put the exact command in your final reply') })
    expect(await $.tool.call({ tool: 'Bash', command: 'rm -rf work' } as any)).toMatchObject({ deny: expect.stringContaining('`trash <path>`') })
    expect(seen.ran).toEqual([])
    expect(seen.writes).toEqual([])
    expect(seen.pushed).toEqual([])

    expect(await $.tool.call({ tool: 'Bash', command: 'ls' } as any)).toMatchObject({ result: 'ran' })
    expect(seen.ran).toEqual(['ls'])
  })
})
