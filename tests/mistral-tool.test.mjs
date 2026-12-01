import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// mistral.py against a local mock of the Mistral API: request shape per subcommand, the
// 401/402/429 handling, the redirect guard, and that the key never reaches stdout or stderr.

const root = fileURLToPath(new URL('../', import.meta.url));
const tool = path.join(root, 'claude-home/skills/nebi-tools/tools/mistral/mistral.py');
const venv = path.join(os.homedir(), '.agents/nebi/venv/bin/python');
const python = fs.existsSync(venv) ? venv : 'python3';
const KEY = 'test-key-SECRET-7f3a9c';
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-mistral-')));

let requests = [];
let scripted = []; // responses served before the defaults: { status, body, headers }

const defaults = {
  'POST /v1/chat/completions': { choices: [{ message: { role: 'assistant', content: 'hello from mock' } }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } },
  'POST /v1/fim/completions': { choices: [{ message: { role: 'assistant', content: '    return a + b' } }], usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } },
  'POST /v1/ocr': { model: 'mistral-ocr-4-1', pages: [{ index: 0, markdown: '# Page one' }, { index: 1, markdown: 'Second page text' }], usage_info: { pages_processed: 2, doc_size_bytes: 10 } },
  'POST /v1/files': { id: 'file-abc123', object: 'file', purpose: 'ocr' },
  'DELETE /v1/files/file-abc123': { id: 'file-abc123', deleted: true },
  'POST /v1/audio/transcriptions': { model: 'voxtral-mini-transcribe-3', text: 'Hi there. Hello.', language: null, segments: [{ type: 'transcription_segment', text: ' Hi there.', start: 0, end: 1.5, speaker_id: 'speaker_1' }, { type: 'transcription_segment', text: ' Hello.', start: 61.25, end: 62, speaker_id: 'speaker_2' }], usage: { prompt_audio_seconds: 62, total_tokens: 40 } },
  'POST /v1/embeddings': { data: [{ index: 0, embedding: [0.1, 0.2] }, { index: 1, embedding: [0.3, 0.4] }], model: 'mistral-embed', usage: { prompt_tokens: 4, total_tokens: 4 } },
  'GET /v1/models': { object: 'list', data: [{ id: 'mistral-small-2603', aliases: ['mistral-small-latest'] }, { id: 'codestral-2508', aliases: ['codestral-latest'], deprecation: null }, { id: 'voxtral-mini-2602', deprecation: '2026-10-31' }] },
};

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    const next = scripted.shift();
    if (next) {
      res.writeHead(next.status, { 'content-type': 'application/json', ...(next.headers || {}) });
      return res.end(typeof next.body === 'function' ? next.body(req) : JSON.stringify(next.body ?? {}));
    }
    const body = defaults[`${req.method} ${req.url}`];
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? { message: 'not found' }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
test.after(() => { server.close(); fs.rmSync(temp, { recursive: true, force: true }); });

function fixture(name, content) {
  const file = path.join(temp, name);
  fs.writeFileSync(file, content);
  return file;
}

// Async spawn, because this process also serves the mock API. HOME (USERPROFILE on Windows) points at the temp folder so
// the real tools.env is never read.
async function run(args, options) {
  const result = await spawnTool(args, options);
  assert.ok(!result.stdout.includes(KEY) && !result.stderr.includes(KEY), 'the API key leaked into the output');
  return result;
}

function spawnTool(args, { input = '', env = {}, key = KEY } = {}) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env, HOME: temp, USERPROFILE: temp, MISTRAL_BASE_URL: base, ...env };
    delete childEnv.MISTRAL_API_KEY;
    if (key) childEnv.MISTRAL_API_KEY = key;
    const child = spawn(python, [tool, ...args], { cwd: temp, env: childEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    // Python's text-mode stdout writes CRLF on Windows.
    child.on('close', (status) => resolve({ status, stdout: stdout.replaceAll('\r\n', '\n'), stderr: stderr.replaceAll('\r\n', '\n') }));
    child.stdin.end(input);
  });
}

async function ok(args, options) {
  requests = [];
  const result = await run(args, options);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function json(req) {
  return JSON.parse(req.body.toString());
}

function parts(req) {
  const boundary = /boundary=(.+)$/.exec(req.headers['content-type'])[1];
  return req.body.toString('latin1').split(`--${boundary}`).slice(1, -1).map((raw) => {
    const [head, ...rest] = raw.replace(/^\r\n/, '').split('\r\n\r\n');
    return {
      name: /name="([^"]+)"/.exec(head)[1],
      filename: /filename="([^"]*)"/.exec(head)?.[1],
      value: Buffer.from(rest.join('\r\n\r\n').replace(/\r\n$/, ''), 'latin1'),
    };
  });
}

function assertAuth(req) {
  assert.equal(req.headers.authorization, `Bearer ${KEY}`);
}

test('--help lists every subcommand, and each subcommand has help', async () => {
  const top = await ok(['--help']);
  for (const name of ['chat', 'ocr', 'transcribe', 'embed', 'fim', 'models']) {
    assert.match(top.stdout, new RegExp(name));
    const sub = await ok([name, '--help']);
    assert.match(sub.stdout, /--out/);
  }
  assert.match(top.stdout, /resets on the 1st/);
});

test('chat posts the cheap default model, system prompt, file and JSON mode', async () => {
  const notes = fixture('notes.txt', 'line one of the notes');
  const { stdout, stderr } = await ok(['chat', 'Summarise', '--system', 'Be brief', '--file', notes, '--json', '--max-tokens', '50']);
  assert.equal(requests.length, 1);
  const [req] = requests;
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/v1/chat/completions');
  assertAuth(req);
  assert.match(req.headers['content-type'], /application\/json/);
  const body = json(req);
  assert.equal(body.model, 'mistral-small-latest');
  assert.deepEqual(body.messages[0], { role: 'system', content: 'Be brief' });
  assert.equal(body.messages[1].role, 'user');
  assert.match(body.messages[1].content, /^Summarise[\s\S]*<file name="notes.txt">\nline one of the notes\n<\/file>$/);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.max_tokens, 50);
  assert.equal(stdout.trim(), 'hello from mock');
  assert.match(stderr, /usage \{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8\}/);
});

test('chat reads stdin, expands model shortcuts, and --raw/--out keep the full response', async () => {
  const out = path.join(temp, 'saved');
  const { stdout } = await ok(['chat', '-', '--model', 'large', '--raw', '--out', out], { input: 'from stdin' });
  const body = json(requests[0]);
  assert.equal(body.model, 'mistral-large-latest');
  assert.equal(body.messages[0].content, 'from stdin');
  assert.equal(JSON.parse(stdout).choices[0].message.content, 'hello from mock');
  const saved = fs.readdirSync(out);
  assert.equal(saved.length, 1);
  assert.match(saved[0], /-chat\.json$/);
});

test('chat prints only the text blocks of a reasoning model answer', async () => {
  scripted.push({ status: 200, body: { choices: [{ message: { role: 'assistant', content: [
    { type: 'thinking', thinking: [{ type: 'text', text: 'private reasoning' }] },
    { type: 'text', text: 'the answer' },
  ] } }], usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 } } });
  const { stdout } = await ok(['chat', 'Think first', '--model', 'large']);
  assert.equal(stdout.trim(), 'the answer');
});

test('ocr sends a local PDF inline as a data URL and prints markdown per page', async () => {
  const pdf = fixture('scan.pdf', '%PDF-1.4 fake');
  const { stdout, stderr } = await ok(['ocr', pdf, '--pages', '0-1']);
  const [req] = requests;
  assert.equal(req.url, '/v1/ocr');
  assertAuth(req);
  const body = json(req);
  assert.equal(body.model, 'mistral-ocr-latest');
  assert.equal(body.pages, '0-1');
  assert.equal(body.document.type, 'document_url');
  assert.equal(body.document.document_url, `data:application/pdf;base64,${Buffer.from('%PDF-1.4 fake').toString('base64')}`);
  assert.equal(stdout.trim(), '<!-- page 0 -->\n# Page one\n\n<!-- page 1 -->\nSecond page text');
  assert.match(stderr, /usage \{"pages_processed":2/);
});

test('ocr sends an image as image_url and a remote URL as document_url', async () => {
  const png = fixture('shot.png', 'PNGDATA');
  await ok(['ocr', png]);
  assert.deepEqual(json(requests[0]).document, { type: 'image_url', image_url: `data:image/png;base64,${Buffer.from('PNGDATA').toString('base64')}` });
  await ok(['ocr', 'https://example.com/paper.pdf']);
  assert.deepEqual(json(requests[0]).document, { type: 'document_url', document_url: 'https://example.com/paper.pdf' });
});

test('ocr --upload goes through /v1/files, references the file id, then deletes it', async () => {
  const pdf = fixture('big.pdf', '%PDF big');
  await ok(['ocr', pdf, '--upload']);
  assert.deepEqual(requests.map((r) => `${r.method} ${r.url}`), ['POST /v1/files', 'POST /v1/ocr', 'DELETE /v1/files/file-abc123']);
  requests.forEach(assertAuth);
  const upload = parts(requests[0]);
  assert.equal(upload.find((p) => p.name === 'purpose').value.toString(), 'ocr');
  const file = upload.find((p) => p.name === 'file');
  assert.equal(file.filename, 'big.pdf');
  assert.equal(file.value.toString(), '%PDF big');
  assert.deepEqual(json(requests[1]).document, { type: 'file', file_id: 'file-abc123' });
});

test('transcribe posts multipart with the Voxtral 3 model, diarize and segment timestamps', async () => {
  const audio = fixture('call.mp3', Buffer.from([0, 1, 2, 255, 13, 10]));
  const { stdout, stderr } = await ok(['transcribe', audio, '--language', 'nl', '--diarize', '--context-bias', 'Mistral', '--context-bias', 'Voxtral']);
  const [req] = requests;
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/v1/audio/transcriptions');
  assertAuth(req);
  assert.match(req.headers['content-type'], /^multipart\/form-data; boundary=/);
  const form = parts(req);
  const field = (name) => form.filter((p) => p.name === name).map((p) => p.value.toString());
  assert.deepEqual(field('model'), ['voxtral-mini-transcribe-3']);
  assert.deepEqual(field('language'), ['nl']);
  assert.deepEqual(field('diarize'), ['true']);
  assert.deepEqual(field('timestamp_granularities'), ['segment']);
  assert.deepEqual(field('context_bias'), ['Mistral', 'Voxtral']);
  const file = form.find((p) => p.name === 'file');
  assert.equal(file.filename, 'call.mp3');
  assert.deepEqual([...file.value], [0, 1, 2, 255, 13, 10]);
  assert.equal(stdout.trim(), '[00:00:00.00 - 00:00:01.50] speaker_1: Hi there.\n[00:01:01.25 - 00:01:02.00] speaker_2: Hello.');
  assert.match(stderr, /usage \{"prompt_audio_seconds":62/);
});

test('transcribe without timestamps prints plain text and sends a URL as file_url', async () => {
  const { stdout } = await ok(['transcribe', 'https://example.com/a.wav']);
  const form = parts(requests[0]);
  assert.deepEqual(form.map((p) => p.name), ['model', 'file_url']);
  assert.equal(stdout.trim(), 'Hi there. Hello.');
});

test('embed posts a list of inputs, the code model with a dimension, and --lines', async () => {
  const { stdout, stderr } = await ok(['embed', 'first', 'second']);
  const [req] = requests;
  assert.equal(req.url, '/v1/embeddings');
  assertAuth(req);
  assert.deepEqual(json(req), { model: 'mistral-embed', input: ['first', 'second'] });
  assert.deepEqual(JSON.parse(stdout).data[1].embedding, [0.3, 0.4]);
  assert.match(stderr, /usage/);
  const list = fixture('lines.txt', 'alpha\n\nbeta\n');
  await ok(['embed', '--file', list, '--lines', '--model', 'code', '--dimension', '256']);
  assert.deepEqual(json(requests[0]), { model: 'codestral-embed', input: ['alpha', 'beta'], output_dimension: 256 });
});

test('fim posts prompt and suffix to Codestral and prints the middle', async () => {
  const { stdout, stderr } = await ok(['fim', '--prompt', 'def add(a, b):\n', '--suffix', '\nprint(add(1, 2))', '--max-tokens', '64']);
  const [req] = requests;
  assert.equal(req.url, '/v1/fim/completions');
  assertAuth(req);
  assert.deepEqual(json(req), { model: 'codestral-latest', prompt: 'def add(a, b):\n', suffix: '\nprint(add(1, 2))', max_tokens: 64 });
  assert.equal(stdout.trimEnd(), '    return a + b');
  assert.match(stderr, /usage/);
});

test('models lists live ids with aliases and deprecation', async () => {
  const { stdout } = await ok(['models']);
  const [req] = requests;
  assert.equal(req.method, 'GET');
  assert.equal(req.url, '/v1/models');
  assertAuth(req);
  assert.deepEqual(JSON.parse(stdout), [
    { id: 'codestral-2508', aliases: ['codestral-latest'] },
    { id: 'mistral-small-2603', aliases: ['mistral-small-latest'] },
    { id: 'voxtral-mini-2602', deprecation: '2026-10-31' },
  ]);
});

test('401 and 402 become one plain line with exit code 2', async () => {
  requests = [];
  scripted = [{ status: 401, body: { message: 'Unauthorized' } }];
  let r = await run(['chat', 'hi']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr.trim(), 'mistral.py: HTTP 401: the Mistral API key is bad or expired (MISTRAL_API_KEY)');
  assert.equal(r.stdout, '');
  scripted = [{ status: 402, body: { message: 'Payment required' } }];
  r = await run(['embed', 'x']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr.trim(), 'mistral.py: HTTP 402: the monthly included API credit or a spending limit is used up; it resets on the 1st');
});

test('429 retries honour Retry-After, then succeed or give up after 3 retries', async () => {
  scripted = [
    { status: 429, headers: { 'retry-after': '0' } },
    { status: 429, headers: { 'retry-after': '0' } },
  ];
  const { stdout, stderr } = await ok(['chat', 'hi']);
  assert.equal(requests.length, 3);
  assert.equal(stdout.trim(), 'hello from mock');
  assert.match(stderr, /retry 2\/3 in 0s/);

  requests = [];
  scripted = Array.from({ length: 4 }, () => ({ status: 429, headers: { 'retry-after': '0' } }));
  const r = await run(['fim', '--prompt', 'x']);
  assert.equal(r.status, 2);
  assert.equal(requests.length, 4);
  assert.match(r.stderr, /HTTP 429: rate limit on POST \/v1\/fim\/completions, still limited after 3 retries/);
});

test('an error body that echoes the key is scrubbed', async () => {
  scripted = [{ status: 500, body: (req) => JSON.stringify({ message: `bad header ${req.headers.authorization}` }) }];
  const r = await run(['models']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /HTTP 500 on GET \/v1\/models: .*Bearer \*\*\*/);
});

test('a redirect off the API host is refused before the key travels', async () => {
  requests = [];
  scripted = [{ status: 302, headers: { location: `http://localhost:${port}/v1/models` } }];
  const r = await run(['models']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /refusing cross-host redirect to localhost/);
  assert.equal(requests.length, 1);
});

test('the key falls back to tools.env, and a missing key is a plain error', async () => {
  const secrets = path.join(temp, '.agents/nebi/secrets');
  fs.mkdirSync(secrets, { recursive: true });
  fs.writeFileSync(path.join(secrets, 'tools.env'), `OTHER=1\nMISTRAL_API_KEY="${KEY}"\n`);
  await ok(['models'], { key: '' });
  assertAuth(requests[0]);
  fs.rmSync(path.join(secrets, 'tools.env'));
  const r = await run(['models'], { key: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no MISTRAL_API_KEY in the environment or .*tools\.env/);
});
