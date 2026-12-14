import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const vault = path.join(root, 'claude-home/nebi/vault.mjs');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-vault-')));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

// The RFC 6238 test secret, ASCII "12345678901234567890", in base32.
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const RFC_URI = `otpauth://totp/Example:alice?secret=${RFC_SECRET}&digits=8&issuer=Example`;

let count = 0;
// A fresh vault folder on the file backend, so no test ever reaches the Keychain.
function home() {
  const dir = path.join(temp, `v${count++}`);
  fs.mkdirSync(dir);
  return dir;
}

const envFor = (dir, extra = {}) => ({ ...process.env, NEBI_VAULT_HOME: dir, NEBI_VAULT_BACKEND: 'file', ...extra });

function run(dir, args, { input = '', env = {} } = {}) {
  return spawnSync(process.execPath, [vault, ...args], { input, encoding: 'utf8', cwd: temp, env: envFor(dir, env) });
}

function ok(dir, args, options) {
  const result = run(dir, args, options);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

// Async spawn, because the test process also serves the login pages Chrome loads.
function runAsync(dir, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [vault, ...args], { cwd: temp, env: envFor(dir, env) });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdin.end();
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('add, list, get and remove round-trip on the file backend; the password stays hidden', () => {
  const dir = home();
  ok(dir, ['add', 'shop', '--domain', 'https://www.example.com/login', '--domain', 'example.org', '--username', 'agent@example.com', '--project', 'demo', '--notes', 'test login'], { input: 's3cret pass\n' });

  const index = JSON.parse(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8'));
  assert.deepEqual(index.logins.shop.domains, ['example.com', 'example.org']);
  assert.equal(index.logins.shop.twoFactor, 'none');
  assert.ok(!JSON.stringify(index).includes('s3cret'), 'the index never holds a secret');
  if (process.platform !== 'win32') { // Windows files have no permission bits
    assert.equal(fs.statSync(path.join(dir, 'vault.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(dir, 'vault-secrets.test.json')).mode & 0o777, 0o600);
  }

  const listed = ok(dir, ['list']);
  assert.match(listed, /^shop\texample\.com,example\.org\tagent@example\.com\t2FA none$/m);
  assert.ok(!listed.includes('s3cret'));
  assert.deepEqual(JSON.parse(ok(dir, ['list', '--project', 'demo', '--json'])).map((l) => l.id), ['shop']);
  assert.deepEqual(JSON.parse(ok(dir, ['list', '--project', 'other', '--json'])), []);

  const hidden = ok(dir, ['get', 'shop']);
  assert.ok(!hidden.includes('s3cret'), hidden);
  assert.equal(JSON.parse(hidden).username, 'agent@example.com');
  assert.equal(JSON.parse(ok(dir, ['get', 'shop', '--show-password'])).password, 's3cret pass');

  // By domain: a bare host, a subdomain, and a full URL all find it.
  for (const query of ['example.org', 'accounts.example.com', 'https://example.com/x']) {
    assert.equal(JSON.parse(ok(dir, ['get', query])).id, 'shop', query);
  }
  const missing = run(dir, ['get', 'nothing.example.net']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^vault: no login for nothing\.example\.net\n$/);

  ok(dir, ['remove', 'shop']);
  assert.equal(run(dir, ['get', 'shop']).status, 2);
  assert.equal(run(dir, ['remove', 'shop']).status, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'vault-secrets.test.json'), 'utf8')), {});
});

test('usage errors exit 1 in one plain line', () => {
  const dir = home();
  for (const args of [['add', 'x', '--username', 'u'], ['add', 'Bad Id', '--domain', 'example.com', '--username', 'u'], ['bogus'], ['get'], ['list', '--nope']]) {
    const result = run(dir, args, { input: 'pw\n' });
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /^vault: /);
  }
  assert.equal(run(dir, ['add', 'x', '--domain', 'example.com', '--username', 'u'], { input: '\n' }).status, 1, 'empty password');
});

test('TOTP matches the RFC 6238 SHA1 vectors', () => {
  const dir = home();
  ok(dir, ['add', 'rfc', '--domain', 'example.com', '--username', 'u', '--totp'], { input: `pw\n${RFC_URI}\n` });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8')).logins.rfc.twoFactor, 'totp');
  for (const [now, code, left] of [[59, '94287082', 1], [1111111109, '07081804', 1], [1111111111, '14050471', 29], [1234567890, '89005924', 30], [2000000000, '69279037', 10]]) {
    const result = JSON.parse(ok(dir, ['totp', 'rfc'], { env: { NEBI_VAULT_NOW: String(now) } }));
    assert.equal(result.code, code, `T=${now}`);
    assert.equal(result.secondsLeft, left, `T=${now}`);
  }
  // get shows the code; a bare base32 secret defaults to 6 digits and 30 s.
  assert.equal(JSON.parse(ok(dir, ['get', 'example.com'], { env: { NEBI_VAULT_NOW: '59' } })).totp.code, '94287082');
  ok(dir, ['add', 'plain', '--domain', 'example.net', '--username', 'u', '--totp'], { input: `pw\n${RFC_SECRET}\n` });
  assert.equal(JSON.parse(ok(dir, ['totp', 'plain'], { env: { NEBI_VAULT_NOW: '59' } })).code, '287082');
  assert.equal(run(dir, ['add', 'bad', '--domain', 'example.io', '--username', 'u', '--totp'], { input: 'pw\nnot base32!\n' }).status, 1);
  assert.equal(run(dir, ['totp', 'example.net-missing']).status, 2);
});

test('import-chrome parses quoted fields, dedupes hosts, and deletes the CSV only when every row is stored', () => {
  const dir = home();
  const csv = path.join(dir, 'export.csv');
  fs.writeFileSync(csv, [
    'name,url,username,password,note',
    'example.com,https://www.example.com/login,first@example.com,"pa,ss ""quoted""",',
    'example.com,https://example.com/,second@example.com,"multi\nline",',
    'shop.example.org,https://shop.example.org/account,"user, with comma",plain,"a note, with comma\nand a newline"',
    '',
  ].join('\r\n'));
  const out = ok(dir, ['import-chrome', csv, '--delete']);
  assert.equal(out.trim(), 'imported 3, updated 0, skipped 0; CSV deleted');
  assert.ok(!fs.existsSync(csv));

  const logins = JSON.parse(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8')).logins;
  assert.deepEqual(Object.keys(logins).sort(), ['example.com', 'example.com-2', 'shop.example.org']);
  assert.equal(logins['shop.example.org'].username, 'user, with comma');
  assert.equal(logins['shop.example.org'].notes, 'a note, with comma\nand a newline');
  assert.equal(JSON.parse(ok(dir, ['get', 'example.com', '--show-password'])).password, 'pa,ss "quoted"');
  assert.equal(JSON.parse(ok(dir, ['get', 'example.com-2', '--show-password'])).password, 'multi\nline');

  // A re-import updates in place; a row it cannot store keeps the CSV.
  fs.writeFileSync(csv, 'name,url,username,password,note\nx,https://example.com/,first@example.com,newpass,\ny,not a url,u,p,\n');
  const second = ok(dir, ['import-chrome', csv, '--delete']);
  assert.equal(second.trim(), 'imported 0, updated 1, skipped 1; kept the CSV because 1 row(s) were not stored');
  assert.ok(fs.existsSync(csv));
  assert.ok(!second.includes('newpass'));
  assert.equal(JSON.parse(ok(dir, ['get', 'example.com', '--show-password'])).password, 'newpass');
});

// ---------- keychain backend (stubbed security binary) ----------

// A stand-in for /usr/bin/security: the same CLI surface the keychain backend drives,
// backed by a JSON file, logging every interactive command for assertions. Run
// through node (NEBI_VAULT_SECURITY), so this works on Windows too.
const STUB_SECURITY = `
import fs from 'node:fs';
const args = process.argv.slice(2);
const read = () => { try { return JSON.parse(fs.readFileSync(process.env.STUB_STORE, 'utf8')); } catch { return {}; } };
const opt = (name) => args[args.indexOf(name) + 1];
if (args[0] === 'find-generic-password') {
  const value = read()[opt('-a')];
  if (value === undefined) { console.error('The specified item could not be found in the keychain.'); process.exit(44); }
  // Like the real tool: printable data comes back quoted, anything else as 0x hex.
  if ([...value].every((c) => c >= ' ' && c <= '~')) console.error('password: "' + value + '"');
  else console.error('password: 0x' + Buffer.from(value, 'utf8').toString('hex'));
} else if (args[0] === '-i') {
  const command = fs.readFileSync(0, 'utf8');
  fs.appendFileSync(process.env.STUB_LOG, command);
  const all = read();
  all[command.match(/-a ([^ ]+)/)[1]] = Buffer.from(command.match(/-X ([0-9A-Fa-f]+)/)[1], 'hex').toString('utf8');
  fs.writeFileSync(process.env.STUB_STORE, JSON.stringify(all));
} else if (args[0] === 'delete-generic-password') {
  const all = read();
  delete all[opt('-a')];
  fs.writeFileSync(process.env.STUB_STORE, JSON.stringify(all));
} else process.exit(1);
`;

test('the keychain backend stores, parses and deletes via the security CLI', () => {
  const dir = home();
  const stub = path.join(temp, 'fake-security.mjs');
  fs.writeFileSync(stub, STUB_SECURITY);
  const store = path.join(dir, 'keychain.json');
  const cmdlog = path.join(dir, 'security-commands.log');
  // No NEBI_VAULT_BACKEND: this run exercises the production keychain default.
  const kc = (args, { input = '', env = {} } = {}) => {
    const full = { ...process.env, NEBI_VAULT_HOME: dir, NEBI_VAULT_SECURITY: stub, STUB_STORE: store, STUB_LOG: cmdlog, ...env };
    delete full.NEBI_VAULT_BACKEND;
    return spawnSync(process.execPath, [vault, ...args], { input, encoding: 'utf8', cwd: temp, env: full });
  };
  const kcOk = (args, options) => {
    const result = kc(args, options);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };

  kcOk(['add', 'shop', '--domain', 'example.com', '--username', 'agent@example.com', '--totp'], { input: `ascii pw
${RFC_SECRET}
` });
  // The write goes through the interactive -i form with the secret as hex, never in argv.
  const commands = fs.readFileSync(cmdlog, 'utf8');
  assert.match(commands, /add-generic-password -U -s nebi-vault -a shop:password -T \/usr\/bin\/security -X [0-9a-f]+/);
  assert.match(commands, /add-generic-password -U -s nebi-vault -a shop:totp -T \/usr\/bin\/security -X [0-9a-f]+/);

  // get parses the quoted password form; totp reads the stored secret back.
  assert.equal(JSON.parse(kcOk(['get', 'shop', '--show-password'])).password, 'ascii pw');
  assert.equal(JSON.parse(kcOk(['totp', 'shop'], { env: { NEBI_VAULT_NOW: '59' } })).code, '287082');

  // A non-printable password round-trips through the 0x hex form.
  kcOk(['add', 'uni', '--domain', 'example.net', '--username', 'u'], { input: `pässwörd
` });
  assert.equal(JSON.parse(kcOk(['get', 'uni', '--show-password'])).password, 'pässwörd');
  // A missing item (uni has no totp) is the exit-44 path, not an error.
  assert.equal(JSON.parse(kcOk(['get', 'uni'])).totp, undefined);

  // remove deletes both items from the "keychain".
  kcOk(['remove', 'shop']);
  assert.equal(kc(['get', 'shop']).status, 2);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(store, 'utf8'))), ['uni:password']);
});

// ---------- fill against a real headless Chrome ----------

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// Some sandboxes ship the Chrome binary but a headless tab opened with a raw
// /json/new?<url> never loads, so the real-browser test below cannot work there.
// Probe once in a child process (synchronously, so this module stays synchronous),
// opening a page exactly the way the test does, instead of trusting the binary path.
const CHROME_PROBE = `
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
const CHROME = ${JSON.stringify(CHROME)};
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><input id="p">'); });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const site = \`http://127.0.0.1:\${server.address().port}\`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-chrome-probe-'));
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', \`--user-data-dir=\${profile}\`, '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
let answer = false;
try {
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 80 && !fs.existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 100));
  if (!fs.existsSync(portFile)) throw new Error('no DevToolsActivePort');
  const port = fs.readFileSync(portFile, 'utf8').split('\\n')[0];
  const created = await (await fetch(\`http://127.0.0.1:\${port}/json/new?\${site}/\`, { method: 'PUT' })).json();
  if (!created.webSocketDebuggerUrl) throw new Error('no target');
  await new Promise((r) => setTimeout(r, 2000));
  const socket = new WebSocket(created.webSocketDebuggerUrl);
  const value = await new Promise((resolve) => {
    const timer = setTimeout(() => { socket.close(); resolve(null); }, 8000);
    socket.onerror = () => { clearTimeout(timer); resolve(null); };
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.querySelectorAll("input").length > 0 && document.querySelector("#p").getClientRects().length > 0', returnByValue: true } }));
    socket.onmessage = (event) => { const m = JSON.parse(event.data); if (m.id !== 1) return; clearTimeout(timer); socket.close(); resolve(m.result?.result?.value ?? null); };
  });
  answer = value === true;
} catch { answer = false; }
finally {
  chrome.kill();
  await once(chrome, 'exit').catch(() => {});
  server.closeAllConnections?.();
  server.close();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* the crashpad handler may keep the dir busy */ }
}
console.log(answer);
`;
const chromeDrivesPages = (() => {
  if (!fs.existsSync(CHROME)) return false;
  const r = spawnSync(process.execPath, ['--input-type=module', '--eval', CHROME_PROBE], { encoding: 'utf8', timeout: 45_000 });
  return r.status === 0 && r.stdout.trim() === 'true';
})();

// Each form keeps its own state from input events, like a React form, and posts
// that state (not the DOM value) so the test proves the events fired.
const PAGES = {
  '/single': `<form id="f"><input name="email" type="email" autocomplete="username"><input type="password" autocomplete="current-password"><button type="submit">Sign in</button></form>
<script>const s={};document.querySelectorAll('input').forEach((el,i)=>el.addEventListener('input',e=>s[i]=e.target.value));
f.onsubmit=e=>{e.preventDefault();fetch('/done?form=single&user='+encodeURIComponent(s[0]||'')+'&pass='+encodeURIComponent(s[1]||''))};</script>`,
  '/two-step': `<form id="f"><div id="step1"><input id="identifier" type="text"><button type="submit">Next</button></div>
<div id="step2" hidden><input type="password" name="pw"><button type="submit">Sign in</button></div></form>
<script>const s={};identifier.oninput=e=>s.user=e.target.value;document.querySelector('[name=pw]').oninput=e=>s.pass=e.target.value;
f.onsubmit=e=>{e.preventDefault();if(step2.hidden){step1.hidden=true;step2.hidden=false;return}fetch('/done?form=two-step&user='+encodeURIComponent(s.user||'')+'&pass='+encodeURIComponent(s.pass||''))};</script>`,
  '/otp': `<form id="f">${'<input inputmode="numeric" maxlength="1">'.repeat(6)}<button type="submit">Verify</button></form>
<script>const s=[];document.querySelectorAll('input').forEach((el,i)=>el.addEventListener('input',e=>s[i]=e.target.value));
f.onsubmit=e=>{e.preventDefault();fetch('/done?form=otp&code='+s.join(''))};</script>`,
};

test('fill and fill-otp drive a real headless Chrome', { skip: !chromeDrivesPages && 'Google Chrome not installed or headless tabs cannot load pages here' }, async (t) => {
  const submissions = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/done') submissions.push(Object.fromEntries(url.searchParams));
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGES[url.pathname] ? `<!doctype html><title>login</title>${PAGES[url.pathname]}` : 'ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const site = `http://127.0.0.1:${server.address().port}`;

  const profile = fs.mkdtempSync(path.join(temp, 'chrome-'));
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
  t.after(async () => {
    server.close();
    if (chrome.exitCode === null) { chrome.kill(); await once(chrome, 'exit'); }
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* helper processes may still write after the main one exits (ENOTEMPTY on CI) */ }
  });

  const until = async (check, what, ms = 15_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      const value = await check();
      if (value) return value;
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const portFile = path.join(profile, 'DevToolsActivePort');
  const port = await until(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').split('\n')[0], 'DevToolsActivePort');
  const devtools = `http://127.0.0.1:${port}`;

  // Open one login page at a time, so the vault has exactly one 127.0.0.1 page to pick.
  // The page is ready once the command under test, without --submit, finds its fields.
  async function open(pathname, command = 'fill') {
    const target = await (await fetch(`${devtools}/json/new?${site}${pathname}`, { method: 'PUT' })).json();
    await until(async () => (await runAsync(dir, [command, 'local', '--port', port], env)).status === 0, `${pathname} to load`);
    return target;
  }
  const close = (target) => fetch(`${devtools}/json/close/${target.id}`);

  const dir = home();
  ok(dir, ['add', 'local', '--domain', '127.0.0.1', '--username', 'agent@example.com', '--totp'], { input: `hunter2 "quoted"\n${RFC_SECRET}\n` });
  const env = { NEBI_VAULT_NOW: '59' };

  // No page open for the login yet.
  const none = await runAsync(dir, ['fill', 'local', '--port', port]);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /no open page/);

  let page = await open('/single');
  let result = await runAsync(dir, ['fill', 'local', '--port', port, '--submit']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes('hunter2'), 'the password never reaches stdout');
  assert.deepEqual(JSON.parse(result.stdout).filled, ['username', 'password']);
  assert.deepEqual(await until(() => submissions.find((s) => s.form === 'single'), 'single submit'), { form: 'single', user: 'agent@example.com', pass: 'hunter2 "quoted"' });
  await close(page);

  page = await open('/two-step');
  result = await runAsync(dir, ['fill', '127.0.0.1', '--port', port, '--submit']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).filled, ['username']);
  result = await runAsync(dir, ['fill', 'local', '--port', port, '--submit']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).filled, ['password']);
  assert.deepEqual(await until(() => submissions.find((s) => s.form === 'two-step'), 'two-step submit'), { form: 'two-step', user: 'agent@example.com', pass: 'hunter2 "quoted"' });
  await close(page);

  page = await open('/otp', 'fill-otp');
  result = await runAsync(dir, ['fill-otp', 'local', '--port', port, '--submit'], env);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).filled, ['otp (6 boxes)']);
  assert.equal((await until(() => submissions.find((s) => s.form === 'otp'), 'otp submit')).code, '287082');
  await close(page);

  // The guard in a real browser: a login form on another host is refused even when the
  // session names its tab, and nothing is typed into it.
  const otherSite = site.replace('127.0.0.1', 'localhost');
  const other = await (await fetch(`${devtools}/json/new?${otherSite}/single`, { method: 'PUT' })).json();
  await until(async () => (await (await fetch(`${devtools}/json/list`)).json()).some((t) => t.id === other.id && t.url.startsWith(otherSite)), 'the localhost tab');
  result = await runAsync(dir, ['fill', 'local', '--port', port, '--tab', other.id, '--submit']);
  assert.equal(result.status, 2);
  assert.equal(result.stderr, `vault: refusing to fill ${otherSite} for local: not 127.0.0.1\n`);
  assert.equal(submissions.filter((s) => s.form === 'single').length, 1, 'the refused form was never submitted');

  // Passkeys (prototype) on the localhost tab (WebAuthn takes no IP address as rpId). The
  // vault holds a virtual authenticator while it waits; a second DevTools session plays
  // the agent's click, as the chrome-devtools MCP would.
  ok(dir, ['add', 'pk', '--domain', 'localhost', '--username', 'agent@example.com'], { input: 'pw\n' });
  const pageEval = (expression) => new Promise((resolveEval, reject) => {
    const socket = new WebSocket(other.webSocketDebuggerUrl);
    socket.onerror = () => reject(new Error('cannot reach the tab'));
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, userGesture: true, awaitPromise: true, returnByValue: true } }));
    socket.onmessage = (event) => { const m = JSON.parse(event.data); if (m.id === 1) { socket.close(); resolveEval(m.result?.result?.value); } };
  });
  const waiting = (args) => {
    const child = spawn(process.execPath, [vault, ...args, '--port', port, '--tab', other.id, '--wait', '20'], { cwd: temp, env: envFor(dir) });
    let stdout = '', stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const ready = new Promise((resolveReady) => child.stdout.on('data', (d) => { stdout += d; if (stdout.includes('\n')) resolveReady(JSON.parse(stdout.split('\n')[0])); }));
    const done = new Promise((resolveDone) => child.on('close', (status) => resolveDone({ status, stdout, stderr })));
    return { ready, done };
  };
  const create = `navigator.credentials.create({ publicKey: { challenge: new Uint8Array(16), rp: { id: 'localhost', name: 'Test' }, user: { id: new Uint8Array([7]), name: 'agent', displayName: 'Agent' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { residentKey: 'required', userVerification: 'required' }, timeout: 5000 } }).then(() => 'created', (e) => e.name)`;
  const signIn = `navigator.credentials.get({ publicKey: { challenge: new Uint8Array(16), rpId: 'localhost', userVerification: 'required', timeout: 3000 } }).then(() => 'signed in', (e) => e.name)`;
  const secretsFile = path.join(dir, 'vault-secrets.test.json');
  const storedPasskey = () => JSON.parse(JSON.parse(fs.readFileSync(secretsFile, 'utf8'))['pk:passkey']);

  let held = waiting(['passkey', 'pk', '--register']);
  assert.deepEqual(await held.ready, { id: 'pk', page: `${otherSite}/single`, waiting: 'register', seconds: 20 });
  assert.equal(await pageEval(create), 'created');
  result = await held.done;
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)), { id: 'pk', passkey: 'registered', rpId: 'localhost' });
  const registered = storedPasskey();
  assert.equal(registered.rpId, 'localhost');
  assert.ok(registered.privateKey && !result.stdout.includes(registered.privateKey), 'the private key is stored, never printed');
  assert.equal(JSON.parse(ok(dir, ['get', 'pk'])).passkey, true);

  // Once the command has gone, the page has no passkey to use.
  assert.equal(await pageEval(signIn), 'NotAllowedError');

  held = waiting(['passkey', 'pk']);
  assert.equal((await held.ready).waiting, 'sign in');
  assert.equal(await pageEval(signIn), 'signed in');
  result = await held.done;
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)), { id: 'pk', passkey: 'used', rpId: 'localhost' });
  assert.ok(storedPasskey().signCount > registered.signCount, 'the raised signature counter is kept');
  await close(other);

  // The port also comes from NEBI_AGENT_CHROME_PORT; a dead port is a clean "not found".
  const dead = await runAsync(dir, ['fill', 'local'], { NEBI_AGENT_CHROME_PORT: '1' });
  assert.equal(dead.status, 2);
  assert.match(dead.stderr, /^vault: Chrome DevTools on 127\.0\.0\.1:1 did not answer; run node ~\/\.claude\/nebi\/agent-chrome\.mjs restart, then retry\n$/);
});

// ---------- appended coverage: usage surface, update-in-place, malformed input, backend fallback, stubbed CDP ----------

// RFC 6238 Appendix B seeds (32 and 64 bytes) in base32, for the SHA-256 / SHA-512 vectors.
const B32_SHA256 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA';
const B32_SHA512 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA';

// Every backend failure must be one plain "vault: ..." line, never a stack trace.
const oneLine = (r) => {
  const lines = r.stderr.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, r.stderr);
  assert.match(lines[0], /^vault: /);
  assert.doesNotMatch(r.stderr, /^\s+at /m, 'no stack trace');
};

test('no command or --help prints usage with exit 0; extra positionals exit 1', () => {
  const dir = home();
  for (const args of [[], ['--help'], ['-h']]) {
    const r = run(dir, args);
    assert.equal(r.status, 0, JSON.stringify(args));
    assert.match(r.stdout, /^usage: node vault\.mjs <command>\n/);
    assert.equal(r.stderr, '');
  }
  const extra = run(dir, ['totp', 'x', 'surplus']);
  assert.equal(extra.status, 1);
  assert.match(extra.stderr, /^vault: unexpected argument surplus\n$/);
  assert.equal(run(dir, ['get', 'a', 'b']).status, 1);
});

test('re-adding an existing id updates in place and keeps projects, notes and 2FA', () => {
  const dir = home();
  ok(dir, ['add', 'shop', '--domain', 'https://Old.Example.COM:8443/x', '--domain', 'WWW.Example.ORG', '--username', 'old', '--project', 'p1', '--notes', 'keep me', '--twofactor', 'app'], { input: 'pw1\n' });
  let login = JSON.parse(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8')).logins.shop;
  assert.deepEqual(login.domains, ['old.example.com', 'example.org'], 'domains are normalized: scheme, port, case and www are stripped');
  assert.equal(login.twoFactor, 'app');

  ok(dir, ['add', 'shop', '--domain', 'new.example.com', '--username', 'new'], { input: 'pw2\n' });
  login = JSON.parse(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8')).logins.shop;
  assert.deepEqual(login.domains, ['new.example.com'], 'a re-add replaces the domains, it does not merge them');
  assert.equal(login.username, 'new');
  assert.deepEqual(login.projects, ['p1'], 'projects survive a re-add that omits --project');
  assert.equal(login.notes, 'keep me', 'notes survive a re-add that omits --notes');
  assert.equal(login.twoFactor, 'app', 'twoFactor survives a re-add that omits --twofactor and --totp');
  assert.equal(JSON.parse(ok(dir, ['get', 'shop', '--show-password'])).password, 'pw2', 'the stored password is overwritten');

  // --totp flips 2FA to totp and stores the secret; a later re-add without --totp keeps both.
  ok(dir, ['add', 'shop', '--domain', 'new.example.com', '--username', 'new', '--totp'], { input: `pw3\n${RFC_SECRET}\n` });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8')).logins.shop.twoFactor, 'totp');
  ok(dir, ['add', 'shop', '--domain', 'new.example.com', '--username', 'new'], { input: 'pw4\n' });
  login = JSON.parse(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8')).logins.shop;
  assert.equal(login.twoFactor, 'totp', 'the old twoFactor is kept when the re-add omits --totp');
  assert.equal(JSON.parse(ok(dir, ['get', 'shop'], { env: { NEBI_VAULT_NOW: '59' } })).totp.code, '287082', 'the TOTP secret also survives');

  ok(dir, ['remove', 'shop']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'vault-secrets.test.json'), 'utf8')), {}, 'remove deletes the password and the TOTP secret');
});

test('a domain claimed by several logins is ambiguous: exit 1 naming the ids', () => {
  const dir = home();
  ok(dir, ['add', 'a', '--domain', 'dup.example.com', '--username', 'a'], { input: 'pa\n' });
  ok(dir, ['add', 'b', '--domain', 'dup.example.com', '--username', 'b'], { input: 'pb\n' });
  for (const query of ['dup.example.com', 'sub.dup.example.com']) {
    const r = run(dir, ['get', query]);
    assert.equal(r.status, 1, query);
    assert.match(r.stderr, new RegExp(`^vault: several logins match ${query.replace(/\./g, '\\.')}: a, b; use an id\\n$`));
  }
  assert.equal(JSON.parse(ok(dir, ['get', 'a'])).id, 'a', 'resolving by id still works');
});

test('otpauth URI edges: algorithm/digits/period validation, empty secret, unparseable URI, sha256/sha512, custom period', () => {
  const dir = home();
  const bad = (uri, message) => {
    const r = run(dir, ['add', 'bad', '--domain', 'bad.example.com', '--username', 'u', '--totp'], { input: `pw\n${uri}\n` });
    assert.equal(r.status, 1, uri);
    assert.match(r.stderr, new RegExp(`^vault: ${message}\\n$`), uri);
  };
  bad(`otpauth://totp/x?secret=${RFC_SECRET}&algorithm=MD5`, 'unsupported TOTP algorithm md5');
  bad(`otpauth://totp/x?secret=${RFC_SECRET}&digits=5`, 'otpauth URI has invalid digits or period');
  bad(`otpauth://totp/x?secret=${RFC_SECRET}&digits=11`, 'otpauth URI has invalid digits or period');
  bad(`otpauth://totp/x?secret=${RFC_SECRET}&digits=abc`, 'otpauth URI has invalid digits or period');
  bad(`otpauth://totp/x?secret=${RFC_SECRET}&period=0`, 'otpauth URI has invalid digits or period');
  bad('otpauth://totp/x', 'TOTP secret is empty');
  bad('otpauth://totp/x?secret=', 'TOTP secret is empty');
  bad('otpauth://[::1', 'otpauth URI does not parse');
  assert.ok(!fs.existsSync(path.join(dir, 'vault.json')), 'a rejected secret stores no index entry');
  assert.ok(!fs.existsSync(path.join(dir, 'vault-secrets.test.json')), 'a rejected secret writes no secret file');

  // No issuer param and default digits/period are fine.
  ok(dir, ['add', 'noissuer', '--domain', 'ni.example.com', '--username', 'u', '--totp'], { input: `pw\notpauth://totp/alice?secret=${RFC_SECRET}\n` });
  assert.equal(JSON.parse(ok(dir, ['totp', 'noissuer'], { env: { NEBI_VAULT_NOW: '59' } })).code, '287082');

  // RFC 6238 Appendix B vectors for SHA-256 and SHA-512 at 8 digits.
  ok(dir, ['add', 's256', '--domain', 's256.example.com', '--username', 'u', '--totp'], { input: `pw\notpauth://totp/x?secret=${B32_SHA256}&algorithm=SHA256&digits=8\n` });
  ok(dir, ['add', 's512', '--domain', 's512.example.com', '--username', 'u', '--totp'], { input: `pw\notpauth://totp/x?secret=${B32_SHA512}&algorithm=sha512&digits=8\n` });
  const at = (id, now) => JSON.parse(ok(dir, ['totp', id], { env: { NEBI_VAULT_NOW: String(now) } }));
  assert.equal(at('s256', 59).code, '46119246');
  assert.equal(at('s256', 1111111109).code, '68084774');
  assert.equal(at('s512', 59).code, '90693936');
  assert.equal(at('s512', 1111111109).code, '25091201');

  // A custom period shifts the counter window: T=59 with period=60 is counter 0.
  ok(dir, ['add', 'slow', '--domain', 'slow.example.com', '--username', 'u', '--totp'], { input: `pw\notpauth://totp/x?secret=${RFC_SECRET}&period=60\n` });
  const slow = at('slow', 59);
  assert.equal(slow.code, '755224');
  assert.equal(slow.secondsLeft, 1);

  // A login with no stored secret is a clean not-found, exit 2.
  ok(dir, ['add', 'plain', '--domain', 'plain.example.com', '--username', 'u'], { input: 'pw\n' });
  const noSecret = run(dir, ['totp', 'plain']);
  assert.equal(noSecret.status, 2);
  assert.match(noSecret.stderr, /^vault: no TOTP secret for plain\n$/);
});

test('a corrupted index or secrets file fails with a single plain vault: line and exit 3', () => {
  const dir = home();
  fs.writeFileSync(path.join(dir, 'vault.json'), '{ not json');
  for (const args of [['list'], ['get', 'x'], ['remove', 'x'], ['add', 'x', '--domain', 'd.example.com', '--username', 'u']]) {
    const r = run(dir, args, { input: 'pw\n' });
    assert.equal(r.status, 3, args.join(' '));
    assert.match(r.stderr, /^vault: cannot read .*vault\.json: /);
    oneLine(r);
  }

  const dir2 = home();
  ok(dir2, ['add', 'c', '--domain', 'c.example.com', '--username', 'u'], { input: 'pw\n' });
  fs.writeFileSync(path.join(dir2, 'vault-secrets.test.json'), 'not json either');
  const g = run(dir2, ['get', 'c', '--show-password']);
  assert.equal(g.status, 3);
  assert.match(g.stderr, /^vault: cannot read .*vault-secrets\.test\.json: /);
  oneLine(g);
});

test('an index that is valid JSON but not a vault object is rejected with a clear error', () => {
  const dir = home();
  fs.writeFileSync(path.join(dir, 'vault.json'), '[]');
  const r = run(dir, ['list']);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /^vault: cannot read .*vault\.json: /);
});

test('import-chrome: unreadable file exits 2, missing columns exit 1, a BOM is stripped, empty CSVs import nothing', () => {
  const dir = home();
  const missing = run(dir, ['import-chrome', path.join(dir, 'nope.csv')]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^vault: cannot read /);

  const badHeader = path.join(dir, 'bad.csv');
  fs.writeFileSync(badHeader, 'a,b,c\n1,2,3\n');
  const h = run(dir, ['import-chrome', badHeader]);
  assert.equal(h.status, 1);
  assert.match(h.stderr, /^vault: CSV needs url, username and password columns\n$/);
  const empty = path.join(dir, 'empty.csv');
  fs.writeFileSync(empty, '');
  assert.equal(run(dir, ['import-chrome', empty]).status, 1, 'a zero-byte CSV has no columns either');

  // Chrome exports start with a UTF-8 BOM; it must not break the header match.
  const bom = path.join(dir, 'bom.csv');
  fs.writeFileSync(bom, `﻿name,url,username,password\nx,https://bom.example.com/,u,pw,\n`);
  const out = ok(dir, ['import-chrome', bom, '--delete']);
  assert.equal(out.trim(), 'imported 1, updated 0, skipped 0; CSV deleted');
  assert.equal(JSON.parse(ok(dir, ['get', 'bom.example.com', '--show-password'])).password, 'pw');

  // A header with no rows imports nothing and --delete still removes the CSV.
  const headerOnly = path.join(dir, 'header.csv');
  fs.writeFileSync(headerOnly, 'name,url,username,password\n');
  assert.equal(ok(dir, ['import-chrome', headerOnly, '--delete']).trim(), 'imported 0, updated 0, skipped 0; CSV deleted');
  assert.ok(!fs.existsSync(headerOnly));

  // A row with an empty password is skipped, and --delete keeps the CSV.
  const nopw = path.join(dir, 'nopw.csv');
  fs.writeFileSync(nopw, 'name,url,username,password\nx,https://nopw.example.com/,u,,\n');
  const kept = ok(dir, ['import-chrome', nopw, '--delete']);
  assert.equal(kept.trim(), 'imported 0, updated 0, skipped 1; kept the CSV because 1 row(s) were not stored');
  assert.ok(fs.existsSync(nopw));
  assert.equal(run(dir, ['get', 'nopw.example.com']).status, 2);
});

test('without NEBI_VAULT_BACKEND the login Keychain is used, and a miss is one clean line, never a stack trace', () => {
  const dir = home();
  const id = `kc${Date.now().toString(36)}`; // unique, so the real Keychain is only ever asked about an item that cannot exist
  ok(dir, ['add', id, '--domain', 'kc.example.com', '--username', 'u'], { input: 'pw\n' }); // stored on the file backend
  const hasSecurity = fs.existsSync('/usr/bin/security');
  const keychain = (args, backend) => {
    const env = envFor(dir, backend === undefined ? {} : { NEBI_VAULT_BACKEND: backend });
    if (backend === undefined) delete env.NEBI_VAULT_BACKEND; // the default
    return spawnSync(process.execPath, [vault, ...args], { input: '', encoding: 'utf8', cwd: temp, env, timeout: 30_000 });
  };

  assert.equal(keychain(['list']).status, 0, 'list never touches the secrets backend');

  const get = keychain(['get', id, '--show-password']);
  if (hasSecurity) {
    assert.equal(get.status, 0, get.stderr);
    assert.equal(JSON.parse(get.stdout).password, null, 'a Keychain miss (security exit 44) reads as null');
  } else {
    assert.equal(get.status, 3);
    // get reads the TOTP secret before the password, so that is the read that fails first.
    assert.match(get.stderr, new RegExp(`^vault: Keychain read failed for ${id}:totp\\n$`));
    oneLine(get);
  }

  const fill = keychain(['fill', id, '--port', '1']);
  if (hasSecurity) {
    assert.equal(fill.status, 2);
    assert.match(fill.stderr, new RegExp(`^vault: no password stored for ${id}\\n$`));
  } else {
    assert.equal(fill.status, 3);
    assert.match(fill.stderr, /^vault: Keychain read failed /);
  }
  oneLine(fill);

  // Any non-"file" backend value takes the same Keychain path as the default.
  const totpDefault = keychain(['totp', id]);
  const totpNamed = keychain(['totp', id], 'keychain');
  assert.equal(totpNamed.status, totpDefault.status);
  assert.equal(totpNamed.stderr, totpDefault.stderr);
  assert.equal(totpDefault.status, hasSecurity ? 2 : 3);
  assert.match(totpDefault.stderr, hasSecurity ? /^vault: no TOTP secret for / : /^vault: Keychain read failed /);
  oneLine(totpDefault);
});

// A minimal Chrome DevTools stub: /json/list over HTTP plus a WebSocket endpoint per
// target that answers Page.getFrameTree (the target's URL, or state.frameUrl to fake a
// navigation), Page.createIsolatedWorld and Runtime.evaluate, so the fill commands run
// end to end without a real browser. state.calls records which tab got which call.
async function devtoolsStub(t) {
  const { createHash } = await import('node:crypto');
  const state = { targets: [], reply: { filled: [], submitted: false }, expressions: [], calls: [], frameUrl: null };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.targets));
    } else { res.writeHead(404); res.end(); }
  });
  server.on('upgrade', (req, socket, head) => {
    const targetId = req.url.split('/').pop();
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buf = Buffer.from(head ?? []);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        let mask = null;
        if (masked) { if (buf.length < off + 4) return; mask = buf.subarray(off, off + 4); off += 4; }
        if (buf.length < off + len) return;
        let payload = buf.subarray(off, off + len);
        if (mask) { const clear = Buffer.alloc(len); for (let i = 0; i < len; i++) clear[i] = payload[i] ^ mask[i % 4]; payload = clear; }
        buf = buf.subarray(off + len);
        if (opcode === 0x8) { socket.end(); return; }
        if (opcode !== 0x1) continue;
        const message = JSON.parse(payload.toString('utf8'));
        state.calls.push({ target: targetId, method: message.method, params: message.params });
        let result;
        if (message.method === 'Page.getFrameTree') {
          const url = state.frameUrl ?? state.targets.find((target) => target.id === targetId)?.url ?? 'about:blank';
          result = { frameTree: { frame: { id: `frame-${targetId}`, url } } };
        } else if (message.method === 'Page.createIsolatedWorld') {
          result = { executionContextId: 7 };
        } else {
          state.expressions.push(message.params.expression);
          const value = typeof state.reply === 'function' ? state.reply(message) : state.reply;
          result = value instanceof Error ? value : { result: { value } };
        }
        const body = result instanceof Error
          ? { id: message.id, error: { message: result.message } }
          : { id: message.id, result };
        const data = Buffer.from(JSON.stringify(body));
        const header = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 0xff]);
        socket.write(Buffer.concat([header, data]));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  const port = server.address().port;
  return { port, state };
}

test('fill and fill-otp against a stubbed DevTools endpoint: no page, http refusal, dead socket, evaluate round-trip, redaction', async (t) => {
  const dir = home();
  ok(dir, ['add', 'web', '--domain', 'example.com', '--username', 'agent@example.com', '--totp'], { input: `hunter2 "quoted"\n${RFC_SECRET}\n` });
  const stub = await devtoolsStub(t);
  const page = (url, { id = 'T1', port = stub.port } = {}) => ({ id, type: 'page', url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}` });
  const env = { NEBI_VAULT_NOW: '59' };
  // Async spawns: the test process serves the stub, so the event loop must stay free.
  const fill = (args, extraEnv = {}) => runAsync(dir, args, { ...env, ...extraEnv });

  // No targets at all: clean not-found naming the login and its domains.
  stub.state.targets = [];
  let r = await fill(['fill', 'web', '--port', String(stub.port)]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, new RegExp(`^vault: no open page in Chrome on port ${stub.port} matches web \\(example\\.com\\)\\n$`));

  // A matching page over plain http (not loopback) is refused before anything is evaluated.
  stub.state.targets = [page('http://example.com/login')];
  r = await fill(['fill', 'web', '--port', String(stub.port)]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^vault: refusing to fill http:\/\/example\.com for web: not https\n$/);
  assert.deepEqual(stub.state.calls, [], 'the refused page was never even connected to');

  // A dead WebSocket behind a matching https page is a clean backend error.
  const dead = http.createServer();
  dead.listen(0, '127.0.0.1');
  await once(dead, 'listening');
  const deadPort = dead.address().port;
  dead.close();
  await once(dead, 'close');
  stub.state.targets = [page('https://example.com/login', { port: deadPort })];
  r = await fill(['fill', 'web', '--port', String(stub.port)]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /^vault: cannot connect to the Chrome page\n$/);
  oneLine(r);

  // A page-script failure surfaces as one plain line.
  stub.state.targets = [page('https://example.com/login')];
  stub.state.reply = () => new Error('page script blew up');
  r = await fill(['fill', 'web', '--port', String(stub.port)]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /^vault: page script failed: page script blew up\n$/);
  oneLine(r);

  // A page with no login fields.
  stub.state.reply = { filled: [], submitted: false };
  r = await fill(['fill', 'web', '--port', String(stub.port)]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^vault: no login fields found on https:\/\/example\.com\/login\n$/);

  // A full fill: credentials travel as JSON literals inside the evaluated expression,
  // and the password never reaches stdout.
  stub.state.reply = { filled: ['username', 'password'], submitted: true };
  r = await fill(['fill', 'web', '--port', String(stub.port)]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { id: 'web', page: 'https://example.com/login', filled: ['username', 'password'], submitted: true });
  assert.ok(!r.stdout.includes('hunter2'), 'the password never reaches stdout');
  const expression = stub.state.expressions.at(-1);
  assert.ok(expression.includes('"hunter2 \\"quoted\\""'), 'the password enters the page script as a JSON literal, so it cannot inject code');
  assert.ok(expression.includes('"agent@example.com"'));

  // fill-otp sends the current RFC 6238 code for the stored secret (287082 at NEBI_VAULT_NOW=59).
  stub.state.reply = { filled: ['otp (6 boxes)'], submitted: false };
  r = await fill(['fill-otp', 'web', '--port', String(stub.port)]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).filled, ['otp (6 boxes)']);
  assert.ok(stub.state.expressions.at(-1).includes('"287082"'));

  // fill-otp on a login without a secret is a clean not-found.
  ok(dir, ['add', 'no2fa', '--domain', 'no2fa.example.com', '--username', 'u'], { input: 'pw\n' });
  r = await fill(['fill-otp', 'no2fa', '--port', String(stub.port)]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^vault: no TOTP secret for no2fa\n$/);

  // fill on an index entry with no stored password is a clean not-found.
  const ghostDir = home();
  fs.writeFileSync(path.join(ghostDir, 'vault.json'), JSON.stringify({ version: 1, logins: { ghost: { domains: ['ghost.example.com'], username: 'g', twoFactor: 'none', projects: [], notes: '' } } }));
  r = await runAsync(ghostDir, ['fill', 'ghost', '--port', String(stub.port)]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^vault: no password stored for ghost\n$/);

  // The port also comes from NEBI_AGENT_CHROME_PORT; a dead port is a clean not-found.
  r = await fill(['fill', 'web'], { NEBI_AGENT_CHROME_PORT: '1' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^vault: Chrome DevTools on 127\.0\.0\.1:1 did not answer; run node ~\/\.claude\/nebi\/agent-chrome\.mjs restart, then retry\n$/);

  // With no --port and no env port, a folder without an agent Chrome fails plainly.
  const chromeHome = path.join(temp, `chrome-home-${count++}`);
  fs.mkdirSync(chromeHome);
  r = await runAsync(dir, ['fill', 'web'], { NEBI_AGENT_CHROME_HOME: chromeHome, NEBI_AGENT_CHROME_PORT: '', NEBI_VAULT_NOW: '59' });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /^vault: no agent Chrome set up for this folder; pass --port\n$/);
  oneLine(r);
});

test('the guard: fills go only into the login\'s own site or an exact SSO host, in an isolated world, and every refusal is logged without secrets', async (t) => {
  const dir = home();
  ok(dir, ['add', 'web', '--domain', 'example.com', '--sso', 'accounts.idp.test', '--username', 'agent@example.com', '--totp'], { input: `hunter2 "quoted"\n${RFC_SECRET}\n` });
  const stub = await devtoolsStub(t);
  const port = String(stub.port);
  const page = (id, url) => ({ id, type: 'page', url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}` });
  const run = (args) => runAsync(dir, [...args, '--port', port], { NEBI_VAULT_NOW: '59' });
  const logFile = path.join(dir, 'vault-guard.log');
  const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => { const { at, ...rest } = JSON.parse(line); assert.ok(!Number.isNaN(Date.parse(at))); return rest; }) : []);
  const reset = (reply = { filled: ['username', 'password'], submitted: false }) => Object.assign(stub.state, { calls: [], expressions: [], frameUrl: null, reply });
  const allowed = 'not example.com, accounts.idp.test';

  // The session's tab sits on another site (say an injected page sent it there): refused
  // before Chrome is even contacted, and logged with the origin only, never the query.
  reset();
  stub.state.targets = [page('EVIL', 'https://evil.test/login?token=abc'), page('GOOD', 'https://example.com/login')];
  let r = await run(['fill', 'web', '--tab', 'EVIL']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, `vault: refusing to fill https://evil.test for web: ${allowed}\n`);
  assert.deepEqual(stub.state.calls, []);
  assert.deepEqual(log(), [{ command: 'fill', id: 'web', origin: 'https://evil.test', reason: allowed }]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(logFile).mode & 0o777, 0o600, 'POSIX modes do not exist on Windows');

  // Without --tab an off-site tab is never a candidate; the one tab on the site is filled,
  // and the script runs in an isolated world made for that tab's frame.
  r = await run(['fill', 'web']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(stub.state.calls.every((call) => call.target === 'GOOD'));
  assert.deepEqual(stub.state.calls.map((call) => call.method), ['Page.getFrameTree', 'Page.createIsolatedWorld', 'Runtime.evaluate']);
  assert.equal(stub.state.calls[1].params.frameId, 'frame-GOOD');
  assert.equal(stub.state.calls[2].params.contextId, 7);

  // The tab navigated off-site after the tab list was read: refused before any script runs.
  reset();
  stub.state.frameUrl = 'https://evil.test/phish';
  r = await run(['fill', 'web', '--tab', 'GOOD']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, `vault: refusing to fill https://evil.test for web: ${allowed}\n`);
  assert.deepEqual(stub.state.calls.map((call) => call.method), ['Page.getFrameTree']);

  // The script re-checks the document it is about to fill; its refusal is logged too.
  reset({ refused: allowed, href: 'https://late.evil.test/x?code=1' });
  r = await run(['fill-otp', 'web', '--tab', 'GOOD']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, `vault: refusing to fill https://late.evil.test for web: ${allowed}\n`);
  assert.deepEqual(log().at(-1), { command: 'fill-otp', id: 'web', origin: 'https://late.evil.test', reason: allowed });

  // That in-page check is real code, not a promise: run the script with a fake location.
  // Off-site, plain http and a subdomain of an SSO host are refused before any fill code
  // runs; an allowed page passes the guard and reaches the fill code (which needs a DOM).
  const vm = await import('node:vm');
  const script = stub.state.expressions.at(-1);
  const at = (href) => ({ ...vm.runInNewContext(script, { location: { href }, URL }) });
  assert.deepEqual(at('https://evil.test/x'), { refused: allowed, href: 'https://evil.test/x' });
  assert.deepEqual(at('http://example.com/x'), { refused: 'not https', href: 'http://example.com/x' });
  assert.deepEqual(at('https://sub.accounts.idp.test/'), { refused: allowed, href: 'https://sub.accounts.idp.test/' });
  assert.deepEqual(at('https://idp.test/'), { refused: allowed, href: 'https://idp.test/' });
  assert.deepEqual(at('https://example.com.evil.test/'), { refused: allowed, href: 'https://example.com.evil.test/' });
  for (const href of ['https://accounts.idp.test/signin', 'https://login.example.com/', 'https://www.example.com/']) {
    assert.throws(() => vm.runInNewContext(script, { location: { href }, URL }), /document is not defined/, `${href} passes the guard`);
  }

  // SSO hosts match exactly and do not resolve a login by themselves.
  reset();
  stub.state.targets = [page('PARENT', 'https://idp.test/'), page('SUB', 'https://x.accounts.idp.test/')];
  r = await run(['fill', 'web']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, `vault: no open page in Chrome on port ${port} matches web (example.com, accounts.idp.test)\n`);
  stub.state.targets.push(page('SSO', 'https://accounts.idp.test/signin?continue=x'));
  r = await run(['fill', 'web']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { id: 'web', page: 'https://accounts.idp.test/signin', filled: ['username', 'password'], submitted: false });
  assert.ok(stub.state.calls.every((call) => call.target === 'SSO'));
  assert.equal((await runAsync(dir, ['get', 'accounts.idp.test'])).status, 2);

  // Two tabs on the site (parallel sessions sharing one agent Chrome): never a guess.
  reset();
  stub.state.targets = [page('A', 'https://example.com/a?q=1'), page('B', 'https://accounts.idp.test/b'), page('C', 'https://example.com/c')];
  r = await run(['fill', 'web']);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, 'vault: several tabs match web: A https://example.com/a, B https://accounts.idp.test/b, C https://example.com/c; pass --tab <id or url> for this session\'s tab\n');
  assert.deepEqual(stub.state.calls, []);
  for (const [tab, expected] of [['B', 'B'], ['https://example.com/a?q=1', 'A'], ['https://example.com/c', 'C'], ['https://accounts.idp.test/', 'B']]) {
    reset();
    r = await run(['fill', 'web', '--tab', tab]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(stub.state.calls.length && stub.state.calls.every((call) => call.target === expected), `--tab ${tab} fills ${expected}`);
  }
  r = await run(['fill', 'web', '--tab', 'https://example.com/']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^vault: several tabs match --tab https:\/\/example\.com\/: A https:\/\/example\.com\/a, C https:\/\/example\.com\/c; pass the tab id\n$/);
  r = await run(['fill', 'web', '--tab', 'NOPE']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, `vault: no tab NOPE in Chrome on port ${port}\n`);

  // fill-code types a code read elsewhere (an emailed one) behind the same guard; it never echoes it.
  reset({ filled: ['otp'], submitted: true });
  r = await run(['fill-code', 'web', '531 972', '--tab', 'C', '--submit']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { id: 'web', page: 'https://example.com/c', filled: ['otp'], submitted: true });
  assert.ok(stub.state.expressions.at(-1).includes('"531972"'), 'spaces are stripped and the code enters as a JSON literal');
  assert.ok(!r.stdout.includes('531'));
  reset({ filled: [], submitted: false });
  r = await run(['fill-code', 'web', '531972', '--tab', 'A']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'vault: no one-time-code field found on https://example.com/a\n');
  r = await run(['fill-code', 'web', '531972', '--tab', 'NOPE']);
  assert.equal(r.status, 2);
  for (const bad of ['98!', 'x'.repeat(17), '']) {
    r = await run(['fill-code', 'web', bad, '--tab', 'C']);
    assert.equal(r.status, 1);
    assert.equal(r.stderr, 'vault: the code must be 4 to 16 letters, digits or dashes\n');
  }
  r = await run(['fill-code', 'web']);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, 'vault: fill-code needs <id|domain> <code>\n');
  stub.state.targets = [page('EVIL', 'https://evil.test/')];
  r = await run(['fill-code', 'web', '531972', '--tab', 'EVIL']);
  assert.equal(r.status, 2);
  assert.deepEqual(log().at(-1), { command: 'fill-code', id: 'web', origin: 'https://evil.test', reason: allowed });
  assert.equal(log().length, 4, 'one line per refusal: wrong tab, navigated tab, in-page check, fill-code');

  // No password, TOTP code, emailed code or query string ever reaches the log.
  const text = fs.readFileSync(logFile, 'utf8');
  for (const secret of ['hunter2', '287082', '531972', 'token=abc', 'code=1']) assert.ok(!text.includes(secret), `${secret} stays out of the log`);

  // The SSO list shows in list and get, and re-adding without --sso keeps it.
  assert.match(ok(dir, ['list']), /^web\texample\.com \(sso accounts\.idp\.test\)\tagent@example\.com\t2FA totp$/m);
  ok(dir, ['add', 'web', '--domain', 'example.com', '--username', 'agent@example.com'], { input: 'hunter3\n' });
  assert.deepEqual(JSON.parse(ok(dir, ['get', 'web'])).sso, ['accounts.idp.test']);
  ok(dir, ['add', 'web', '--domain', 'example.com', '--sso', 'WWW.Login.IDP.test', '--username', 'agent@example.com'], { input: 'hunter3\n' });
  assert.deepEqual(JSON.parse(ok(dir, ['list', '--json']))[0].sso, ['login.idp.test']);
});

test('passkey (prototype): the guard refuses an off-site tab or rpId before Chrome is touched; misses and bad input are plain lines', async (t) => {
  const dir = home();
  ok(dir, ['add', 'web', '--domain', 'example.com', '--sso', 'accounts.idp.test', '--username', 'u'], { input: 'pw\n' });
  const stub = await devtoolsStub(t);
  const port = String(stub.port);
  const page = (id, url) => ({ id, type: 'page', url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}` });
  stub.state.targets = [page('EVIL', 'https://evil.test/'), page('GOOD', 'https://example.com/')];
  const run = (args) => runAsync(dir, [...args, '--port', port]);
  const allowed = 'not example.com, accounts.idp.test';

  let r = await run(['passkey', 'web', '--tab', 'GOOD']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'vault: no passkey stored for web; create one with: passkey web --register\n');

  // Registering on an off-site tab is refused before Chrome is contacted.
  r = await run(['passkey', 'web', '--register', '--tab', 'EVIL']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, `vault: refusing to fill https://evil.test for web: ${allowed}\n`);
  assert.deepEqual(stub.state.calls, []);

  // A stored passkey for another rpId is never handed to Chrome, even on the right tab.
  const secretsFile = path.join(dir, 'vault-secrets.test.json');
  const saved = JSON.parse(fs.readFileSync(secretsFile, 'utf8'));
  saved['web:passkey'] = JSON.stringify({ credentialId: 'AA', rpId: 'evil.test', privateKey: 'PRIVATE-KEY-BYTES', signCount: 1, isResidentCredential: true });
  fs.writeFileSync(secretsFile, JSON.stringify(saved));
  r = await run(['passkey', 'web', '--tab', 'GOOD']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, `vault: refusing to fill https://evil.test for web: ${allowed}\n`);
  assert.deepEqual(stub.state.calls, []);
  const log = fs.readFileSync(path.join(dir, 'vault-guard.log'), 'utf8');
  assert.equal(log.trim().split('\n').filter((line) => JSON.parse(line).command === 'passkey').length, 2);
  assert.ok(!log.includes('PRIVATE-KEY-BYTES'));

  // A page that never asks for the passkey: a plain miss once --wait runs out.
  saved['web:passkey'] = JSON.stringify({ credentialId: 'AA', rpId: 'example.com', privateKey: 'PRIVATE-KEY-BYTES', signCount: 1, isResidentCredential: true });
  fs.writeFileSync(secretsFile, JSON.stringify(saved));
  stub.state.reply = {};
  r = await run(['passkey', 'web', '--tab', 'GOOD', '--wait', '2']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'vault: no passkey request from the page within 2 s\n');
  assert.deepEqual(stub.state.calls.map((call) => call.method), ['Page.getFrameTree', 'WebAuthn.enable', 'WebAuthn.addVirtualAuthenticator', 'WebAuthn.addCredential']);
  assert.ok(!r.stdout.includes('PRIVATE-KEY-BYTES'));

  for (const wait of ['0', '601', '1.5', 'soon']) {
    r = await run(['passkey', 'web', '--tab', 'GOOD', '--wait', wait]);
    assert.equal(r.status, 1);
    assert.equal(r.stderr, 'vault: --wait takes whole seconds from 1 to 600\n');
  }
  saved['web:passkey'] = '{not json';
  fs.writeFileSync(secretsFile, JSON.stringify(saved));
  r = await run(['passkey', 'web', '--tab', 'GOOD']);
  assert.equal(r.status, 3);
  assert.equal(r.stderr, 'vault: the stored passkey for web is unreadable\n');

  // remove deletes the passkey with the password.
  ok(dir, ['remove', 'web']);
  assert.equal(JSON.parse(fs.readFileSync(secretsFile, 'utf8'))['web:passkey'], undefined);
});

test('the guard: a google.com login never fills a user-published Google page (sites.google.com)', async (t) => {
  const dir = home();
  ok(dir, ['add', 'gmail', '--domain', 'google.com', '--username', 'agent@example.com'], { input: 'hunter2\n' });
  const stub = await devtoolsStub(t);
  const port = String(stub.port);
  const page = (id, url) => ({ id, type: 'page', url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}` });
  Object.assign(stub.state, { calls: [], expressions: [], frameUrl: null, reply: { filled: ['username', 'password'], submitted: false } });
  stub.state.targets = [page('SITES', 'https://sites.google.com/view/fake-login')];
  const r = await runAsync(dir, ['fill', 'gmail', '--tab', 'SITES', '--port', port]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /refusing to fill https:\/\/sites\.google\.com for gmail: user-published pages \(sites\.google\.com\)/);
  assert.deepEqual(stub.state.calls, []);
});

test('import-chrome keeps a login another session added while the import ran', () => {
  const dir = home();
  // A Keychain stub whose first write also adds a login to the index, as a concurrent `vault add` would.
  const stub = path.join(dir, 'racing-security.cjs');
  fs.writeFileSync(stub, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] === '-i') {
  const file = path.join(process.env.NEBI_VAULT_HOME, 'vault.json');
  let index = { version: 1, logins: {} };
  try { index = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  index.logins.meanwhile ??= { domains: ['meanwhile.test'], sso: [], username: 'm', twoFactor: 'none', projects: [], notes: '', updatedAt: 'now' };
  fs.writeFileSync(file, JSON.stringify(index));
}
`);
  const csv = path.join(dir, 'export.csv');
  fs.writeFileSync(csv, 'name,url,username,password,note\na,https://a.example.com/,ann,pw1,\nb,https://b.example.com/,bob,pw2,\n');
  const r = spawnSync(process.execPath, [vault, 'import-chrome', csv], {
    encoding: 'utf8', cwd: temp, env: { ...process.env, NEBI_VAULT_HOME: dir, NEBI_VAULT_BACKEND: '', NEBI_VAULT_SECURITY: stub },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'imported 2, updated 0, skipped 0');
  const logins = JSON.parse(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8')).logins;
  assert.deepEqual(Object.keys(logins).sort(), ['a.example.com', 'b.example.com', 'meanwhile']);
});

test('fill gives up on a Chrome that accepts the connection but never answers', { timeout: 15_000 }, async () => {
  const dir = home();
  ok(dir, ['add', 'hung', '--domain', 'hung.test', '--username', 'u'], { input: 'pw\n' });
  const server = http.createServer(() => {}); // accepts the request, never replies
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const started = Date.now();
    const r = await runAsync(dir, ['fill', 'hung', '--port', String(port)]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, new RegExp(`Chrome DevTools on 127\\.0\\.0\\.1:${port} did not answer; run node`));
    assert.ok(Date.now() - started < 10_000, 'the 3 s timeout ends the wait');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
