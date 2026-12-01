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
  assert.equal(fs.statSync(path.join(dir, 'vault.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, 'vault-secrets.test.json')).mode & 0o777, 0o600);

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

// ---------- fill against a real headless Chrome ----------

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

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

test('fill and fill-otp drive a real headless Chrome', { skip: !fs.existsSync(CHROME) && 'Google Chrome not installed' }, async (t) => {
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
    fs.rmSync(profile, { recursive: true, force: true });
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

  // The port also comes from NEBI_AGENT_CHROME_PORT; a dead port is a clean "not found".
  const dead = await runAsync(dir, ['fill', 'local'], { NEBI_AGENT_CHROME_PORT: '1' });
  assert.equal(dead.status, 2);
  assert.match(dead.stderr, /^vault: no Chrome DevTools on 127\.0\.0\.1:1\n$/);
});
