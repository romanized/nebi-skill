import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { activeAccount, copyOf, note, published, saveCopy } from '../claude-home/hooks/artifact-account.mjs';

const HOOK = fileURLToPath(new URL('../claude-home/hooks/artifact-account.mjs', import.meta.url));
const SLUG = '0a1b2c3d-0000-4000-8000-00000000000a';
const account = { email: 'owner@example.com', org: 'Example BV', profile: 'claude-team2' };
// The shape the claude-artifacts server answers in: JSON text inside a content block.
const answer = [{ type: 'text', text: JSON.stringify({ slug: SLUG, url: 'https://claude.ai/artifact/AbC123' }) }];
const call = (tool, input = {}) => ({ tool_name: `mcp__claude-artifacts__${tool}`, tool_input: input, tool_response: answer });
const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-account-')));

test('reads the slug and link from a publish; other tools and failed publishes are nothing', () => {
  assert.deepEqual(published(call('publish_files')), { slug: SLUG, url: 'https://claude.ai/artifact/AbC123', id: 'AbC123', isNew: true });
  assert.equal(published(call('edit_version', { slug: SLUG })).isNew, false);
  assert.equal(published({ ...call('x'), tool_name: 'Bash' }), null);
  assert.equal(published({ ...call('publish_version'), tool_response: { error: 'conflict' } }), null);
});

test('the copy follows every kind of publish', () => {
  const root = temp();
  const src = path.join(root, 'src');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'page.html'), '<h1>One</h1>');
  fs.writeFileSync(path.join(src, 'a.jpg'), 'picture');
  const files = [{ as: 'index.html', path: path.join(src, 'page.html') }, { as: 'img/a.jpg', path: path.join(src, 'a.jpg') }];
  const copy = saveCopy(call('publish_files', { files }), SLUG, root);
  const read = (name = 'index.html') => fs.readFileSync(path.join(path.dirname(copy), name), 'utf8');
  assert.equal(copy, path.join(root, 'artifacts', SLUG, 'index.html'));
  assert.deepEqual([read(), read('img/a.jpg')], ['<h1>One</h1>', 'picture']);
  saveCopy(call('edit_version', { edits: [{ old_text: 'One', new_text: 'Two $& dollars' }] }), SLUG, root);
  assert.equal(read(), '<h1>Two $& dollars</h1>');
  saveCopy(call('publish_files', { files: [], remove: ['img/a.jpg'] }), SLUG, root);
  assert.equal(fs.existsSync(path.join(path.dirname(copy), 'img/a.jpg')), false);
  saveCopy(call('publish_version', { content: 'Three' }), SLUG, root);
  assert.equal(read(), 'Three');
});

test('a copy that would be wrong is dropped, and nothing is written outside it', () => {
  const root = temp();
  assert.equal(saveCopy(call('edit_version', { edits: [] }), SLUG, root), null, 'no copy to edit');
  saveCopy(call('publish_version', { content: 'now' }), SLUG, root);
  assert.equal(saveCopy(call('edit_version', { edits: [{ old_text: 'elsewhere', new_text: 'x' }] }), SLUG, root), null);
  assert.equal(fs.existsSync(path.join(root, 'artifacts', SLUG)), false, 'the stale copy is gone');
  assert.throws(() => saveCopy(call('publish_files', { files: [{ as: '../../evil.html', path: HOOK }] }), SLUG, root), /outside the copy/);
  assert.equal(saveCopy(call('create_from_type'), SLUG, root), null, 'slides and documents have no page to copy');
});

test('the note leads with the local page, and names the login when there is none', () => {
  assert.match(note(account, '/pages/x/index.html'), /saved at \/pages\/x\/index\.html and opens by itself.*owner@example\.com \(Example BV\), profile claude-team2/);
  assert.match(note(account, null), /owner@example\.com \(Example BV\), profile claude-team2.*which login to open it with/);
});

test('end to end: reads the login, saves the copy, finds it back by its link, opens nothing when headless', () => {
  const dir = temp();
  const cfg = path.join(dir, '.claude-team2');
  fs.mkdirSync(cfg);
  fs.writeFileSync(path.join(cfg, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'owner@example.com', organizationName: 'Example BV' } }));
  assert.deepEqual(activeAccount({ CLAUDE_CONFIG_DIR: cfg }), account);
  const root = path.join(dir, 'pages');
  const links = path.join(dir, 'links');
  const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, NEBI_PAGES_ROOT: root, NEBI_ARTIFACT_LINKS: links, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
  const run = (input) => spawnSync(process.execPath, [HOOK], { input, env, encoding: 'utf8' });
  const { status, stdout } = run(JSON.stringify(call('publish_version', { content: '<p>hi</p>' })));
  assert.equal(status, 0);
  assert.match(JSON.parse(stdout).hookSpecificOutput.additionalContext, /artifacts.*index\.html.*owner@example\.com/);
  assert.equal(fs.readFileSync(copyOf('AbC123', { links, root }), 'utf8'), '<p>hi</p>');
  assert.equal(copyOf('../../x', { links, root }), null);
  const quiet = run('not json');
  assert.deepEqual([quiet.status, quiet.stdout], [0, '']);
});
