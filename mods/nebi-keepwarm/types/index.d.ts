// nebi-keepwarm draws nothing and keeps no `$.state`: its timer state lives in
// module variables (a hot reload starts it fresh, which is safe: it waits for
// the next main-loop request before it pings again). This alias is the whole
// contract.
export type KeepwarmState = Record<string, never>
