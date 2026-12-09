// The Model Lock's grammar: which model a prompt binds to which role of
// sub-agents, and which role an agent type belongs to. No engine calls here.
import type { Lock, LockModel, LockRole, LockWords } from '../types'

// Display order and labels, for the footer label and /lock.
const ROLES: readonly LockRole[] = ['scout', 'checker', 'builder', 'all']
const LABEL: Record<LockRole, string> = { scout: 'scouts', checker: 'checker', builder: 'builders', all: 'agents' }

const SCOUT_TYPES = new Set(['nebi-scout', 'explore'])
const CHECKER_TYPES = new Set(['nebi-checker'])

const MODEL = String.raw`(opus|sonnet|haiku|fable)(?:[\s-]?v?\d+(?:\.\d+)?)?`
const ROLE = String.raw`(scouts?|checkers?|reviewers?|builders?|workers?|subagents?|agents?|fleet|everyone|everybody)`
// An effort between the model and the role: "opus 5.5 xhigh agents", "sonnet medium scouts".
const EFFORT = String.raw`(?:\s+(?:at\s+)?(?:low|medium|high|xhigh|max)(?:\s+effort)?)?`
// "sonnet scouts", "fable checkers", "opus 5.5 builders"
const MODEL_ROLE = new RegExp(String.raw`\b${MODEL}${EFFORT}\s+${ROLE}\b`, 'g')
// "scouts on haiku", "set scouts to haiku", "scout model: haiku", "reviewers: fable"
// "sub-agents run fable 5.2" (no preposition) binds too.
const ROLE_MODEL = new RegExp(
  String.raw`\b${ROLE}(?:\s+models?)?(?:\s+(?:(?:should|must|will|can)\s+)?(?:(?:run|be|go|stay|all)\s+)?(?:on|with|using|use|to|run)\s+|\s*(?:=|:|→|->)\s*)${MODEL}\b`,
  'g',
)
// "use sonnet for scouts", "opus for everyone else"
const MODEL_FOR_ROLE = new RegExp(
  String.raw`\b${MODEL}${EFFORT}\s+for\s+(?:(?:the|my|our|all|every|each|any|other)\s+){0,3}${ROLE}\b`,
  'g',
)
// "a sonnet for my agents" is a poem, not a lock.
const ARTICLE_BEFORE = /\b(?:a|an|the|this|that|my|your|our)\s+$/
// "opus or sonnet agents", "agents on opus or sonnet", "sonnet/opus scouts": a choice left
// to the lead, not a lock. (2026-12-01: "a small batch of opus or sonnet agents" locked a
// whole night's fleet to sonnet.) "opus and fable agents" names a mix the lead splits, so it
// is no lock either (the same day it locked a creative-direction fleet to fable).
const ANY_MODEL = String.raw`(?:opus|sonnet|haiku|fable)(?:[\s-]?v?\d+(?:\.\d+)?)?`
const CHOICE_BEFORE = new RegExp(String.raw`\b${ANY_MODEL}\s*(?:or|and|/|&|\+)\s*$`)
const CHOICE_AFTER = new RegExp(String.raw`^\s*(?:or|/)\s*${ANY_MODEL}\b`)
// "and" after a match is a mix only when the model ends the match ("agents on opus and fable");
// after "haiku for the workers" it starts the next binding ("and opus for everyone else").
const MIX_AFTER = new RegExp(String.raw`^\s*(?:and|&|\+)\s*${ANY_MODEL}\b`)
// "all agents on opus", "opus for every agent": the whole fleet, which drops the older
// role locks. "opus for everyone else", "the other agents" or "the rest" keep them.
// "only opus agents" names every agent too.
const WHOLE_BEFORE = /\b(?:all|every|only)(?:\s+(?:the|my|our))?\s+$/
const WHOLE_INSIDE = /\b(?:all|every)\b/
const NOT_WHOLE = /\b(?:other|others|else|rest)\b/
// Taking a model away names no model to use: "get rid of the fable agents", "turn off fable
// agents", "too many fable agents", "opus agents instead of fable agents" (2026-12-06 review:
// each locked the whole fleet to Fable, so asking to end a Fable lock re-made it).
const NEGATED_BEFORE =
  /\b(?:don't|dont|do not|never|not|no|avoid|stop|without|kill|remove|ditch|disable|cancel|ban|fewer|less|rid of|too many|too much|instead of|rather than|(?:turn|switch|shut)(?:ed|ing|s)? (?:off|down))\b(?:\s+\S+){0,2}\s*$/
// The mod's own words read back are a quote of the lock, not an order: "Model Lock: agents→fable",
// the "🔒 fable agents" label, "the footer says fable agents", "the lock on fable agents".
const ECHO_BEFORE =
  /(?:🔒|\bmodel lock\b[^a-z]*|\b(?:the|that|this|my)\s+lock\s+(?:on|of|for|to)(?:\s+the)?|\b(?:says?|said|shows?|showed|reads|displays?|prints?|printed)\b(?:\s+\S+){0,2})\s*$/
// "the scouts on sonnet thing is broken": the phrase names a thing.
const NOUN_AFTER = /^\s+(?:thing|stuff|idea|rule|setting|lock|label|line|bug|issue|problem)\b/
// "fable agents are too slow", "sonnet scouts aren't good enough": an opinion of them, no order.
// A negated "are" is never an order to use them, whatever follows (2026-11-20, music: "Fable
// agents aren't needed; use one only if something genuinely calls for it" locked the fleet to Fable).
const OPINION_AFTER =
  /^\s*(?:(?:aren'?t|isn'?t)\b|(?:are|is|seem|seems|look|looks|feel|feels)\s+(?:too|so|very|really|way|not|no longer|quite|pretty|super|just|overkill|slow\w*|fast\w*|expensive|wasteful|unnecessary|useless|pointless|bad|wrong|broken|great|good|fine|better|worse)\b)/
// One agent for one job is the lead's to dispatch with that model, not a lock on a role:
// "a Fable agent", "the opus 4.6 agent", "a fresh Fable checker", "one sonnet scout".
// (2026-12-05, 2025-portfolio: "maybe a Fable agent: when he does the creative direction"
// locked the session's whole fleet to Fable; 2026-12-06, CS-Momentum-Web: "and a Fable agent
// agrees on everything" did the same. 2026-11-19: "no need for a fable check every single round".)
// The noun form takes "the"; "the checker on fable" assigns the role and stays a lock.
const ONE_BEFORE = /\b(?:a|an|one|another|single|the|this|that)(?:\s+(?!(?:and|or|of)\b)[a-z][\w-]*){0,2}\s+$/
const ONE_BEFORE_ROLE = /\b(?:a|an|one|another|single)(?:\s+(?!(?:and|or|of)\b)[a-z][\w-]*){0,2}\s+$/
const PLURAL_WORDS = new Set(['fleet', 'everyone', 'everybody'])
// A suggestion that leaves the pick to the lead: "maybe a Fable agent", "perhaps sonnet scouts",
// "fable agents if needed", "fable 5.2 sub-agents whenever its needed per task" (2026-11-13). "Whenever
// a task needs one" names every sub-agent and stays a lock.
const HEDGED_BEFORE = /\b(?:maybe|perhaps|possibly|probably|might|optionally)\b(?:\s+\S+){0,3}\s*$/
const HEDGED_AFTER =
  /^\s*(?:if|when|whenever|where|wherever)\s+(?:it'?s\s+|it is\s+)?(?:needed|necessary|useful|worth it|it makes sense|you (?:want|think|need))/
// A binding scoped to one job: "fable agents for the creative direction", "sonnet scouts to
// map the repo", "an opus agent: when he does the build", "fable agents only for the final
// sweep", "fable sub-agents where the brief says so". "for the rest", "for this project",
// "for now", a time ("when everything is done") and an effort ("on medium") are not one job.
const JOB_AFTER =
  /^\s*(?::\s*)?(?:only\s+)?(?:to\s+(?!be\b)[a-z]|where\s+\w|(?:when|while)\s+(?:he|she|they|it|you|we|i|(?!(?:every|any|some|no)thing\b)\w+ing)\b|during\b|for\s+(?:the|this|that|my|our|his|her|its)\s+(?!(?:rest|remainder|remaining|others?|whole|entire|project|session|repo\w*|fleet|team|day|night|week)\b)[a-z])/
// A report of what agents did or do is no order (2026-12-06 audit, L1 F1: "Fable sub-agents used
// 1.7B tokens", "the mod pinned every agent to Fable" and a pasted "It still sends every agent to
// Fable" each locked the fleet to Fable). An order has no subject before its verb ("put the fleet
// on sonnet", "switch the scouts to haiku"); a report has a past or third-person verb.
const DONE = String.raw`(?:\w+ed|ran|spent|burnt|took|went|did|got|made|sent|ate|kept|gave|spun|threw|were|was|had|has|have)`
const DOING = String.raw`(?:sends|pins|locks|forces|routes|runs|uses|spawns|launches|moves|switches|keeps|starts|sets|puts|makes|turns|defaults|pushes|gives|dispatches)`
const ING = String.raw`(?:sending|pinning|locking|forcing|routing|running|using|spawning|launching|moving|switching|keeping|starting|setting|putting|making|turning|pushing|giving|dispatching)`
// Before the role ("the mod pinned every agent to fable", "it is sending all agents to fable").
const REPORT_BEFORE = new RegExp(
  String.raw`\b(?:${DONE}|${DOING}|(?:is|are|was|were|been|still|'s|'re)\s+(?:\w+\s+)?${ING})\s+(?:(?:all|every|each|the|my|our|its|of|these|those)\s+){0,3}$`,
)
// After a model-and-role subject ("fable sub-agents used 1.7b tokens", "sonnet scouts are still running").
const REPORT_AFTER = new RegExp(
  String.raw`^\s*(?:(?:all|still|already|just|also|really|probably|then|now)\s+)?(?:${DONE}|${DOING}|(?:are|is)\s+(?:still\s+|now\s+|all\s+|already\s+)?(?:(?!(?:every|any|some|no)thing\b)\w+ing|on)\b)`,
)
// "builders and checkers run on opus", "opus builders and checkers": one binding, two roles.
const ROLE_LIST_BEFORE = new RegExp(String.raw`\b${ROLE}\s*(?:,|and|&)\s*$`)
const ROLE_LIST_AFTER = new RegExp(String.raw`^\s*(?:,|and|&)\s*${ROLE}\b`)
// Talk about models, not an instruction: comparisons, prices, token counts, questions.
const SIDE_TALK = /\b(?:cheap\w*|cost\w*|pric\w*|than|vs|versus|compar\w*|expensive|tokens?|usage)\b/
const QUESTION_START = /^(?:why|what|how|did|does|do|is|are|was|were|which|who|should)\b/
// "…", “…”, `…` and '…' (an apostrophe inside a word is no quote).
const QUOTED = /"[^"\n]*"|“[^”\n]*”|`[^`\n]*`|(^|[\s(\[])'[^'\n]*'(?=$|[\s.,;:!?)\]])/g

function roleOfWord(word: string): LockRole {
  if (word.startsWith('scout')) return 'scout'
  if (word.startsWith('checker') || word.startsWith('reviewer')) return 'checker'
  if (word.startsWith('builder') || word.startsWith('worker')) return 'builder'

  return 'all'
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(QUOTED, (_: string, lead?: string) => `${lead ?? ''} `)
    .replace(/\bvs\./g, 'vs')
    .replace(/\bsub[\s-]+(agents?)\b/g, 'sub$1')
    .replace(/[ \t]+/g, ' ')
}

// The clauses that could be instructions: a sentence that asks a question
// goes whole, and so does a clause that compares, prices or asks.
function instructions(said: string): string[] {
  const kept: string[] = []
  for (const sentence of said.split(/(?<=[.!?])\s+|\n+/)) {
    const parts = sentence.split(/[,;]/).map(part => part.trim())
    if (sentence.trimEnd().endsWith('?') && QUESTION_START.test(parts[0] ?? '')) continue
    for (const clause of parts) {
      if (!clause || clause.endsWith('?') || SIDE_TALK.test(clause) || QUESTION_START.test(clause)) continue
      kept.push(clause)
    }
  }

  return kept
}

/**
 * The model each role was bound to in `text`, later mentions winning; empty
 * when the text binds none (a bare "use haiku", "the sonnet poem", "a Fable agent").
 */
export function parseLock(text: string): Lock {
  return readLock(text).lock
}

/**
 * The lock once `text` is said on top of `current`: its bindings win, and one for the
 * whole fleet ("all agents on opus") drops the older role locks, so scouts follow it too.
 */
export function lockAfter(current: Lock, text: string): Lock {
  const { lock, isWhole } = readLock(text)

  return { ...(isWhole ? {} : current), ...lock }
}

/** The words each role's lock came from, kept beside the lock as `lockAfter` keeps the lock. */
export function wordsAfter(current: LockWords, text: string): LockWords {
  const { words, isWhole } = readLock(text)

  return { ...(isWhole ? {} : current), ...words }
}

/**
 * What `text` binds, later mentions winning; the clause each binding came from; and
 * whether a whole-fleet binding dropped the roles before it.
 */
export function readLock(text: string): { lock: Lock; words: LockWords; isWhole: boolean } {
  const result: Lock = {}
  const words: LockWords = {}
  let isWhole = false
  for (const clause of instructions(normalize(text))) {
    const found: { at: number; role: LockRole; model: LockModel; isWhole: boolean }[] = []
    const take = (pattern: RegExp, modelAt: 1 | 2, isGuarded: boolean) => {
      for (const match of clause.matchAll(pattern)) {
        const at = match.index ?? 0
        const before = clause.slice(0, at)
        if (NEGATED_BEFORE.test(before) || HEDGED_BEFORE.test(before) || ECHO_BEFORE.test(before)) continue
        const after = clause.slice(at + match[0].length)
        if (CHOICE_BEFORE.test(before) || CHOICE_AFTER.test(after) || (modelAt === 2 && MIX_AFTER.test(after))) continue
        if (isGuarded && ARTICLE_BEFORE.test(before)) continue
        if (JOB_AFTER.test(after) || HEDGED_AFTER.test(after) || NOUN_AFTER.test(after)) continue
        if (REPORT_BEFORE.test(before) || (pattern === MODEL_ROLE && (REPORT_AFTER.test(after) || OPINION_AFTER.test(after)))) continue
        const model = match[modelAt] as LockModel | undefined
        const word = match[modelAt === 1 ? 2 : 1]
        if (!model || !word) continue
        const isOne = !word.endsWith('s') && !PLURAL_WORDS.has(word)
        if (isOne && (pattern === MODEL_ROLE ? ONE_BEFORE : ONE_BEFORE_ROLE).test(before)) continue
        const role = roleOfWord(word)
        const isAll = WHOLE_BEFORE.test(before) || (pattern === MODEL_FOR_ROLE && WHOLE_INSIDE.test(match[0]))
        found.push({ at, role, model, isWhole: role === 'all' && isAll && !NOT_WHOLE.test(clause.slice(at)) })
        // The other half of a role list shares the binding.
        const listed = pattern === ROLE_MODEL ? ROLE_LIST_BEFORE.exec(before)?.[1] : pattern === MODEL_ROLE ? ROLE_LIST_AFTER.exec(after)?.[1] : undefined
        if (listed) found.push({ at, role: roleOfWord(listed), model, isWhole: false })
      }
    }
    take(MODEL_ROLE, 1, false)
    take(ROLE_MODEL, 2, false)
    take(MODEL_FOR_ROLE, 1, true)
    for (const binding of found.sort((a, b) => a.at - b.at)) {
      if (binding.isWhole) {
        for (const role of ROLES) {
          delete result[role]
          delete words[role]
        }
        isWhole = true
      }
      result[binding.role] = binding.model
      words[binding.role] = clause.length > WORDS_MAX ? `${clause.slice(0, WORDS_MAX - 1)}…` : clause
    }
  }

  return { lock: result, words, isWhole }
}

const WORDS_MAX = 80

/** The role an agent type belongs to; a plugin's `plugin:name` reads by its name. */
export function roleOf(subagentType: string): Exclude<LockRole, 'all'> {
  const name = (subagentType.split(':').pop() ?? subagentType).toLowerCase()
  if (SCOUT_TYPES.has(name)) return 'scout'
  if (CHECKER_TYPES.has(name)) return 'checker'
  // Other plugins' reviewers and the built-in planner: "code-reviewer", "security:audit", "Plan".
  if (/review|check|audit|verif/.test(name)) return 'checker'
  if (name === 'plan') return 'scout'

  return 'builder'
}

const LABEL_CELLS = 20

/**
 * The footer label, at most 20 cells: the first locked role, and a count of
 * the rest ("🔒 sonnet scouts", "🔒 sonnet scouts +1"); "" with no lock.
 */
export function lockLabel(current: Lock): string {
  const held = ROLES.filter(role => current[role])
  const first = held[0]
  if (first === undefined) return ''
  const more = held.length > 1 ? ` +${held.length - 1}` : ''
  // 🔒 is two cells wide and two UTF-16 units long, so length counts cells here.
  const room = LABEL_CELLS - '🔒 '.length - more.length
  const phrase = `${current[first]} ${LABEL[first]}`

  return `🔒 ${phrase.length > room ? `${phrase.slice(0, room - 1)}…` : phrase}${more}`
}

/** "scouts→sonnet · checker→fable", or "" with no lock. */
export function describeLock(current: Lock): string {
  return ROLES.flatMap(role => (current[role] ? [`${LABEL[role]}→${current[role]}`] : [])).join(' · ')
}

export const hasLock = (current: Lock) => ROLES.some(role => current[role])

/**
 * The models `next` puts on a role that does not already run on them under `current`
 * (a role with no lock of its own runs on the `all` lock). Narrowing adds none.
 */
export function modelsAdded(current: Lock, next: Lock): LockModel[] {
  const added = ROLES.flatMap(role => {
    const model = next[role]

    return model && model !== (current[role] ?? current.all) ? [model] : []
  })

  return [...new Set(added)]
}

/** Whether `quote` names `model`: "Fable 5.2", "fable's" and "claude-fable-5-2" do; "fables" does not. */
export const namesModel = (quote: string, model: LockModel) => new RegExp(String.raw`(?:^|[^a-z])${model}(?![a-z])`).test(quote.toLowerCase())

const QUOTE_WORDS = 3
// "sub-agents" and "sub agents" read as the parser keeps them ("subagents"), so a clause the
// lead copies from a Model Lock note still matches the prompt it came from.
const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .split(/[^a-z0-9']+/)
    .filter(Boolean)
    .join(' ')
    .replace(/\bsub (agents?)\b/g, 'sub$1')

/**
 * Whether `quote` is at least three words of one of `prompts`, in order and whole,
 * ignoring case, punctuation and spacing: the lead's proof that Nebi asked for a change.
 */
export function isQuoted(quote: string, prompts: readonly string[]): boolean {
  const asked = wordsOf(quote)
  if (asked.split(' ').length < QUOTE_WORDS) return false

  return prompts.some(prompt => ` ${wordsOf(prompt)} `.includes(` ${asked} `))
}
