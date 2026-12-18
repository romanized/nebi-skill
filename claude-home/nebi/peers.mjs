#!/usr/bin/env node
// peers: every live Claude Code session on this Mac, across all config folders
// (~/.claude is account a, ~/.claude-max2 b and so on, per account-registry.mjs), with the address
// SendMessage takes. ListAgents only sees sessions in the caller's own folder;
// SendMessage({ to: "uds:<socket>" }) reaches any of them.
//
// Usage: node ~/.claude/nebi/peers.mjs [--json]
// A record counts as live when its pid answers and its socket file exists, so a
// stale record whose pid was reused by another program can still slip through.
import { homedir } from 'node:os'
import { basename } from 'node:path'
import { accountsByFolder, readAccounts } from './account-registry.mjs'
import { liveSessions } from './live-sessions.mjs'

const ACCOUNTS = accountsByFolder(readAccounts(homedir()))

const peers = liveSessions(homedir()).map(session => ({
  account: ACCOUNTS[session.folder] ?? session.folder,
  name: session.name,
  status: session.status,
  project: basename(session.cwd),
  address: `uds:${session.socket}`,
  isYou: session.socket === process.env.CLAUDE_CODE_MESSAGING_SOCKET,
}))
peers.sort((x, y) => x.account.localeCompare(y.account) || x.name.localeCompare(y.name))

if (process.argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify(peers, null, 2)}\n`)
} else if (peers.length === 0) {
  process.stdout.write('No live Claude sessions found.\n')
} else {
  for (const p of peers) {
    process.stdout.write(`${p.account}  ${p.name.padEnd(24)} ${p.status.padEnd(8)} ${p.project.padEnd(20)} ${p.address}${p.isYou ? '  (you)' : ''}\n`)
  }
}
