// A role groups agent types: scouts (nebi-scout, Explore), the checker
// (nebi-checker), builders (every other type) and `all`, the fallback a
// generic "agents" / "fleet" names for every type no specific role locks.
export type LockRole = 'scout' | 'checker' | 'builder' | 'all'

export type LockModel = 'opus' | 'sonnet' | 'haiku' | 'fable'

export type Lock = Partial<Record<LockRole, LockModel>>

// The clause of Nebi's prompt each role's lock came from (lowercased, at most 80 chars).
export type LockWords = Partial<Record<LockRole, string>>

declare module 'claude-code' {
  interface PluginState {
    'nebi-model-lock': {
      lock: Lock
      words: LockWords
      // Nebi's own prompts this session (composer or Remote Control), newest last, at most
      // 12 of 20,000 chars each: what the lead's `nebiSaid` quote is checked against.
      said: readonly string[]
      // The last change the lead made through the model_lock tool, for /lock; '' when none.
      note: string
    }
  }
}
