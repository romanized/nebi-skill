// nebi-keepwarm draws nothing and keeps no `$.state`: its timer state lives in
// module variables (a hot reload starts it fresh, which is safe: the expiry
// Claude Code reports still says when to ping). This alias is the whole
// contract.
export type KeepwarmState = Record<string, never>
