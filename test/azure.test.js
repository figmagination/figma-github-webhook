import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpRequest } from '@azure/functions';
import { AzureStore } from '../src/azure-store.js';
import { createAzureApp } from '../src/azure-app.js';
import { hash } from '../src/core.js';
import { mockGitHub } from './github-helper.js';

const sample = JSON.parse(readFileSync(new URL('../examples/ready-for-dev.json', import.meta.url)));
const quiet = { info() {}, error() {} };
let connection, emulator, directory;
async function port() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const value = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return value;
}
before(async () => {
  const [blob, queue, table] = await Promise.all([port(), port(), port()]);
  directory = await mkdtemp(join(tmpdir(), 'figma-azurite-'));
  connection = `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;BlobEndpoint=http://127.0.0.1:${blob}/devstoreaccount1;QueueEndpoint=http://127.0.0.1:${queue}/devstoreaccount1;TableEndpoint=http://127.0.0.1:${table}/devstoreaccount1;`;
  emulator = spawn(process.execPath, ['node_modules/azurite/dist/src/azurite.js', '--silent', '--skipApiVersionCheck',
    '--location', directory, '--blobPort', String(blob), '--queuePort', String(queue), '--tablePort', String(table)],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Storage emulator failed to start')), 15000);
    let output = '';
    emulator.on('error', reject);
    emulator.stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('Table service is successfully listening')) { clearTimeout(timer); resolve(); }
    });
    emulator.once('exit', code => { clearTimeout(timer); reject(new Error(`Storage emulator exited ${code}`)); });
  });
});
after(async () => {
  if (emulator && emulator.exitCode === null) await new Promise(resolve => { emulator.once('exit', resolve); emulator.kill('SIGKILL'); });
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function setup(t) {
  const { state, githubUrl } = await mockGitHub(t);
  // Separate partition per test while retaining the mock's repository route.
  const config = { passcode: sample.passcode, owner: 'acme', repo: 'widgets', token: 'test-token', githubUrl };
  const store = new AzureStore(connection, config, { allowInsecureConnection: true });
  store.partition += String(Math.random()).slice(2);
  let clock = Date.now();
  const receiver = createAzureApp(config, store, { now: () => clock });
  return {
    state, config, store, receiver,
    advance(ms) { clock += ms; },
    post(payload = sample, type = 'application/json') {
      return receiver.receive(new HttpRequest({ method: 'POST', url: 'https://example.com/webhooks/figma',
        headers: { 'Content-Type': type }, body: { string: typeof payload === 'string' ? payload : JSON.stringify(payload) } }), quiet);
    },
    process(id) { return receiver.process({ id, partition: store.partition }, quiet); },
  };
}

test('Azure HTTP validation, PING, and ignored statuses do not require storage', async t => {
  const ctx = await setup(t);
  assert.equal((await ctx.post({ event_type: 'PING', passcode: sample.passcode })).status, 200);
  assert.equal((await ctx.post({ ...sample, passcode: 'invalid' })).status, 400);
  assert.equal((await ctx.post('{')).status, 400);
  assert.equal((await ctx.post(sample, 'text/plain')).status, 415);
  assert.equal((await ctx.post({ ...sample, status: 'NONE' })).jsonBody.status, 'ignored');
  assert.equal(ctx.state.calls.length, 0);
});

test('Azure persists redacted large payloads, queues only IDs, and survives client restart', async t => {
  const ctx = await setup(t);
  const payload = { ...sample, extra: 'x'.repeat(34000) };
  const result = await ctx.post(payload);
  assert.equal(result.status, 200);
  const { id } = result.jsonBody;
  const restored = new AzureStore(connection, ctx.config, { allowInsecureConnection: true });
  restored.partition = ctx.store.partition;
  const stored = await restored.payload(id);
  assert.equal(stored.extra.length, 34000);
  assert.ok(!JSON.stringify(stored).includes(sample.passcode));
  const peek = await ctx.store.queue.peekMessages({ numberOfMessages: 32 });
  assert.ok(peek.peekedMessageItems.some(item => {
    const msg = JSON.parse(Buffer.from(item.messageText, 'base64').toString());
    return msg.id === id && !('payload' in msg);
  }));
  await createAzureApp(ctx.config, restored).process({ id, partition: restored.partition }, quiet);
  assert.equal(ctx.state.issues.length, 1);
  assert.equal((await ctx.post(payload)).jsonBody.status, 'duplicate');
  await ctx.process(id);
  assert.equal(ctx.state.issues.length, 1);
});

test('Azure retries a failed queue send when Figma redelivers', async t => {
  const ctx = await setup(t);
  await ctx.store.init();
  const original = ctx.store.queue.sendMessage.bind(ctx.store.queue);
  ctx.store.queue.sendMessage = async () => { throw new Error('simulated queue unavailable'); };
  assert.equal((await ctx.post()).status, 503);
  ctx.store.queue.sendMessage = original;
  const result = await ctx.post();
  assert.equal(result.status, 200);
  await ctx.process(result.jsonBody.id);
  assert.equal(ctx.state.issues.length, 1);
});

test('Azure lease serializes competing workers, preserves human edits, and ignores stale events', async t => {
  const ctx = await setup(t);
  const first = (await ctx.post()).jsonBody.id;
  await Promise.all([ctx.process(first), ctx.process(first)]);
  assert.equal(ctx.state.issues.length, 1);
  const issue = ctx.state.issues[0];
  issue.body = `Human notes\n${issue.body}\nFooter`;
  issue.title = 'Human title'; issue.state = 'closed'; issue.labels.push('human-label');
  const updated = { ...sample, timestamp: '2030-01-01T00:00:00Z', note: 'new content' };
  await ctx.process((await ctx.post(updated)).jsonBody.id);
  const mapping = await ctx.store.get(`component-${hash(`${sample.file_key}:${sample.node_id}`)}`);
  assert.equal(mapping.eventTimestamp, updated.timestamp);
  const latest = issue.body;
  assert.ok(latest.includes('Human notes') && latest.includes('Footer') && latest.includes('new content'));
  assert.equal(issue.title, 'Human title'); assert.equal(issue.state, 'closed');
  assert.ok(issue.labels.includes('human-label'));
  await ctx.process((await ctx.post({ ...sample, note: 'stale content' })).jsonBody.id);
  assert.equal(issue.body, latest);
  // Still older than the saved event, but newer than the storage server clock.
  await ctx.process((await ctx.post({ ...sample, timestamp: '2029-01-01T00:00:00Z', note: 'intermediate stale' })).jsonBody.id);
  assert.equal(issue.body, latest);
});

test('Azure retry state survives failure and recovers a lost GitHub create response', async t => {
  const ctx = await setup(t);
  ctx.state.loseCreateResponse = true;
  const id = (await ctx.post()).jsonBody.id;
  await ctx.process(id);
  const failed = await ctx.store.get(`event-${id}`);
  assert.equal(failed.done, false); assert.equal(failed.attempts, 1);
  assert.equal(ctx.state.issues.length, 1);
  await ctx.process(id); // A duplicate cannot bypass the scheduled retry.
  assert.equal((await ctx.store.get(`event-${id}`)).attempts, 1);
  ctx.advance(2000);
  await ctx.process(id);
  assert.equal((await ctx.store.get(`event-${id}`)).done, true);
  assert.equal(ctx.state.issues.length, 1);
});

test('Azure leaves a mismatched mapped issue untouched and records a retry', async t => {
  const ctx = await setup(t);
  await ctx.process((await ctx.post()).jsonBody.id);
  const target = { ...sample, node_id: '2020:1389', timestamp: '2030-01-01T00:00:00Z' };
  const key = `component-${hash(`${target.file_key}:${target.node_id}`)}`;
  await ctx.store.put(key, { issue_number: 1, eventTimestamp: sample.timestamp });
  const id = (await ctx.post(target)).jsonBody.id;
  const before = structuredClone(ctx.state.issues);
  ctx.state.calls.length = 0;
  const errors = [];
  await ctx.receiver.process({ id, partition: ctx.store.partition }, { info() {}, error: message => errors.push(JSON.parse(message)) });
  assert.deepEqual(ctx.state.issues, before);
  assert.ok(ctx.state.calls.every(c => c.method === 'GET'));
  const event = await ctx.store.get(`event-${id}`);
  assert.equal(event.done, false);
  assert.equal(event.attempts, 1);
  assert.ok(event.nextAttempt > 0);
  assert.equal((await ctx.store.get(key)).eventTimestamp, sample.timestamp);
  assert.equal(errors[0].code, 'ISSUE_IDENTITY_MISMATCH');
});

test('Azure does not acknowledge a failed retry enqueue and rejects foreign queue messages', async t => {
  const ctx = await setup(t);
  const id = (await ctx.post()).jsonBody.id;
  ctx.state.failures = 1;
  ctx.store.queue.sendMessage = async () => { throw new Error('queue unavailable'); };
  await assert.rejects(ctx.process(id), /queue unavailable/);
  assert.equal((await ctx.store.get(`event-${id}`)).done, false);
  await assert.rejects(ctx.receiver.process({ id, partition: 'different-repo' }), /repository configuration/);
  assert.equal(await ctx.store.lock().then(async lock => { if (lock) await lock.release(); return !!lock; }), true);
});
