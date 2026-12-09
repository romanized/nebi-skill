import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { describeLock, isQuoted, lockAfter, lockLabel, modelsAdded, namesModel, parseLock, roleOf, wordsAfter } from '../hooks/parse'

const CASES: [string, Record<string, string>][] = [
  ['use sonnet for scouts', { scout: 'sonnet' }],
  ['sonnet scouts', { scout: 'sonnet' }],
  ['fable checker', { checker: 'fable' }],
  ['all agents on haiku', { all: 'haiku' }],
  ['use opus sub-agents', { all: 'opus' }],
  ['scouts on haiku, fable checkers', { scout: 'haiku', checker: 'fable' }],
  ['Opus 5.5 builders, Sonnet 5 scouts', { builder: 'opus', scout: 'sonnet' }],
  ['reviewers: fable', { checker: 'fable' }],
  ['put the fleet on sonnet please', { all: 'sonnet' }],
  ['use haiku for the workers and opus for everyone else', { builder: 'haiku', all: 'opus' }],
  ['Use Sonnet for scouts. Then build the landing page.', { scout: 'sonnet' }],
  ['spin up two haiku sub agents', { all: 'haiku' }],
  ['use sonnet 5 for scouts and opus 5.5 for the checker', { scout: 'sonnet', checker: 'opus' }],
  ['fable checker, then later: fable scouts, no wait, haiku scouts', { checker: 'fable', scout: 'haiku' }],
  ['switch the scouts to haiku', { scout: 'haiku' }],
  ['move scouts to haiku', { scout: 'haiku' }],
  ['scout model: haiku', { scout: 'haiku' }],
  ['set scouts to haiku', { scout: 'haiku' }],
  ["it's fine, set scouts to haiku", { scout: 'haiku' }],
  // Talk about models, not an instruction: comparisons, prices, quotes, questions.
  ['sonnet scouts are cheaper than opus scouts', {}],
  ['haiku agents cost less, right?', {}],
  ["the test case 'sonnet scouts' fails", {}],
  ['the test case `sonnet scouts` fails', {}],
  ['compare opus agents vs sonnet agents', {}],
  ['compare opus agents vs. sonnet agents', {}],
  ['why did the haiku scouts miss it?', {}],
  ['are haiku scouts enough, or should I use sonnet?', {}],
  // Not a lock: no agent word, a poem, or a negation.
  ['write the sonnet poem', {}],
  ['a haiku about cats', {}],
  ['use opus', {}],
  ['use haiku', {}],
  ["don't use opus for scouts", {}],
  ['write a sonnet for my agents', {}],
  ['the opus is long, read it slowly', {}],
  // A choice between models, left to the lead: not a lock.
  ['mix in a small batch of opus or sonnet agents to work with each other', {}],
  ['agents on opus or sonnet, your pick', {}],
  ['sonnet/opus scouts', {}],
  ['opus or sonnet for scouts', {}],
  ['opus or sonnet agents, and fable checkers', { checker: 'fable' }],
  // Two models named together are a mix the lead splits: not a lock either.
  ['do the creative direction with opus and fable agents', {}],
  ['use opus and sonnet agents', {}],
  ['sonnet & opus scouts', {}],
  ['opus + fable workers', {}],
  ['agents on opus and fable', {}],
  // "and" between two separate role bindings still binds both.
  ['use sonnet for scouts and opus for the checker', { scout: 'sonnet', checker: 'opus' }],
  // One agent for one job is the lead's dispatch, not a lock on a role. The first two are the
  // prompts that locked 2025-portfolio (2026-12-05) and CS-Momentum-Web (2026-12-06) to Fable.
  ['For all of the task calls, again, maybe a Fable agent: when he does the creative direction, he just chooses.', {}],
  ['Then when it makes sense, and a Fable agent agrees on everything, and he prompts, and the whole workflow for later', {}],
  ['A fresh Fable checker reviews the combined result before G4.', {}],
  ['and a separate Fable checker re-verifies every load-bearing claim against primary sources', {}],
  ['the console button in game it selfs let a opus agent check on that', {}],
  ['in that session i want the opus 4.6 agent to use sub-agents to tackle on every task', {}],
  ['scouts on haiku and a fable checker', { scout: 'haiku' }],
  ['one sonnet scout', {}],
  ['an agent on fable', {}],
  // A hedge leaves the pick to the lead.
  ['maybe use sonnet scouts', {}],
  ['perhaps fable agents', {}],
  ['fable agents if needed', {}],
  ['both sessions will be opus 5.5 leaders and should use fable 5.2 sub-agents whenever its needed per task', {}],
  ['Use Fable 5.2 sub-agents whenever a task needs one, and pass `model: "fable"` on every Agent call.', { all: 'fable' }],
  // A binding scoped to one job is that job's dispatch.
  ['use fable agents for the creative direction', {}],
  ['sonnet scouts to map the repo', {}],
  ['agents on fable while he does the hero', {}],
  ['use fable sub-agents where the brief says so', {}],
  ['fable agents only for the final sweep', {}],
  // ...but the rest, the project, now, or an effort are no single job.
  ['use opus sub-agents for the rest of it', { all: 'opus' }],
  ['opus agents for this project', { all: 'opus' }],
  ['opus agents for now', { all: 'opus' }],
  ['some help of opus 5.5 agents on medium', { all: 'opus' }],
  ['all agents on opus', { all: 'opus' }],
  ['all sub-agents on fable', { all: 'fable' }],
  ['every agent on fable for the rest of the session', { all: 'fable' }],
  // Role-wide wording still locks: plural roles, the role assigned, and a role list.
  ['fable checkers', { checker: 'fable' }],
  ['the checker on fable', { checker: 'fable' }],
  ['- Builders and checkers run on Opus 5.5; Mythos only for the sweep.', { builder: 'opus', checker: 'opus' }],
  ['opus builders and checkers', { builder: 'opus', checker: 'opus' }],
  ['- Sub-agents run Fable 5.2: pass `model: "fable"` on every Agent call.', { all: 'fable' }],
  // A report of what agents did or do is no order (2026-12-06 audit, L1 F1). Each of the first
  // three locked the whole fleet to Fable; the third is a session's complaint Nebi might paste.
  ['Fable sub-agents used 1.7B tokens', {}],
  ['the mod pinned every agent to Fable', {}],
  ['The Fable lock. It still sends every agent to Fable.', {}],
  ['In the last 3 days Fable sub-agents used 938M tokens in 2025-portfolio', {}],
  ['the lock is sending all agents to fable', {}],
  ['all my agents are running fable', {}],
  ['every agent this round ran on Fable', {}],
  ['it probably launched huge fable waves on things that arent needed', {}],
  ['why are all my agents running on fable', {}],
  ['stop using fable agents for everything', {}],
  // Taking a model away, an opinion of it, or the mod's own words read back are no order
  // (2026-12-06 review: each of these locked the whole fleet to fable in 0.3.0).
  ['get rid of the fable agents', {}],
  ['turn off fable agents', {}],
  ['kill the fable agents', {}],
  ['too many fable agents', {}],
  ['fable agents are too slow', {}],
  ["Fable agents aren't needed; use one only if something genuinely calls for it", {}],
  ['fable agents arent needed for this', {}],
  ['fable agents are no longer needed', {}],
  ['use opus agents instead of fable agents', { all: 'opus' }],
  ['Model Lock: agents→fable', {}],
  ['🔒 fable agents', {}],
  ['the footer says fable agents', {}],
  ['remove the lock on fable agents', {}],
  ['I think the scouts on sonnet thing is broken', {}],
  ['set the model lock to opus agents', { all: 'opus' }],
  // ...while an order keeps its verb up front, or none: these still lock.
  ['keep using sonnet scouts', { scout: 'sonnet' }],
  // Nebi's order this session: "only" names every agent, an effort may sit before the role, a
  // time ("when everything is done") is no job, and Mythos is no model this mod locks.
  [
    'execute and test them with sub-agents if needed only opus 5.5 xhigh agents when everything is done mythos look at all of the changes',
    { all: 'opus' },
  ],
  ['opus agents while working on the hero', {}],
]

// The two prompts that set the Fable locks, as Nebi sent them (the model sentences and their neighbours).
const PORTFOLIO = `These are the changes for now. Again I will get you the projects list. This is not important because I don't care if it's with these now.
For all of the task calls, again, maybe a Fable agent: when he does the creative direction, he just chooses. I'll tell you later what is off. Again I don't need to choose these kinds of things. Just go with whatever is the best and recommended. I want a super creative website that is different from others.`
const MOMENTUM = `Hence why Mythos and some Fable sweeps that you can also launch are very important sometimes to catch these mistakes. We have to work in an organized way and more.
Do not spend all of the credits in the sense that we make 17 mistakes and are redoing it. It has to be written down. Then when it makes sense, and a Fable agent agrees on everything, and he prompts, and the whole workflow for later (because at the beginning we'll mess up the later stuff, all these kinds of things), it has to just be thought of before we do anything immediately.`
const TOOL = 'mcp__nebi-model-lock__model_lock'

const SPAWN = {
  tool_use_id: 'tu1',
  prompt: 'do the thing',
  description: 'map the repo',
  subagentType: 'nebi-scout',
  provider: { plugin: 'engine', tier: 'core' },
  parentModel: 'claude-opus-5-5',
  background: true,
  fork: false,
}

const MODES = { plugin: 'nebi-model-lock', component: 'SessionMode', props: { modes: ['plan'] } } as const

const HINT = {
  plugin: 'nebi-model-lock',
  component: 'PromptHint',
  props: { isDraft: false, isWorking: false, hint: '? for shortcuts', tail: 'beacon' },
} as const

const say = (text: string) => ({ text, origin: { kind: 'composer' }, wait: false }) as any

// The engine beneath the plugin: records spawns, toasts and commands, draws the
// footer's labels joined as the engine joins them (or a hint's tail).
function engine(on: On, env: Record<string, string> = {}) {
  const spawned: (string | undefined)[] = []
  const toasts: string[] = []
  const commands: string[] = []
  const tools: string[] = []
  // How many notes were already appended when each prompt entered the session.
  const notesAtPrompt: number[] = []
  mock.env(on, env)
  const session = mock.session(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => {
    commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('tool.register', (_, e) => {
    tools.push(e.name)
    return { value: { tool: `mcp__nebi-model-lock__${e.name}` } }
  })
  on('tool.offer', () => ({ isOffered: true }))
  on('prompt.submit', (_, e) => {
    notesAtPrompt.push(session.appended().length)
    return { text: e.text }
  })
  on('agent.spawn', (_, e) => {
    spawned.push(e.model)
    return { model: e.model ?? 'agent-default', agentId: `a${spawned.length}` }
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.render', ($, e) => {
    const props = e.props as { modes?: readonly string[]; tail?: string }
    const text = e.component === 'SessionMode' ? (props.modes ?? []).join(' & ') : String(props.tail ?? '')

    return $.ui.resolve(e).Text({ children: [text] })
  })

  const notes = () => session.appended().map(row => row.message.content.map(block => ('text' in block ? block.text : '')).join(''))

  return { spawned, toasts, commands, tools, notes, notesAtPrompt }
}

describe('nebi-model-lock', () => {
  test('the parser binds models to roles and ignores everything else', async () => {
    for (const [text, expected] of CASES) expect(parseLock(text), text).toEqual(expected)
    expect(roleOf('nebi-scout')).toBe('scout')
    expect(roleOf('Explore')).toBe('scout')
    expect(roleOf('nebi-checker')).toBe('checker')
    expect(roleOf('general-purpose')).toBe('builder')
    expect(roleOf('someplugin:nebi-scout')).toBe('scout')
    expect(roleOf('code-reviewer')).toBe('checker')
    expect(roleOf('claude-security:reviewer')).toBe('checker')
    expect(roleOf('security-audit')).toBe('checker')
    expect(roleOf('verifier')).toBe('checker')
    expect(roleOf('Plan')).toBe('scout')
    expect(roleOf('')).toBe('builder')
    expect(describeLock({ scout: 'sonnet', checker: 'fable' })).toBe('scouts→sonnet · checker→fable')
  })

  test("the lead's quote must be three or more of Nebi's own words, in order", () => {
    const prompts = ['Just use Fable whenever it is needed, but again, be mindful of when it’s needed.']
    expect(isQuoted("be mindful of when it's needed", prompts)).toBe(true)
    expect(isQuoted('BE  mindful, of when', prompts)).toBe(true)
    expect(isQuoted('be mindful', prompts)).toBe(false)
    expect(isQuoted('use opus for everything', prompts)).toBe(false)
    expect(isQuoted('mindful be of', prompts)).toBe(false)
    expect(isQuoted('when it is needed', [])).toBe(false)
    // The clause a Model Lock note quotes ("subagents", as the parser keeps it) is his words too.
    expect(isQuoted('use opus subagents for the rest', ['Use opus sub-agents for the rest'])).toBe(true)
    expect(isQuoted('opus sub agents for', ['use opus subagents for the rest'])).toBe(true)
    expect(wordsAfter({ scout: 'sonnet scouts' }, 'all agents on opus')).toEqual({ all: 'all agents on opus' })
    expect(wordsAfter({ scout: 'sonnet scouts' }, 'fable checkers')).toEqual({ scout: 'sonnet scouts', checker: 'fable checkers' })
  })

  test('a set must name each model it adds; narrowing to what already holds adds none', () => {
    expect(namesModel('Use Fable 5.2 for the checkers', 'fable')).toBe(true)
    expect(namesModel("fable's fine for reviews", 'fable')).toBe(true)
    expect(namesModel('pass claude-fable-5-2 on every call', 'fable')).toBe(true)
    expect(namesModel('opus5.5 everywhere', 'opus')).toBe(true)
    expect(namesModel('read me the fables', 'fable')).toBe(false)
    expect(namesModel('Fable only for checkers', 'opus')).toBe(false)
    expect(modelsAdded({}, { scout: 'sonnet' })).toEqual(['sonnet'])
    expect(modelsAdded({ all: 'fable' }, { checker: 'fable' })).toEqual([])
    expect(modelsAdded({ all: 'fable' }, { all: 'opus', checker: 'fable' })).toEqual(['opus'])
    expect(modelsAdded({ scout: 'sonnet' }, { scout: 'sonnet', checker: 'fable', all: 'opus' })).toEqual(['fable', 'opus'])
  })

  test('a lock for all agents replaces the older role locks; one for the rest adds to them (F12)', () => {
    const scouts = lockAfter({}, 'scouts on sonnet')
    expect(scouts).toEqual({ scout: 'sonnet' })
    expect(lockAfter(scouts, 'all agents on opus')).toEqual({ all: 'opus' })
    expect(lockAfter({ scout: 'sonnet', checker: 'fable' }, 'use opus for every agent')).toEqual({ all: 'opus' })
    expect(lockAfter(scouts, 'all agents on opus, haiku scouts')).toEqual({ all: 'opus', scout: 'haiku' })
    expect(lockAfter({}, 'sonnet scouts, then all agents on opus')).toEqual({ all: 'opus' })
    expect(lockAfter(scouts, 'use opus sub-agents for the rest')).toEqual({ scout: 'sonnet', all: 'opus' })
    expect(lockAfter(scouts, 'opus for everyone else')).toEqual({ scout: 'sonnet', all: 'opus' })
    expect(lockAfter(scouts, 'fable checker')).toEqual({ scout: 'sonnet', checker: 'fable' })
  })

  test('the footer label is one short phrase of at most 20 cells', () => {
    expect(lockLabel({})).toBe('')
    expect(lockLabel({ scout: 'sonnet' })).toBe('🔒 sonnet scouts')
    expect(lockLabel({ checker: 'fable', scout: 'sonnet' })).toBe('🔒 sonnet scouts +1')
    expect(lockLabel({ all: 'haiku' })).toBe('🔒 haiku agents')
    // The longest phrase with a count is cut to fit; 🔒 counts two cells, as its two units.
    expect(lockLabel({ builder: 'sonnet', all: 'opus' })).toBe('🔒 sonnet builde… +1')
    for (const builder of ['opus', 'sonnet', 'haiku', 'fable'] as const) {
      expect(lockLabel({ scout: builder, checker: builder, builder, all: builder }).length).toBeLessThanOrEqual(20)
      expect(lockLabel({ builder, all: builder }).length).toBeLessThanOrEqual(20)
    }
  })

  for (const surface of ['terminal', 'desktop'] as const) {
    test(`a named model holds every spawn of its role, with one toast per change, on ${surface}`, async ($, on) => {
      const { spawned, toasts } = engine(on)
      await $.session.start({ surface, isInteractive: true, cwd: '/work' } as any)

      // Nothing locked yet: the spawn passes untouched.
      await $.agent.spawn({ ...SPAWN } as any)
      expect(spawned).toEqual([undefined])

      // A notification naming models is not the person speaking.
      await $.prompt.submit({ text: 'all agents on haiku', origin: { kind: 'task-notification' }, wait: false } as any)
      await $.agent.spawn({ ...SPAWN } as any)
      expect(spawned[1]).toBeUndefined()

      // The person names models: scouts and the checker are rewritten.
      await $.prompt.submit(say('scouts on sonnet, fable checkers, go'))
      await $.agent.spawn({ ...SPAWN } as any)
      await $.agent.spawn({ ...SPAWN, description: 'review the diff', subagentType: 'nebi-checker', model: 'haiku' } as any)
      expect(spawned.slice(2)).toEqual(['sonnet', 'fable'])

      // A spawn that already names the locked model is left alone.
      await $.agent.spawn({ ...SPAWN, model: 'sonnet' } as any)
      expect(spawned[4]).toBe('sonnet')

      // Builders are not locked yet; a later prompt adds them without touching scouts.
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose' } as any)
      expect(spawned[5]).toBeUndefined()
      await $.prompt.submit(say('use opus sub-agents for the rest'))
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose' } as any)
      await $.agent.spawn({ ...SPAWN } as any)
      expect(spawned.slice(6)).toEqual(['opus', 'sonnet'])

      // ocx- agents are pinned by their proxy and forks inherit: never touched.
      await $.agent.spawn({ ...SPAWN, subagentType: 'ocx-gpt-5-5', model: 'haiku' } as any)
      await $.agent.spawn({ ...SPAWN, subagentType: 'fork', fork: true } as any)
      expect(spawned.slice(8)).toEqual(['haiku', undefined])

      // /lock prints it as plain text, /lock off clears it, and spawns pass untouched again.
      expect((await $.command.run({ command: 'lock', args: '' } as any)).text).toBe('Model Lock: scouts→sonnet · checker→fable · agents→opus')
      expect((await $.command.run({ command: 'lock', args: 'off' } as any)).text).toMatch(/^Model Lock off/)
      await $.agent.spawn({ ...SPAWN } as any)
      expect(spawned[10]).toBeUndefined()
      expect((await $.command.run({ command: 'lock', args: '' } as any)).text).toMatch(/^Model Lock is off\./)

      // /lock with a phrase sets it directly.
      expect((await $.command.run({ command: 'lock', args: 'haiku scouts' } as any)).text).toBe('Model Lock: scouts→haiku')

      // Each prompt that changed the lock raised one toast; holding, /lock and /lock off raised none.
      expect(toasts).toEqual([
        'Model Lock set from your words: scouts→sonnet · checker→fable. You said “scouts on sonnet”, “fable checkers”',
        'Model Lock set from your words: scouts→sonnet · checker→fable · agents→opus. You said “use opus subagents for the rest”',
      ])
    })

    test(`after "scouts on sonnet", "all agents on opus" moves nebi-scout to opus, on ${surface}`, async ($, on) => {
      const { spawned } = engine(on)
      await $.session.start({ surface, isInteractive: true, cwd: '/work' } as any)
      await $.prompt.submit(say('scouts on sonnet'))
      await $.agent.spawn({ ...SPAWN } as any)
      await $.prompt.submit(say('all agents on opus'))
      await $.agent.spawn({ ...SPAWN } as any)
      await $.agent.spawn({ ...SPAWN, subagentType: 'nebi-checker' } as any)
      expect(spawned).toEqual(['sonnet', 'opus', 'opus'])
      expect((await $.command.run({ command: 'lock', args: '' } as any)).text).toBe('Model Lock: agents→opus')
    })

    test(`the lock is one footer label while it holds, and no hint tail, on ${surface}`, async ($, on) => {
      engine(on)
      await $.session.start({ surface, isInteractive: true, cwd: '/work' } as any)

      // No lock: the footer is the engine's.
      let footer = await $.ui.mount({ ...MODES, surface } as any)
      expect(await footer.find({ type: 'Text', text: /^plan$/ })).toBeDefined()
      await footer.unmount()

      // A lock appends one label after the others, once.
      await $.prompt.submit(say('sonnet scouts'))
      footer = await $.ui.mount({ ...MODES, surface } as any)
      expect(await footer.find({ type: 'Text', text: /^plan & 🔒 sonnet scouts$/ })).toBeDefined()
      await footer.unmount()

      // A second role adds a count, not a second label.
      await $.prompt.submit(say('and fable checkers'))
      footer = await $.ui.mount({ ...MODES, surface } as any)
      expect(await footer.find({ type: 'Text', text: /^plan & 🔒 sonnet scouts \+1$/ })).toBeDefined()
      await footer.unmount()

      // The hint line is not this mod's: its tail stays as another hook left it.
      const hint = await $.ui.mount({ ...HINT, surface } as any)
      expect(await hint.find({ type: 'Text', text: /^beacon$/ })).toBeDefined()
      await hint.unmount()

      // Cleared: the label goes.
      await $.command.run({ command: 'lock', args: 'off' } as any)
      footer = await $.ui.mount({ ...MODES, surface } as any)
      expect(await footer.find({ type: 'Text', text: /^plan$/ })).toBeDefined()
      await footer.unmount()
    })

    test(`the prompts that locked two sessions to Fable lock nothing now, on ${surface}`, async ($, on) => {
      const { spawned, notes } = engine(on)
      await $.session.start({ surface, isInteractive: true, cwd: '/work' } as any)
      for (const prompt of [PORTFOLIO, MOMENTUM]) await $.prompt.submit(say(prompt))
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose' } as any)
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose', model: 'opus' } as any)
      await $.agent.spawn({ ...SPAWN, subagentType: 'nebi-checker', model: 'fable' } as any)
      expect(spawned).toEqual([undefined, 'opus', 'fable'])
      expect(notes()).toEqual([])
      expect((await $.command.run({ command: 'lock', args: '' } as any)).text).toMatch(/^Model Lock is off\./)
      const footer = await $.ui.mount({ ...MODES, surface } as any)
      expect(await footer.find({ type: 'Text', text: /^plan$/ })).toBeDefined()
      await footer.unmount()
    })

    test(`the lead hears once when the lock overrides its model, and clears it with Nebi's words, on ${surface}`, async ($, on) => {
      const { spawned, toasts, tools, notes } = engine(on)
      await $.session.start({ surface, isInteractive: true, cwd: '/work' } as any)
      expect(tools).toEqual(['model_lock'])
      await $.prompt.submit(say('all agents on fable'))
      // The lead heard of the lock when it was set (the next test covers that note).
      expect(notes()).toHaveLength(1)
      const toastsAtLock = toasts.length

      // An explicit opus is still overridden (his named model wins), and the lead is told once.
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose', description: 'polish pass', model: 'opus' } as any)
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose', model: 'opus' } as any)
      expect(spawned).toEqual(['fable', 'fable'])
      expect(notes()).toHaveLength(2)
      expect(notes()[1]).toContain('"polish pass" runs on fable, not the opus you passed')
      expect(notes()[1]).toContain('“all agents on fable”')
      expect(notes()[1]).toContain(TOOL)

      // Show answers what holds and where it came from.
      const shown = await $.tool.call({ tool: TOOL, action: 'show' } as any)
      expect((shown as any).result).toBe('Model Lock: agents→fable. Set from all: “all agents on fable”.')

      // No quote, a quote too short, or words he never typed: refused, the lock stands.
      expect((await $.tool.call({ tool: TOOL, action: 'clear' } as any)).deny).toEqual(expect.any(String))
      expect((await $.tool.call({ tool: TOOL, action: 'clear', nebiSaid: 'on fable' } as any)).deny).toEqual(expect.any(String))
      expect((await $.tool.call({ tool: TOOL, action: 'clear', nebiSaid: 'use opus by default' } as any)).deny).toEqual(expect.any(String))
      // A sub-agent is never offered the tool, and its call is refused even with his words.
      expect((await $.tool.offer({ tool: TOOL, provider: { plugin: 'nebi-model-lock', tier: 'user' }, for: 'list', agentId: 'a1' } as any)).isOffered).toBe(false)
      expect((await $.tool.offer({ tool: TOOL, provider: { plugin: 'nebi-model-lock', tier: 'user' }, for: 'list' } as any)).isOffered).toBe(true)
      expect((await $.tool.call({ tool: TOOL, action: 'clear', nebiSaid: 'all agents on fable', agentId: 'a1' } as any)).deny).toEqual(expect.any(String))
      // A spawn with no model is told too, once: its type's default lost to the lock.
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose', description: 'map the hero' } as any)
      expect(spawned[2]).toBe('fable')
      expect(notes()).toHaveLength(3)
      expect(notes()[2]).toContain(`"map the hero" runs on fable, not its agent type's default`)
      expect(toasts).toHaveLength(toastsAtLock)

      // Nebi's later words, which the parser cannot read as a lock, let the lead clear it.
      await $.prompt.submit(say('Use Opus by default from now on and Fable only for the hardest review.'))
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose' } as any)
      expect(spawned[3]).toBe('fable')
      expect(notes()).toHaveLength(3)
      const cleared = await $.tool.call({ tool: TOOL, action: 'clear', nebiSaid: 'use Opus by default from now on' } as any)
      expect((cleared as any).result).toMatch(/^Model Lock off/)
      expect(toasts.slice(toastsAtLock)).toEqual(['Model Lock cleared by Claude. You said “use Opus by default from now on”'])
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose' } as any)
      expect(spawned[4]).toBeUndefined()
      expect((await $.command.run({ command: 'lock', args: '' } as any)).text).toBe(
        `Model Lock is off. Name models for roles in a prompt ("sonnet scouts", "fable checkers", "all agents on haiku"), or /lock <phrase>. /lock off clears it.\nClaude cleared it, from your words “use Opus by default from now on”.`,
      )
      const footer = await $.ui.mount({ ...MODES, surface } as any)
      expect(await footer.find({ type: 'Text', text: /^plan$/ })).toBeDefined()
      await footer.unmount()
    })

    test(`the lead narrows a lock to the role Nebi meant, on ${surface}`, async ($, on) => {
      const { spawned, toasts } = engine(on)
      await $.session.start({ surface, isInteractive: true, cwd: '/work' } as any)
      await $.prompt.submit(say('fable agents'))
      await $.prompt.submit(say('no wait, Fable only for checkers, the rest on the default'))
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose' } as any)
      expect(spawned).toEqual(['fable'])

      // A phrase with no role and model is refused; one that names them replaces the whole lock.
      expect((await $.tool.call({ tool: TOOL, action: 'set', models: 'fable please', nebiSaid: 'Fable only for checkers' } as any)).deny).toEqual(expect.any(String))
      const set = await $.tool.call({ tool: TOOL, action: 'set', models: 'fable checkers', nebiSaid: 'Fable only for checkers' } as any)
      expect((set as any).result).toBe('Model Lock: checker→fable. Nebi was shown the change.')
      expect(toasts.at(-1)).toBe('Model Lock set by Claude: checker→fable. You said “Fable only for checkers”')
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose' } as any)
      await $.agent.spawn({ ...SPAWN, subagentType: 'nebi-checker' } as any)
      expect(spawned.slice(1)).toEqual([undefined, 'fable'])
      const footer = await $.ui.mount({ ...MODES, surface } as any)
      expect(await footer.find({ type: 'Text', text: /^plan & 🔒 fable checker$/ })).toBeDefined()
      await footer.unmount()

      // /lock <phrase> from Nebi replaces the whole lock, as he means it.
      await $.prompt.submit(say('all agents on fable'))
      expect((await $.command.run({ command: 'lock', args: 'fable checker' } as any)).text).toBe('Model Lock: checker→fable')
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose' } as any)
      expect(spawned[3]).toBeUndefined()

      // /lock off from Nebi clears it and the note.
      await $.command.run({ command: 'lock', args: 'off' } as any)
      expect((await $.command.run({ command: 'lock', args: '' } as any)).text).toMatch(/^Model Lock is off\. Name models[^\n]*$/)
    })

    test(`a prompt that sets or changes the lock tells the lead and Nebi once, before any spawn, on ${surface}`, async ($, on) => {
      const { spawned, toasts, notes, notesAtPrompt } = engine(on)
      await $.session.start({ surface, isInteractive: true, cwd: '/work' } as any)

      // A notification naming models is not Nebi speaking: no lock, no note, no toast.
      await $.prompt.submit({ text: 'all agents on fable', origin: { kind: 'task-notification' }, wait: false } as any)
      expect(notes()).toEqual([])
      expect(toasts).toEqual([])

      // His words set it. The note is in before his prompt enters, so the lead reads the
      // words and the lock on the turn's first request, before any spawn; he sees one toast.
      await $.prompt.submit(say('Sonnet scouts, go.'))
      expect(spawned).toEqual([])
      expect(notesAtPrompt.at(-1)).toBe(1)
      expect(notes()).toHaveLength(1)
      expect(notes()[0]).toContain(`Model Lock set from Nebi's words “sonnet scouts”: it now holds scouts→sonnet.`)
      expect(notes()[0]).toContain(TOOL)
      expect(toasts).toEqual(['Model Lock set from your words: scouts→sonnet. You said “sonnet scouts”'])

      // Said again as it holds, or a prompt with no lock in it: no news, so no second note or toast.
      await $.prompt.submit(say('sonnet scouts'))
      await $.prompt.submit(say('now build the landing page'))
      expect(notes()).toHaveLength(1)
      expect(toasts).toHaveLength(1)

      // A change adds one of each, naming the whole lock that now holds.
      await $.prompt.submit(say('fable checkers'))
      expect(notes()[1]).toContain(`Model Lock set from Nebi's words “fable checkers”: it now holds scouts→sonnet · checker→fable.`)
      await $.prompt.submit(say('ok, all agents on opus'))
      expect(notes()).toHaveLength(3)
      expect(toasts.slice(1)).toEqual([
        'Model Lock set from your words: scouts→sonnet · checker→fable. You said “fable checkers”',
        'Model Lock set from your words: agents→opus. You said “all agents on opus”',
      ])

      // /lock is Nebi's own command, answered in its text: no note, no toast.
      expect((await $.command.run({ command: 'lock', args: 'fable checker' } as any)).text).toBe('Model Lock: checker→fable')
      expect(notes()).toHaveLength(3)
      expect(toasts).toHaveLength(3)
    })

    test(`set needs Nebi's words to name each model it adds; clear and narrowing do not, on ${surface}`, async ($, on) => {
      const { spawned, toasts } = engine(on)
      await $.session.start({ surface, isInteractive: true, cwd: '/work' } as any)
      await $.prompt.submit(say('all agents on fable'))
      await $.prompt.submit(say('Use Opus by default from now on and Fable only for the hardest review.'))
      const toastsBefore = toasts.length

      // Three of his words that never name opus cannot put the agents on opus.
      const refused = await $.tool.call({ tool: TOOL, action: 'set', models: 'opus agents', nebiSaid: 'only for the hardest review' } as any)
      expect((refused as any).deny).toContain('do not name opus')
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose' } as any)
      expect(spawned).toEqual(['fable'])

      // Words that name it can.
      const set = await $.tool.call({ tool: TOOL, action: 'set', models: 'opus agents', nebiSaid: 'Use Opus by default' } as any)
      expect((set as any).result).toBe('Model Lock: agents→opus. Nebi was shown the change.')

      // Each model the set adds must be named; one that already holds need not be named again.
      const noFable = await $.tool.call({ tool: TOOL, action: 'set', models: 'opus agents, fable checkers', nebiSaid: 'Use Opus by default' } as any)
      expect((noFable as any).deny).toContain('do not name fable')
      const both = await $.tool.call({ tool: TOOL, action: 'set', models: 'opus agents, fable checkers', nebiSaid: 'by default from now on and Fable only' } as any)
      expect((both as any).result).toBe('Model Lock: checker→fable · agents→opus. Nebi was shown the change.')

      // Narrowing to what already holds adds no model, so any three of his words do, as for clear.
      const narrowed = await $.tool.call({ tool: TOOL, action: 'set', models: 'fable checkers', nebiSaid: 'only for the hardest review' } as any)
      expect((narrowed as any).result).toBe('Model Lock: checker→fable. Nebi was shown the change.')
      await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose' } as any)
      expect(spawned[1]).toBeUndefined()
      const cleared = await $.tool.call({ tool: TOOL, action: 'clear', nebiSaid: 'from now on and' } as any)
      expect((cleared as any).result).toMatch(/^Model Lock off/)

      // The refused calls changed nothing and showed him nothing.
      expect(toasts.slice(toastsBefore)).toEqual([
        'Model Lock set by Claude: agents→opus. You said “Use Opus by default”',
        'Model Lock set by Claude: checker→fable · agents→opus. You said “by default from now on and Fable only”',
        'Model Lock set by Claude: checker→fable. You said “only for the hardest review”',
        'Model Lock cleared by Claude. You said “from now on and”',
      ])
    })

    for (const value of ['nebi-model-lock', 'all', 'nebi-wispr, nebi-model-lock'] as const) {
      test(`NEBI_MODS_OFF=${value} leaves every spawn and the footer alone on ${surface}`, async ($, on) => {
        const { spawned, toasts, commands, notes } = engine(on, { NEBI_MODS_OFF: value })
        await $.session.start({ surface, isInteractive: true, cwd: '/work' } as any)
        expect(commands).toEqual([])

        await $.prompt.submit(say('sonnet scouts and fable checkers'))
        await $.agent.spawn({ ...SPAWN } as any)
        await $.agent.spawn({ ...SPAWN, subagentType: 'nebi-checker', model: 'haiku' } as any)
        expect(spawned).toEqual([undefined, 'haiku'])

        const footer = await $.ui.mount({ ...MODES, surface } as any)
        expect(await footer.find({ type: 'Text', text: /^plan$/ })).toBeDefined()
        await footer.unmount()
        expect(toasts).toEqual([])
        expect(notes()).toEqual([])
      })
    }

    test(`a list naming another mod keeps the lock on ${surface}`, async ($, on) => {
      const { spawned } = engine(on, { NEBI_MODS_OFF: 'nebi-wispr' })
      await $.session.start({ surface, isInteractive: true, cwd: '/work' } as any)
      await $.prompt.submit(say('sonnet scouts'))
      await $.agent.spawn({ ...SPAWN } as any)
      expect(spawned).toEqual(['sonnet'])
    })
  }
})
