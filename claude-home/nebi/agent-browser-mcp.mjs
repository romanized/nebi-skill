#!/usr/bin/env node
// The chrome-devtools MCP server, pointed at this project's agent Chrome
// (agent-chrome.mjs). Registered as the user-scope MCP "chrome-devtools" on
// every Claude account. It starts the agent Chrome when it is down, then hands
// stdio to chrome-devtools-mcp connected to that browser's localhost port.
// Before any agent browser exists it falls back to a throwaway Chrome.
// stdout belongs to the MCP protocol: everything else goes to stderr.
import { spawn } from 'node:child_process'
import { ensureRunning, resolveAgent } from './agent-chrome.mjs'

const PIN = 'chrome-devtools-mcp@1.15.0'

const agent = resolveAgent(process.cwd())
// A browser still down gets a server anyway: its tools then report the failure,
// and `agent-chrome restart` is the fix the session-start line names.
if (agent && !(await ensureRunning(agent))) process.stderr.write(`agent-browser-mcp: ${agent.name} is not answering on port ${agent.port}\n`)
// --backgroundNewPages: tabs agents open never steal focus from Nebi's windows.
const target = agent ? ['--browserUrl', `http://127.0.0.1:${agent.port}`, '--backgroundNewPages'] : ['--isolated']

const child = spawn('npx', ['-y', PIN, '--no-usage-statistics', ...target], { stdio: 'inherit' })
child.on('exit', (code) => process.exit(code ?? 0))
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal))
