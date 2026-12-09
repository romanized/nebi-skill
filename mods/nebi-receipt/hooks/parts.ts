// Nebi Receipt's pure parts: untrusted text made safe, what counts as a check,
// and the receipt line itself. Nothing here touches `$`.
import type { ReceiptTurn } from '../types'

// --- Untrusted text -------------------------------------------------------
// File paths and commands come from the model: escape sequences go, then
// every control, format, unassigned, private-use and surrogate character;
// whitespace folds to single spaces; text with Unicode tag characters is
// refused outright. (Ported from nebi-beacon's parts.ts.)
const ESCAPE_SEQUENCES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g
const TAG_CHARACTERS = /[\u{E0000}-\u{E007F}]/u
const UNSEEN_CHARACTERS = /[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{Variation_Selector}ᅟᅠㅤﾠ]/gu
const COMBINING_RUN = /(\p{M}{3})\p{M}+/gu

export function clean(text: string, max: number): string {
  if (TAG_CHARACTERS.test(text)) return ''
  const safe = text
    .replace(ESCAPE_SEQUENCES, '')
    .replace(/\s+/g, ' ')
    .replace(UNSEEN_CHARACTERS, '')
    .replace(COMBINING_RUN, '$1')
    .replace(/ {2,}/g, ' ')
    .trim()
  const points = [...safe]

  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : safe
}

// --- What counts as a check -------------------------------------------------
// The receipt's own heuristic, ported from the isCheck the old nebi-beacon
// had: the word must stand alone, so a path such as tests/beacon.test.ts is
// no check. Changes from that port: `node --test`, the runner this repo's own
// tests use, counts; the words are read per part of the command, with quoted
// text and heredoc bodies blanked first, so `git commit -m "fix build"` is no
// check; and a part that starts with a reader, printer or file command
// (`grep test src`, `ls build`, any `git`) is left out. Also counted: a node
// script named for a check (`node scripts/verify.mjs`, `scripts/check-pack.mjs`),
// a `--verify` flag (not `--no-verify`), `ruff check`, `mypy` and `typecheck`.
const CHECK =
  /(?<![\w./-])(test|tests|vitest|jest|pytest|tsc|lint|eslint|validate|build|verify|mypy|check|typecheck)(?![\w./-])|cargo test|go test|plugin test|ruff check|\s--verify(?![\w-])|\bnode\b[^|;&\n]*\s--test(?![\w-])|\bnode\b[^|;&\n]*\s(?:\S*\/)?(?:test|tests|lint|validate|build|verify|typecheck|check[\w-]*)\.[cm]?[jt]s(?![\w.-])/

// First words that never make a part a check: moving about, reading,
// printing and file commands, and git (a commit message is no test).
const NOT_CHECKS: ReadonlySet<string> = new Set([
  'cd', 'pushd', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'echo', 'printf', 'ls', 'cat', 'head', 'tail', 'less',
  'find', 'fd', 'sed', 'awk', 'wc', 'git', 'open', 'which', 'type', 'rm', 'mv', 'cp', 'mkdir', 'touch',
  'pip', 'pip3', 'brew',
])

// Installing a package is no check, even when the package is a test runner.
const INSTALL = /^(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|ci)(?![\w-])/

const ENV_PREFIX = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/
const REDIRECTION = /\s*(?:\d*>&\d+|&>>?\s*\S+|\d*>>?\s*\S+|<\s*\S+)/g
const PIPEFAIL = /\bset\s+-[A-Za-z]*o\s+pipefail\b/

export const EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])

const COMMAND_MAX = 40
const NAME_MAX = 32
const NAMES_SHOWN = 3

// One part of a command: its text as written, the same text with quoted
// characters turned to `_` (same length, so a match in one is a match in the
// other), and the separator after it ('' at the end).
type Part = { text: string; bare: string; sep: string }

// Splits a command at `&&`, `||`, `|`, `;` and newlines outside quotes.
// Heredoc bodies and comments are dropped.
function split(command: string): Part[] {
  const parts: Part[] = []
  const heredocs: { tag: string; tabs: boolean }[] = []
  let text = ''
  let bare = ''
  let i = 0
  const end = (sep: string) => {
    parts.push({ text, bare, sep })
    text = ''
    bare = ''
  }

  while (i < command.length) {
    const c = command[i]
    const two = command.slice(i, i + 2)
    if (c === "'" || c === '"') {
      const close = c === "'" ? command.indexOf("'", i + 1) : closingDouble(command, i + 1)
      const stop = close === -1 ? command.length : close
      text += command.slice(i, stop + 1)
      bare += c + '_'.repeat(Math.max(0, stop - i - 1)) + (close === -1 ? '' : c)
      i = stop + 1
    } else if (c === '\\') {
      text += command.slice(i, i + 2)
      bare += command.slice(i, i + 2)
      i += 2
    } else if (c === '#' && (i === 0 || /\s/.test(command[i - 1] ?? ''))) {
      const newline = command.indexOf('\n', i)
      i = newline === -1 ? command.length : newline
    } else if (two === '<<' && command[i + 2] !== '<') {
      const marker = /^<<(-?)\s*(?:'([^']*)'|"([^"]*)"|\\?([^\s;&|<>()]+))/.exec(command.slice(i))
      if (marker === null) {
        text += two
        bare += two
        i += 2
        continue
      }
      heredocs.push({ tag: marker[2] ?? marker[3] ?? marker[4] ?? '', tabs: marker[1] === '-' })
      text += marker[0]
      bare += '<<' + '_'.repeat(marker[0].length - 2)
      i += marker[0].length
    } else if (c === '\n') {
      end('\n')
      i += 1
      // The heredoc bodies opened on that line follow it: skip them.
      for (const { tag, tabs } of heredocs.splice(0)) {
        while (i < command.length) {
          const newline = command.indexOf('\n', i)
          const line = command.slice(i, newline === -1 ? command.length : newline)
          i = newline === -1 ? command.length : newline + 1
          if ((tabs ? line.replace(/^\t+/, '') : line) === tag) break
        }
      }
    } else if (two === '&&' || two === '||') {
      end(two)
      i += 2
    } else if (c === '|' || c === ';') {
      end(c)
      i += two === '|&' ? 2 : 1
    } else {
      text += c
      bare += c
      i += 1
    }
  }
  end('')

  return parts
}

function closingDouble(command: string, from: number): number {
  for (let i = from; i < command.length; i++) {
    if (command[i] === '\\') i += 1
    else if (command[i] === '"') return i
  }

  return -1
}

// A part without env assignments or redirections, in both forms.
function stripped(part: Part): Part {
  const drop = new Array<boolean>(part.bare.length).fill(false)
  const env = ENV_PREFIX.exec(part.bare)
  if (env !== null) drop.fill(true, 0, env[0].length)
  for (const m of part.bare.matchAll(REDIRECTION)) drop.fill(true, m.index, m.index + m[0].length)

  return { text: keepUnits(part.text, drop), bare: keepUnits(part.bare, drop), sep: part.sep }
}

// Keeps the UTF-16 units of `text` not marked in `drop`.
function keepUnits(text: string, drop: readonly boolean[]): string {
  let out = ''
  for (let n = 0; n < text.length; n++) if (!drop[n]) out += text[n]

  return out.trim()
}

const firstWord = (bare: string) => (bare.split(/\s+/)[0] ?? '').split('/').pop() ?? ''

const isCheckPart = (part: Part) =>
  part.bare !== '' && !NOT_CHECKS.has(firstWord(part.bare)) && !INSTALL.test(part.bare) && CHECK.test(part.bare)

// The command's parts, cleaned: `cd mods && CI=1 npx vitest run 2>&1 | tail -5`
// gives `npx vitest run` as its one check part.
const parts = (command: string) => split(command).map(stripped)

export const isCheck = (command: string) => parts(command).some(isCheckPart)

export const checkLabel = (command: string) =>
  clean(
    parts(command)
      .filter(isCheckPart)
      .map(part => part.text)
      .join(' && '),
    COMMAND_MAX,
  )

// Whether any check's exit status can be lost before the command ends: a pipe
// right after a check (unless `set -o pipefail`), `||`, `;` or a newline after
// a check with a command still to come, or any of those after the last check.
// `&&` never hides one: a failed check stops the chain there.
export function exitHidden(command: string): boolean {
  const all = parts(command)
  let last = -1
  all.forEach((part, n) => {
    if (isCheckPart(part)) last = n
  })
  if (last === -1) return false

  const pipeHides = !PIPEFAIL.test(command)
  for (const [n, part] of all.entries()) {
    if (!all.slice(n + 1).some(later => later.bare !== '')) continue
    const sequence = part.sep === '||' || part.sep === ';' || part.sep === '\n'
    const pipe = part.sep === '|' && pipeHides
    if (n < last && isCheckPart(part) && (sequence || pipe)) return true
    if (n >= last && sequence) return true
    if (n === last && pipe) return true
  }

  return false
}

// --- The line -----------------------------------------------------------------
const baseName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? path

function relative(path: string, cwd: string, home: string): string {
  if (cwd !== '' && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1)
  if (home !== '' && path.startsWith(`${home}/`)) return `~/${path.slice(home.length + 1)}`

  return path
}

// Names as short as they can be: the file's own name, or its path from the
// project when two edited files share that name.
export function fileNames(files: readonly string[], cwd: string, home: string): string {
  const counts = new Map<string, number>()
  for (const file of files) counts.set(baseName(file), (counts.get(baseName(file)) ?? 0) + 1)
  const names = files.slice(0, NAMES_SHOWN).map(file => {
    const name = baseName(file)
    return clean((counts.get(name) ?? 0) > 1 ? relative(file, cwd, home) : name, NAME_MAX)
  })
  const more = files.length - NAMES_SHOWN

  return `${names.join(', ')}${more > 0 ? ` +${more}` : ''}`
}

// CONTRACT's proof rule: an edit is proven when the latest check-like command
// run after the latest file edit passed. A check that started before the last
// edit finished does not count, and one whose exit status was hidden (piped,
// `|| true`, `; echo ok`) never shows a tick.
export function proof(turn: ReceiptTurn): string {
  const check = turn.check
  if (check === null || check.startedAt < turn.lastEditAt) return 'no check since the last edit'
  if (check.outcome === 'passed') return `checked ${check.command} ✓`
  if (check.outcome === 'failed') return `check failed: ${check.command}`
  if (check.outcome === 'hidden') return `check ran, exit hidden: ${check.command}`

  return `check not finished: ${check.command}`
}

// One line, or '' when the turn changed no file.
export function receiptLine(turn: ReceiptTurn, cwd: string, home: string): string {
  if (turn.files.length === 0) return ''

  return `changed ${fileNames(turn.files, cwd, home)} · ${proof(turn)}`
}
