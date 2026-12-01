#!/usr/bin/env node
// nebi-vault: logins an agent can use without waiting for Nebi. Secrets live in the
// macOS login Keychain; a non-secret index says which login belongs to which site.
// `fill` types the password straight into a Chrome page over CDP, so it never
// passes through stdout and the agent's transcript.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const SERVICE = 'nebi-vault';
const TWO_FACTOR = ['totp', 'email', 'sms', 'app', 'none'];
const USAGE = `usage: node vault.mjs <command>
  list [--project X] [--json]
  add <id> --domain d [--domain d2] --username u [--twofactor ${TWO_FACTOR.join('|')}] [--project p] [--notes text] [--totp]
      password on stdin (first line); with --totp, an otpauth:// URI or base32 secret on the next line
  remove <id>
  get <id|domain> [--show-password]
  totp <id|domain>
  import-chrome <file.csv> [--delete]
  fill <id|domain> [--port <n>] [--submit]
  fill-otp <id|domain> [--port <n>] [--submit]`;

class VaultError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const usage = (message) => new VaultError(1, message);
const notFound = (message) => new VaultError(2, message);
const backendError = (message) => new VaultError(3, message);

const vaultHome = () => process.env.NEBI_VAULT_HOME || path.join(os.homedir(), '.agents', 'nebi', 'secrets');
const indexPath = () => path.join(vaultHome(), 'vault.json');

function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
  fs.chmodSync(file, 0o600);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw backendError(`cannot read ${file}: ${error.message}`);
  }
}

function loadIndex() {
  const index = readJson(indexPath(), { version: 1, logins: {} });
  const logins = index?.logins;
  if (!logins || typeof logins !== 'object' || Array.isArray(logins)) {
    throw backendError(`cannot read ${indexPath()}: no "logins" object`);
  }
  return index;
}
const saveIndex = (index) => writePrivate(indexPath(), index);

// ---------- secret backends ----------

function keychainBackend() {
  // NEBI_VAULT_SECURITY swaps in a stub script (run through node, so tests work on
  // Windows too) and keeps every test away from the real Keychain.
  const stub = process.env.NEBI_VAULT_SECURITY;
  const security = (args, input) => stub
    ? spawnSync(process.execPath, [stub, ...args], { input, encoding: 'utf8' })
    : spawnSync('/usr/bin/security', args, { input, encoding: 'utf8' });
  const ITEM_NOT_FOUND = 44;
  return {
    get(account) {
      // -g reports binary or non-ASCII data as 0x<hex>, which -w would print as bare hex
      // indistinguishable from a password that happens to look like hex.
      const r = security(['find-generic-password', '-s', SERVICE, '-a', account, '-g']);
      if (r.status === ITEM_NOT_FOUND) return null;
      if (r.status !== 0) throw backendError(`Keychain read failed for ${account}`);
      const hex = r.stderr.match(/^password: 0x([0-9A-Fa-f]+)/m);
      if (hex) return Buffer.from(hex[1], 'hex').toString('utf8');
      const plain = r.stderr.match(/^password: "(.*)"$/m);
      return plain ? plain[1] : '';
    },
    set(account, value) {
      // Interactive mode reads the command from stdin, and -X takes the secret as hex,
      // so it never sits in argv where `ps` could show it and needs no shell quoting.
      // -T /usr/bin/security lets later reads by this tool skip the GUI prompt.
      const command = `add-generic-password -U -s ${SERVICE} -a ${account} -T /usr/bin/security -X ${Buffer.from(value, 'utf8').toString('hex')}\n`;
      const r = security(['-i'], command);
      if (r.status !== 0) throw backendError(`Keychain write failed for ${account}`);
    },
    delete(account) {
      const r = security(['delete-generic-password', '-s', SERVICE, '-a', account]);
      if (r.status !== 0 && r.status !== ITEM_NOT_FOUND) throw backendError(`Keychain delete failed for ${account}`);
    },
  };
}

// For tests and development only: plain JSON beside the index, so a test run never
// touches the real Keychain. Never point real logins at it.
function fileBackend() {
  const file = path.join(vaultHome(), 'vault-secrets.test.json');
  const load = () => readJson(file, {});
  return {
    get: (account) => load()[account] ?? null,
    set(account, value) { const all = load(); all[account] = value; writePrivate(file, all); },
    delete(account) { const all = load(); delete all[account]; writePrivate(file, all); },
  };
}

const secrets = () => (process.env.NEBI_VAULT_BACKEND === 'file' ? fileBackend() : keychainBackend());

// ---------- TOTP (RFC 6238) ----------

function base32Decode(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = text.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, value = 0;
  const bytes = [];
  for (const char of clean) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw usage('TOTP secret is not valid base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  if (!bytes.length) throw usage('TOTP secret is empty');
  return Buffer.from(bytes);
}

function parseTotp(input) {
  const text = input.trim();
  if (!text.toLowerCase().startsWith('otpauth://')) return { key: base32Decode(text), algorithm: 'sha1', digits: 6, period: 30 };
  let url;
  try { url = new URL(text); } catch { throw usage('otpauth URI does not parse'); }
  const params = url.searchParams;
  const algorithm = (params.get('algorithm') || 'SHA1').toLowerCase();
  const digits = Number(params.get('digits') || 6);
  const period = Number(params.get('period') || 30);
  if (!['sha1', 'sha256', 'sha512'].includes(algorithm)) throw usage(`unsupported TOTP algorithm ${algorithm}`);
  if (!(digits >= 6 && digits <= 10) || !(period > 0)) throw usage('otpauth URI has invalid digits or period');
  return { key: base32Decode(params.get('secret') || ''), algorithm, digits, period };
}

function totpNow(input) {
  const { key, algorithm, digits, period } = parseTotp(input);
  const now = process.env.NEBI_VAULT_NOW ? Number(process.env.NEBI_VAULT_NOW) : Math.floor(Date.now() / 1000);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / period)));
  const mac = crypto.createHmac(algorithm, key).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const number = mac.readUInt32BE(offset) & 0x7fffffff;
  return { code: String(number % 10 ** digits).padStart(digits, '0'), secondsLeft: period - (now % period) };
}

// ---------- lookups ----------

function normalizeDomain(value) {
  const text = String(value).trim().toLowerCase();
  let host = text;
  try { host = new URL(text.includes('://') ? text : `https://${text}`).hostname; } catch { /* keep the raw text */ }
  return host.replace(/^www\./, '');
}

const hostMatches = (host, domain) => host === domain || host.endsWith(`.${domain}`);

function resolve(index, query) {
  if (index.logins[query]) return [query, index.logins[query]];
  const host = normalizeDomain(query);
  const exact = Object.entries(index.logins).filter(([, login]) => login.domains.includes(host));
  const matches = exact.length ? exact : Object.entries(index.logins).filter(([, login]) => login.domains.some((d) => hostMatches(host, d)));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw usage(`several logins match ${query}: ${matches.map(([id]) => id).join(', ')}; use an id`);
  throw notFound(`no login for ${query}`);
}

// ---------- stdin ----------

function hiddenPrompt(label) {
  return new Promise((resolvePrompt, reject) => {
    process.stderr.write(label);
    const input = process.stdin;
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    let value = '';
    const done = (error) => {
      input.setRawMode(false);
      input.pause();
      input.off('data', onData);
      process.stderr.write('\n');
      error ? reject(error) : resolvePrompt(value);
    };
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return done();
        if (char === '\u0003') return done(usage('cancelled'));
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    input.on('data', onData);
  });
}

async function readSecrets(wantTotp) {
  if (process.stdin.isTTY) {
    const password = await hiddenPrompt('Password: ');
    const totp = wantTotp ? await hiddenPrompt('TOTP secret or otpauth:// URI: ') : null;
    return { password, totp };
  }
  const lines = fs.readFileSync(0, 'utf8').split(/\r?\n/);
  return { password: lines[0] ?? '', totp: wantTotp ? lines[1] ?? '' : null };
}

// ---------- commands ----------

function requireId(id) {
  if (!id) throw usage('missing <id>');
  if (!/^[a-z0-9][a-z0-9._-]{0,99}$/.test(id)) throw usage('id must be lowercase letters, digits, dot, dash or underscore');
  return id;
}

function list(values) {
  const rows = Object.entries(loadIndex().logins)
    .filter(([, login]) => !values.project || login.projects.includes(values.project))
    .map(([id, login]) => ({ id, domains: login.domains, username: login.username, twoFactor: login.twoFactor, projects: login.projects }));
  if (values.json) return console.log(JSON.stringify(rows, null, 2));
  if (!rows.length) return console.log('no logins');
  for (const row of rows) console.log(`${row.id}\t${row.domains.join(',')}\t${row.username}\t2FA ${row.twoFactor}`);
}

async function add(id, values) {
  requireId(id);
  if (!values.domain?.length) throw usage('add needs at least one --domain');
  if (!values.username) throw usage('add needs --username');
  if (values.twofactor && !TWO_FACTOR.includes(values.twofactor)) throw usage(`--twofactor must be one of ${TWO_FACTOR.join(', ')}`);
  const { password, totp } = await readSecrets(values.totp);
  if (!password) throw usage('empty password on stdin');
  if (values.totp) totpNow(totp); // reject a bad secret before anything is stored
  const store = secrets();
  store.set(`${id}:password`, password);
  if (values.totp) store.set(`${id}:totp`, totp.trim());
  const index = loadIndex();
  const old = index.logins[id] ?? {};
  index.logins[id] = {
    domains: [...new Set(values.domain.map(normalizeDomain))],
    username: values.username,
    twoFactor: values.twofactor ?? (values.totp ? 'totp' : old.twoFactor ?? 'none'),
    projects: values.project ?? old.projects ?? [],
    notes: values.notes ?? old.notes ?? '',
    updatedAt: new Date().toISOString(),
  };
  saveIndex(index);
  console.log(`stored ${id}`);
}

function remove(id) {
  const index = loadIndex();
  if (!index.logins[id]) throw notFound(`no login ${id}`);
  const store = secrets();
  store.delete(`${id}:password`);
  store.delete(`${id}:totp`);
  delete index.logins[id];
  saveIndex(index);
  console.log(`removed ${id}`);
}

function get(query, values) {
  const [id, login] = resolve(loadIndex(), query);
  const store = secrets();
  const result = { id, domains: login.domains, username: login.username, twoFactor: login.twoFactor, notes: login.notes };
  const totpSecret = store.get(`${id}:totp`);
  if (totpSecret) result.totp = totpNow(totpSecret);
  if (values['show-password']) result.password = store.get(`${id}:password`);
  console.log(JSON.stringify(result, null, 2));
}

function totp(query) {
  const [id] = resolve(loadIndex(), query);
  const secret = secrets().get(`${id}:totp`);
  if (!secret) throw notFound(`no TOTP secret for ${id}`);
  console.log(JSON.stringify({ id, ...totpNow(secret) }));
}

// RFC 4180: quoted fields may hold commas, doubled quotes and newlines.
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += char;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((cell) => cell !== ''));
}

function importChrome(file, values) {
  if (!file) throw usage('missing <file.csv>');
  let text;
  try { text = fs.readFileSync(file, 'utf8').replace(/^﻿/, ''); } catch { throw notFound(`cannot read ${file}`); }
  const [header = [], ...rows] = parseCsv(text);
  const column = Object.fromEntries(header.map((name, i) => [name.trim().toLowerCase(), i]));
  if (column.url === undefined || column.password === undefined || column.username === undefined) throw usage('CSV needs url, username and password columns');
  const index = loadIndex();
  const store = secrets();
  const counts = { imported: 0, updated: 0, skipped: 0 };
  try {
    for (const row of rows) {
      const password = row[column.password] ?? '';
      const username = row[column.username] ?? '';
      let host = '';
      try { host = normalizeDomain(new URL(row[column.url]).hostname); } catch { /* counted as skipped */ }
      if (!host || !password) { counts.skipped++; continue; }
      // Re-importing the same export updates a login instead of piling up -2, -3 copies.
      const same = Object.entries(index.logins).find(([, login]) => login.domains.includes(host) && login.username === username);
      let id = same?.[0];
      if (!id) {
        const base = host.replace(/[^a-z0-9._-]/g, '-');
        id = base;
        for (let n = 2; index.logins[id]; n++) id = `${base}-${n}`;
      }
      store.set(`${id}:password`, password);
      index.logins[id] = {
        domains: same ? same[1].domains : [host],
        username,
        twoFactor: same?.[1].twoFactor ?? 'none',
        projects: same?.[1].projects ?? [],
        notes: row[column.note] ?? same?.[1].notes ?? '',
        updatedAt: new Date().toISOString(),
      };
      counts[same ? 'updated' : 'imported']++;
    }
  } finally {
    saveIndex(index); // keep whatever was stored even if a later row failed
  }
  let tail = '';
  if (values.delete) {
    if (counts.skipped) tail = `; kept the CSV because ${counts.skipped} row(s) were not stored`;
    else { fs.rmSync(file); tail = '; CSV deleted'; }
  }
  console.log(`imported ${counts.imported}, updated ${counts.updated}, skipped ${counts.skipped}${tail}`);
}

// ---------- Chrome over CDP ----------

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

async function findPage(port, login, id) {
  let targets;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    targets = await response.json();
  } catch {
    throw notFound(`no Chrome DevTools on 127.0.0.1:${port}`);
  }
  // Chrome lists the most recently active target first.
  const page = targets.find((t) => {
    if (t.type !== 'page' || !t.webSocketDebuggerUrl) return false;
    try { return login.domains.some((d) => hostMatches(normalizeDomain(new URL(t.url).hostname), d)); } catch { return false; }
  });
  if (!page) throw notFound(`no open page in Chrome on port ${port} matches ${id} (${login.domains.join(', ')})`);
  const url = new URL(page.url);
  // Never type a password into a page that would send it in clear text.
  if (url.protocol !== 'https:' && !LOOPBACK.has(url.hostname)) throw notFound(`refusing to fill ${url.origin}: not https`);
  return { ws: page.webSocketDebuggerUrl, where: `${url.origin}${url.pathname}` };
}

function evaluate(wsUrl, expression) {
  return new Promise((resolveEval, reject) => {
    const socket = new WebSocket(wsUrl);
    const timer = setTimeout(() => { socket.close(); reject(backendError('Chrome did not answer within 10 s')); }, 10_000);
    socket.onerror = () => { clearTimeout(timer); reject(backendError('cannot connect to the Chrome page')); };
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      clearTimeout(timer);
      socket.close();
      const failure = message.error?.message || message.result?.exceptionDetails?.exception?.description;
      if (failure) reject(backendError(`page script failed: ${failure.split('\n')[0]}`));
      else resolveEval(message.result.result.value);
    };
  });
}

// Runs inside the page. Shared helpers for both fill scripts.
function pageHelpers() {
  const visible = (el) => !el.disabled && el.type !== 'hidden' && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const inputs = () => [...document.querySelectorAll('input')].filter(visible);
  // React and Vue track the value through the native setter and listen for input events.
  const setValue = (el, value) => {
    el.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const submit = (field) => {
    const scope = field.form || document;
    const buttons = [...scope.querySelectorAll('button, input[type=submit], [role=button]')].filter(visible);
    const button = buttons.find((b) => b.type === 'submit')
      || buttons.find((b) => /next|continue|sign in|log ?in|submit|verify|confirm/i.test(b.textContent || b.value || ''));
    if (button) { button.click(); return true; }
    if (field.form) { field.form.requestSubmit(); return true; }
    return false;
  };
  return { visible, inputs, setValue, submit };
}

function fillLoginInPage(helpers, username, password, wantSubmit) {
  const { inputs, setValue, submit } = helpers;
  const all = inputs();
  const passwords = all.filter((el) => el.type === 'password');
  const passwordField = passwords.find((el) => el.autocomplete === 'current-password')
    || passwords.find((el) => el.autocomplete !== 'new-password') || passwords[0];
  const textual = all.filter((el) => ['text', 'email', 'tel', ''].includes(el.type));
  const named = (el) => /user|email|login|account|identifier/i.test(`${el.name} ${el.id}`);
  const before = (el) => !passwordField || (passwordField.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING);
  const userField = textual.find((el) => el.autocomplete === 'username')
    || textual.find((el) => el.type === 'email')
    || textual.find(named)
    || (passwordField ? textual.filter(before).pop() : null);
  const filled = [];
  if (userField) { setValue(userField, username); filled.push('username'); }
  if (passwordField) { setValue(passwordField, password); filled.push('password'); }
  const last = passwordField || userField;
  return { filled, submitted: Boolean(last && wantSubmit && submit(last)) };
}

function fillOtpInPage(helpers, code, wantSubmit) {
  const { inputs, setValue, submit } = helpers;
  const all = inputs().filter((el) => !['password', 'checkbox', 'radio', 'submit', 'button'].includes(el.type));
  const otpish = (el) => /otp|code|token|2fa|mfa|totp|verif/i.test(`${el.name} ${el.id}`);
  const single = all.find((el) => el.autocomplete === 'one-time-code' && el.maxLength !== 1)
    || all.find((el) => el.maxLength === code.length && (el.inputMode === 'numeric' || otpish(el)))
    || all.find((el) => el.maxLength !== 1 && otpish(el));
  if (single) {
    setValue(single, code);
    return { filled: ['otp'], submitted: Boolean(wantSubmit && submit(single)) };
  }
  const boxes = all.filter((el) => el.maxLength === 1);
  if (boxes.length < code.length) return { filled: [], submitted: false };
  [...code].forEach((digit, i) => setValue(boxes[i], digit));
  return { filled: [`otp (${code.length} boxes)`], submitted: Boolean(wantSubmit && submit(boxes[code.length - 1])) };
}

// The project's agent Chrome (agent-chrome.mjs) unless a port is given; 9222 is often Nebi's own Chrome, never a default.
async function pagePort(values) {
  if (values.port || process.env.NEBI_AGENT_CHROME_PORT) return values.port || process.env.NEBI_AGENT_CHROME_PORT;
  try {
    const { resolveAgent } = await import('./agent-chrome.mjs');
    const agent = resolveAgent(process.cwd());
    if (agent) return String(agent.port);
  } catch { /* agent-chrome not deployed beside this file */ }
  throw new Error('no agent Chrome set up for this folder; pass --port');
}
// Helpers are inlined as source, not eval'd in the page, because strict CSP on login
// pages blocks eval() there. Values go in as JSON literals, so they cannot inject code.
const call = (fn, ...args) => `(${fn})((${pageHelpers})(), ${args.map((a) => JSON.stringify(a)).join(', ')})`;

async function fill(query, values) {
  const [id, login] = resolve(loadIndex(), query);
  const password = secrets().get(`${id}:password`);
  if (password === null) throw notFound(`no password stored for ${id}`);
  const page = await findPage(await pagePort(values), login, id);
  const result = await evaluate(page.ws, call(fillLoginInPage, login.username, password, Boolean(values.submit)));
  if (!result.filled.length) throw notFound(`no login fields found on ${page.where}`);
  console.log(JSON.stringify({ id, page: page.where, ...result }));
}

async function fillOtp(query, values) {
  const [id, login] = resolve(loadIndex(), query);
  const secret = secrets().get(`${id}:totp`);
  if (!secret) throw notFound(`no TOTP secret for ${id}`);
  const page = await findPage(await pagePort(values), login, id);
  const result = await evaluate(page.ws, call(fillOtpInPage, totpNow(secret).code, Boolean(values.submit)));
  if (!result.filled.length) throw notFound(`no one-time-code field found on ${page.where}`);
  console.log(JSON.stringify({ id, page: page.where, ...result }));
}

// ---------- main ----------

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        project: { type: 'string', multiple: true }, json: { type: 'boolean' },
        domain: { type: 'string', multiple: true }, username: { type: 'string' },
        twofactor: { type: 'string' }, notes: { type: 'string' }, totp: { type: 'boolean' },
        'show-password': { type: 'boolean' }, delete: { type: 'boolean' },
        port: { type: 'string' }, submit: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    throw usage(error.message);
  }
  const { values, positionals: [command, target, ...extra] } = parsed;
  if (values.help || !command) return console.log(USAGE);
  if (extra.length) throw usage(`unexpected argument ${extra[0]}`);
  const needTarget = () => { if (!target) throw usage(`${command} needs an id or domain`); return target; };
  switch (command) {
    case 'list': return list({ ...values, project: values.project?.[0] });
    case 'add': return add(target, values);
    case 'remove': return remove(needTarget());
    case 'get': return get(needTarget(), values);
    case 'totp': return totp(needTarget());
    case 'import-chrome': return importChrome(target, values);
    case 'fill': return fill(needTarget(), values);
    case 'fill-otp': return fillOtp(needTarget(), values);
    default: throw usage(`unknown command ${command}\n${USAGE}`);
  }
}

main().catch((error) => {
  const code = error instanceof VaultError ? error.code : 3;
  process.stderr.write(`vault: ${error.message}\n`);
  process.exitCode = code;
});
