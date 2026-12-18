// Nebi Model Lock: when the person names a model for a role of sub-agents in a
// prompt ("sonnet scouts", "fable checkers", "all agents on haiku"), every later
// spawn of that role gets it on the Agent call's own `model` parameter, so an
// agent type's default model can no longer silently win. A later prompt adds to
// the lock; one for the whole fleet ("all agents on opus") replaces the role
// locks before it. One agent for one job ("a Fable agent for the creative
// direction"), a hedge ("maybe") or a choice ("opus or sonnet") is no lock: the
// lead dispatches that job with the model itself. While a lock holds, one footer
// label says so (`🔒 sonnet scouts`); /lock prints it in full, /lock <phrase>
// replaces it and /lock off clears it.
//
// A prompt that sets or changes the lock says so at once: one toast to Nebi and
// one note to the lead, both quoting the words it was read from, so the lead
// checks the reading before its first spawn, not after a wave ran on it.
//
// The lead can act on Nebi's later words without him typing a command: the
// deferred tool `mcp__nebi-model-lock__model_lock` shows, clears or replaces the
// lock, only from the main loop and only with a quote of a prompt Nebi typed
// this session (for a replacement, words that name each model it adds); every
// change raises a toast and /lock names it. The first time the lock overrides a
// model the lead passed, or a type's default, after each change of the lock,
// the lead gets one note saying so.
//
// No-mod fallback: CLAUDE.md §0, which tells the lead to pass the named model
// on every dispatch's own `model` parameter (with NEBI_MODS_OFF naming this
// mod, or the mod not loaded, nothing rewrites a spawn and no label shows).
import { atom, read, update } from 'claude-code'
import type { AgentSpawnInput, EngineInterface, Register } from 'claude-code'

import type { Lock, LockModel, LockWords } from '../types'
import { describeLock, hasLock, isQuoted, lockAfter, lockLabel, modelsAdded, namesModel, parseLock, readLock, roleOf, wordsAfter } from './parse'

const NAME = 'nebi-model-lock'
const TOOL = 'mcp__nebi-model-lock__model_lock'
const SAID_KEPT = 12
const SAID_CHARS = 20_000

const lock = atom({ plugin: 'nebi-model-lock', key: 'lock' } as const, {})
const words = atom({ plugin: 'nebi-model-lock', key: 'words' } as const, {})
const said = atom({ plugin: 'nebi-model-lock', key: 'said' } as const, [])
const note = atom({ plugin: 'nebi-model-lock', key: 'note' } as const, '')

// CONTRACT kill switch: NEBI_MODS_OFF=all or a list naming this mod. Read at
// every session.start, or on first use after a reload; while named, every hook passes.
let off: Promise<boolean> | null = null

async function namedOff($: EngineInterface): Promise<boolean> {
  const value = (await $.env.get('NEBI_MODS_OFF').catch(() => undefined)) ?? ''

  return value.split(',').some(name => name.trim() === 'all' || name.trim() === NAME)
}

const isKilled = ($: EngineInterface) => (off ??= namedOff($))

// The overrides the lead was already told about since the lock last changed ("opus→fable").
// A reload forgets them, which costs at most one repeated note.
const told = new Set<string>()

const clean = (text: string) =>
  text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const cut = (text: string, max: number) => {
  const flat = clean(text)

  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function lockedFor(current: Lock, e: AgentSpawnInput): LockModel | undefined {
  // A fork inherits its parent's model whatever it is given; an ocx- agent's
  // model is pinned by its proxy, so its `model` is a placeholder.
  if (e.fork || e.subagentType.startsWith('ocx-')) return undefined

  return current[roleOf(e.subagentType)] ?? current.all
}

async function setLock($: EngineInterface, next: Lock, from: LockWords): Promise<void> {
  told.clear()
  await update($, lock, () => next)
  await update($, words, () => from)
}

// Nebi's words just set or changed the lock (2026-12-06 review: a lock read from a prompt was
// silent, so the first conflicting spawn already ran on it). The note rides the lead's next
// request, the one this prompt starts, ahead of any spawn; the toast shows him the reading.
async function announce($: EngineInterface, current: Lock, heard: LockWords): Promise<void> {
  const clauses = Object.values(heard).filter((clause): clause is string => Boolean(clause))
  const quoted = [...new Set(clauses)].map(clause => `“${cut(clause, 60)}”`).join(', ')
  const text =
    `Model Lock set from Nebi's words ${quoted}: it now holds ${describeLock(current)}. ` +
    'Every spawn of those roles runs on that model, even one where you pass another. ' +
    `If he did not ask for that (one agent for one job, a report or a complaint, not an order), call ${TOOL} with his exact words to clear or narrow it before you dispatch.`
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).catch(() => undefined)
  $.ui.toast(`Model Lock set from your words: ${describeLock(current)}. You said ${quoted}`)
}

const USAGE = 'Name models for roles in a prompt ("sonnet scouts", "fable checkers", "all agents on haiku"), or /lock <phrase>. /lock off clears it.'

const QUOTE_RULE =
  'nebiSaid must be at least three words copied exactly from a message Nebi typed in this session that asks for this change. ' +
  'If none does, the lock stands: dispatch on it and tell him in your reply which model ran and why.'

const TOOL_SPEC = {
  name: 'model_lock',
  title: 'Model Lock',
  description:
    "Shows, clears or replaces this session's sub-agent model lock (the 🔒 label). Nebi's prompts set it; while it holds it " +
    'rewrites the model of every Agent and workflow spawn of the locked roles, even a model you passed. ' +
    "Change it only when a message Nebi typed asks for something the lock contradicts (he asked for Opus, or meant one Fable job, not every agent), and pass his exact words as nebiSaid; for set, words that name each model you add. " +
    'He is shown every change. action: show | clear | set. models (for set): the new lock as he would say it, e.g. "opus agents, fable checkers".',
  searchHint: 'model lock sub-agent model fable opus sonnet override clear',
  whenToUse: "A sub-agent ran on a model you did not pass, the 🔒 lock contradicts what Nebi asked, or he asked to change or drop it.",
  isDeferred: true,
  isConcurrencySafe: true,
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['show', 'clear', 'set'] },
      models: { type: 'string', description: 'For set: the lock as Nebi would say it ("opus agents, fable checkers").' },
      nebiSaid: { type: 'string', description: 'For clear and set: his exact words, copied from a message he typed this session. For set they name each model you add.' },
    },
    required: ['action'],
  },
} as const

type ToolInput = { action?: unknown; models?: unknown; nebiSaid?: unknown }

function sourcesText(current: Lock, from: LockWords): string {
  const parts = (Object.keys(current) as (keyof Lock)[]).flatMap(role => (from[role] ? [`${role}: “${from[role]}”`] : []))

  return parts.length > 0 ? ` Set from ${parts.join('; ')}.` : ''
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    off = namedOff($)
    if (await off) {
      await setLock($, {}, {})

      return result
    }
    await $.command.register({
      name: 'lock',
      description: 'Show, set or clear the sub-agent model lock',
      argumentHint: '[off | sonnet scouts, fable checkers]',
      immediate: true,
    })
    // CONTRACT (proposed v3): the one model tool a mod registers, deferred behind ToolSearch.
    await $.tool.register(TOOL_SPEC).catch(() => undefined)

    return result
  })

  // The lead's tool, never a sub-agent's: a sub-agent reports a model conflict to its lead.
  on('tool.offer', { tool: TOOL }, async ($, e, next) => (e.agentId !== undefined ? { isOffered: false } : next(e)))

  on('prompt.submit', async ($, e, next) => {
    const isPersons = e.origin.kind === 'composer' || e.origin.kind === 'bridge'
    if (!isPersons || (await isKilled($))) return next(e)

    const text = e.text.slice(0, SAID_CHARS)
    await update($, said, list => [...(list ?? []), text].slice(-SAID_KEPT))
    const heard = readLock(text)
    if (hasLock(heard.lock)) {
      const before = await read($, lock)
      const after = lockAfter(before, text)
      await setLock($, after, wordsAfter(await read($, words), text))
      // Said again as it already holds, the lock is no news: no second note or toast.
      if (describeLock(after) !== describeLock(before)) await announce($, after, heard.words)
    }

    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    if (await isKilled($)) return next(e)
    const current = await read($, lock)
    const model = lockedFor(current, e)
    const asked = (e.model ?? '').toLowerCase()
    if (model === undefined || asked.includes(model)) return next(e)

    // Tell the lead, in its own loop, the first time each change happens after the lock last
    // changed: a model it passed that loses ("opus→fable"), or the type's default that does ("→fable").
    const conflict = `${asked}→${model}`
    if (e.parentAgentId === undefined && !told.has(conflict)) {
      told.add(conflict)
      const role = current[roleOf(e.subagentType)] ? roleOf(e.subagentType) : 'all'
      const from = (await read($, words))[role]
      const instead = asked === '' ? "its agent type's default" : `the ${cut(asked, 30)} you passed`
      const text =
        `Model Lock: "${cut(e.description, 60)}" runs on ${model}, not ${instead}, ` +
        `because Nebi's lock holds ${describeLock(current)}${from ? `, from his words “${from}”` : ''}. ` +
        `It stands unless a message he typed asks otherwise; then call ${TOOL} with his exact words. Tell him which model ran.`
      await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).catch(() => undefined)
    }

    return next({ ...e, model })
  })

  // Served ahead of the permission check: the quote rule below is the gate, so Nebi is never asked to approve it.
  on('tool.call', { tool: TOOL }, async ($, e) => {
    if (e.agentId !== undefined) return { deny: 'Only the lead changes the model lock. Tell your lead which model you need and why.' }
    if (await isKilled($)) return { deny: 'Model Lock is switched off in this session (NEBI_MODS_OFF).' }
    const input = e as unknown as ToolInput
    const current = await read($, lock)

    if (input.action === 'show' || input.action === undefined) {
      const text = hasLock(current)
        ? `Model Lock: ${describeLock(current)}.${sourcesText(current, await read($, words))}`
        : 'Model Lock is off: each Agent call or agent type picks its own model.'

      return { result: text }
    }
    if (input.action !== 'clear' && input.action !== 'set') return { deny: 'action is show, clear or set.' }

    const quote = typeof input.nebiSaid === 'string' ? input.nebiSaid : ''
    if (!isQuoted(quote, await read($, said))) return { deny: `Not changed. ${QUOTE_RULE}` }
    const heard = cut(quote, 60)

    if (input.action === 'clear') {
      await setLock($, {}, {})
      await update($, note, () => `Claude cleared it, from your words “${heard}”.`)
      $.ui.toast(`Model Lock cleared by Claude. You said “${heard}”`)

      return { result: 'Model Lock off: sub-agents run on whatever each call or agent type says. Nebi was shown the change.' }
    }

    const phrase = typeof input.models === 'string' ? input.models : ''
    const named = parseLock(phrase)
    if (!hasLock(named)) return { deny: `No role and model found in "${cut(phrase, 60)}". Say it as Nebi would: "opus agents, fable checkers".` }
    // Three words of his are proof he asked for a change, not for this model (2026-12-06 review):
    // a model the lock adds must be named in them. Narrowing to what already holds adds none.
    const unnamed = modelsAdded(current, named).filter(model => !namesModel(quote, model))
    if (unnamed.length > 0) {
      return { deny: `Not changed: the words you quoted do not name ${unnamed.join(' and ')}, which this would add. Quote words where he names it. ${QUOTE_RULE}` }
    }
    const from = Object.fromEntries(Object.keys(named).map(role => [role, heard.toLowerCase()])) as LockWords
    await setLock($, named, from)
    await update($, note, () => `Claude set ${describeLock(named)}, from your words “${heard}”.`)
    $.ui.toast(`Model Lock set by Claude: ${describeLock(named)}. You said “${heard}”`)

    return { result: `Model Lock: ${describeLock(named)}. Nebi was shown the change.` }
  })

  on('command.run', { command: 'lock' }, async ($, e) => {
    const args = e.args.trim()
    if (/^(off|clear|none|reset)$/i.test(args)) {
      await setLock($, {}, {})
      await update($, note, () => '')

      return { text: 'Model Lock off: sub-agents run on whatever each call or agent type says.' }
    }

    // `/lock <phrase>` sets the lock to the phrase: "/lock fable checker" on top of a Fable lock
    // on every agent leaves only the checker on Fable (2026-12-06, a lead told Nebi to type just that).
    if (args) {
      const named = readLock(args)
      if (!hasLock(named.lock)) return { text: `No role and model found in "${clean(args).slice(0, 60)}". ${USAGE}` }
      await setLock($, named.lock, named.words)
      await update($, note, () => '')
    }

    const current = await read($, lock)
    const last = await read($, note)
    const text = hasLock(current) ? `Model Lock: ${describeLock(current)}` : `Model Lock is off. ${USAGE}`

    return { text: last ? `${text}\n${last}` : text }
  })

  // CONTRACT: one SessionMode label, appended, on every surface (the status line has no lock).
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    if (await isKilled($)) return next(e)
    const label = lockLabel(await read($, lock))
    if (label === '') return next(e)

    return next({ ...e, props: { ...e.props, modes: [...e.props.modes, label] } })
  })
}
