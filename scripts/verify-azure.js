import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { readConfig, hash } from '../src/core.js';
import { AzureStore } from '../src/azure-store.js';

const deployment = JSON.parse(await readFile(new URL('../.azure/deployment.json', import.meta.url)));
const config = readConfig();
const base = new URL(deployment.url).origin;
async function request(path, options) {
  return fetch(`${base}${path}`, { ...options, signal: AbortSignal.timeout(20000) });
}
let healthy = false;
for (let attempt = 0; attempt < 30; attempt++) {
  try { if ((await request('/healthz')).ok) { healthy = true; break; } } catch {}
  await setTimeout(3000);
}
if (!healthy) throw new Error('Hosted health check failed');
console.info('Hosted health check passed');
for (const [passcode, expected] of [[config.passcode, 200], [randomUUID(), 400]]) {
  const response = await request('/webhooks/figma', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event_type: 'PING', passcode }),
  });
  if (response.status !== expected) throw new Error(`Hosted authentication check returned ${response.status}, expected ${expected}`);
}
console.info('Hosted PING and passcode rejection passed');

let connection;
try {
  const { stdout } = await promisify(execFile)(process.env.AZURE_CLI_PATH || 'az', [
    'functionapp', 'config', 'appsettings', 'list', '--name', deployment.name,
    '--resource-group', deployment.group, '--subscription', deployment.subscription,
    '--query', "[?name=='AzureWebJobsStorage'].value | [0]", '-o', 'tsv', '--only-show-errors',
  ]);
  connection = stdout.trim();
} catch { throw new Error('Cannot read deployment storage settings'); }
if (!connection) throw new Error('Missing deployment storage connection');
const store = new AzureStore(connection, config);
await store.init();
const baseline = (await store.queue.getProperties()).approximateMessagesCount;
if (baseline > 0) throw new Error('Queue already has pending work; verify it before running the deployment probe');
const id = hash(`deployment-probe:${randomUUID()}`);
// A completed event takes the normal worker's deduplication path and never calls GitHub.
await store.put(`event-${id}`, { done: true, attempts: 0, nextAttempt: 0 });
await store.enqueue(id);
console.info(`Queued deployment probe ${id}`);
let consumed = false;
for (let attempt = 0; attempt < 36; attempt++) {
  await setTimeout(5000);
  if ((await store.queue.getProperties()).approximateMessagesCount === 0) { consumed = true; break; }
  if (attempt % 6 === 5) console.info('Waiting for the hosted queue worker');
}
if (!consumed) throw new Error('Hosted queue worker has not consumed the probe; inspect function indexing and poison queue');
await store.table.deleteEntity(store.partition, `event-${id}`);
console.info('Hosted queue worker consumed the probe; no GitHub issue was created');
