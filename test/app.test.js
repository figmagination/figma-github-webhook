import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listen, mockGitHub } from './github-helper.js';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, readConfig } from '../src/app.js';

// Based on Figma's documented DEV_MODE_STATUS_UPDATE example, not an invented shape.
const sample = JSON.parse(readFileSync(new URL('../examples/ready-for-dev.json', import.meta.url)));
const quiet = { info() {}, error() {} };
async function setup(t, database = ':memory:') {
  const { state, githubUrl } = await mockGitHub(t);
  const config = { passcode: sample.passcode, owner: 'acme', repo: 'widgets', token: 'test-token', githubUrl, database };
  let app = createApp(config, { log: quiet });
  let base = await listen(app.server);
  t.after(async () => { await app.close(); });
  return {
    state, get app() { return app; },
    async restart() { await app.close(); app = createApp(config, { log: quiet }); base = await listen(app.server); },
    async post(payload = sample) {
      const response = await fetch(`${base}/webhooks/figma`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: typeof payload === 'string' ? payload : JSON.stringify(payload) });
      return { code: response.status, body: await response.json() };
    },
  };
}

test('creates issue with required labels, Figma link and redacted full payload', async t => {
  const { app, post, state } = await setup(t);
  assert.equal((await post()).code, 200);
  await app.drain();
  assert.equal(state.issues.length, 1);
  const issue = state.issues[0];
  assert.deepEqual(issue.labels, ['figma-ready-for-dev', 'figma-node-id::43:2']);
  assert.ok(issue.body.includes('node-id=43%3A2'));
  assert.ok(issue.body.includes('New rectangle'));
  assert.ok(issue.body.includes('[REDACTED]'));
  assert.ok(!JSON.stringify(state.calls).includes(sample.passcode));
  assert.ok(!app.db.prepare('SELECT payload FROM events').get().payload.includes(sample.passcode));
});

test('updates same issue, preserves human content/labels/title/state; ignores stale delivery', async t => {
  const { app, post, state } = await setup(t);
  await post(); await app.drain();
  const issue = state.issues[0];
  issue.body = `Human introduction\n\n${issue.body}\n\nHuman notes`;
  issue.labels.push('priority'); issue.title = 'Human title'; issue.state = 'closed';
  await post({ ...sample, timestamp: '2025-05-15T00:00:00Z', change_message: 'Updated rectangle' }); await app.drain();
  assert.equal(state.issues.length, 1);
  assert.ok(issue.body.includes('Updated rectangle'));
  assert.ok(!issue.body.includes('New rectangle'));
  assert.ok(issue.body.startsWith('Human introduction'));
  assert.ok(issue.body.endsWith('Human notes'));
  assert.ok(issue.labels.includes('priority'));
  assert.equal(issue.title, 'Human title'); assert.equal(issue.state, 'closed');
  await post({ ...sample, timestamp: '2025-05-14T23:29:00Z', change_message: 'Stale update' }); await app.drain();
  assert.ok(!issue.body.includes('Stale update'));
});

test('duplicate and concurrent deliveries create only one issue; same node in two files creates two', async t => {
  const { app, post, state } = await setup(t);
  const results = await Promise.all(Array.from({ length: 5 }, () => post()));
  await app.drain();
  assert.equal(results.filter(r => r.body.status === 'queued').length, 1);
  assert.equal(state.issues.length, 1);
  await post({ ...sample, file_key: 'anotherFile' }); await app.drain();
  assert.equal(state.issues.length, 2);
});

test('authenticates PING, rejects malformed input, ignores other statuses/events', async t => {
  const { app, post, state } = await setup(t);
  assert.equal((await post({ event_type: 'PING', passcode: sample.passcode })).code, 200);
  assert.equal((await post({ ...sample, passcode: 'bad' })).code, 400);
  assert.equal((await post('{')).code, 400);
  assert.equal((await post(null)).code, 400);
  assert.equal((await post({ ...sample, node_id: '' })).code, 400);
  assert.equal((await post({ ...sample, timestamp: 'nonsense' })).code, 400);
  for (const status of ['COMPLETED', 'NONE']) assert.equal((await post({ ...sample, status })).body.status, 'ignored');
  assert.equal((await post({ ...sample, event_type: 'FILE_UPDATE' })).body.status, 'ignored');
  await app.drain(); assert.equal(state.calls.length, 0);
});

test('persists queued work and deduplication across restarts', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'figma-hook-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const ctx = await setup(t, join(directory, 'queue.sqlite'));
  ctx.state.failures = 1;
  await ctx.post(); await ctx.app.drain();
  assert.equal(ctx.app.db.prepare('SELECT attempts FROM events').get().attempts, 1);
  await ctx.restart();
  ctx.app.db.prepare('UPDATE events SET next_attempt=0').run();
  await ctx.app.drain();
  assert.equal(ctx.state.issues.length, 1);
  assert.equal((await ctx.post()).body.status, 'duplicate');
});

test('recovers issue after create succeeds but its HTTP response is lost; paginates lookup', async t => {
  const { app, post, state } = await setup(t);
  state.loseCreateResponse = true;
  await post(); await app.drain();
  assert.equal(state.issues.length, 1);
  state.pageOneFull = true;
  app.db.prepare('UPDATE events SET next_attempt=0').run();
  await app.drain();
  assert.equal(state.issues.length, 1);
  assert.equal(app.db.prepare('SELECT done FROM events').get().done, 1);
  assert.ok(state.calls.some(c => c.url.includes('page=2')));
});

test('escapes untrusted payload markup and rejects oversized issue payloads', async t => {
  const { app, post, state } = await setup(t);
  await post({ ...sample, change_message: '</pre><script>bad</script>' }); await app.drain();
  assert.ok(state.issues[0].body.includes('&lt;script&gt;'));
  assert.ok(!state.issues[0].body.includes('<script>'));
  assert.equal((await post({ ...sample, change_message: 'x'.repeat(65000) })).code, 413);
});

test('configuration fails early when credentials are missing', () => {
  assert.throws(() => readConfig({}), /Missing FIGMA_WEBHOOK_PASSCODE/);
});
