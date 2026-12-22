#!/usr/bin/env node
// The chrome-devtools MCP server, pointed at this project's agent Chrome
// (agent-chrome.mjs). Registered as the user-scope MCP "chrome-devtools" on
// every Claude account. It starts the agent Chrome when it is down, then hands
// stdio to chrome-devtools-mcp connected to that browser's localhost port.
// Before any agent browser exists it falls back to a throwaway Chrome.
// stdout belongs to the MCP protocol: everything else goes to stderr.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRunning, resolveAgent } from './agent-chrome.mjs'

const PIN = 'chrome-devtools-mcp@1.17.0'
// A pinned install runs the server as one process. Through npx, an `npm exec` parent
// (about 44 MB) stays alive beside it for the whole session, in every session.
// Install or refresh it with: npm install --prefix ~/.agents/nebi/npm/<PIN> <PIN>
// A missing install (a new PIN, a fresh Mac) falls back to npx, so nothing breaks.
const INSTALLED = path.join(os.homedir(), '.agents', 'nebi', 'npm', PIN, 'node_modules', '.bin', 'chrome-devtools-mcp')

const agent = resolveAgent(process.cwd())
// A browser still down gets a server anyway: its tools then report the failure,
// and `agent-chrome restart` is the fix the session-start line names.
if (agent && !(await ensureRunning(agent))) process.stderr.write(`agent-browser-mcp: ${agent.name} is not answering on port ${agent.port}\n`)
// --backgroundNewPages: tabs agents open never steal focus from Nebi's windows.
const target = agent ? ['--browserUrl', `http://127.0.0.1:${agent.port}`, '--backgroundNewPages'] : ['--isolated']

// The server writes screenshots, snapshots and script output only inside its workspace roots:
// the folders the client reports (the project) plus these. Without them it refused every save
// to the session scratchpad under /private/tmp and to worktrees outside the project (52 refusals
// in the week to 18 Dec 2026). Both folders are ones a session already reaches through its shell.
const WORKSPACES = ['/private/tmp', path.join(os.homedir(), 'Documents', 'GitHub')]

const args = ['--no-usage-statistics', ...target, ...WORKSPACES.flatMap((dir) => ['--workspace', dir])]
const child = fs.existsSync(INSTALLED)
  ? spawn(process.execPath, [fs.realpathSync(INSTALLED), ...args], { stdio: 'inherit' })
  : spawn('npx', ['-y', PIN, ...args], { stdio: 'inherit' })
child.on('exit', (code) => process.exit(code ?? 0))
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal))
