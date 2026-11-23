import { TableClient } from '@azure/data-tables';
import { BlobServiceClient } from '@azure/storage-blob';
import { QueueClient } from '@azure/storage-queue';
import { randomUUID } from 'node:crypto';
import { hash } from './core.js';

export const QUEUE = 'figma-events';

export class AzureStore {
  constructor(connection, config, { allowInsecureConnection = false } = {}) {
    this.partition = hash(`${config.owner.toLowerCase()}/${config.repo.toLowerCase()}`);
    this.table = TableClient.fromConnectionString(connection, 'FigmaWebhookState', { allowInsecureConnection });
    this.container = BlobServiceClient.fromConnectionString(connection).getContainerClient('figma-webhooks');
    this.queue = new QueueClient(connection, QUEUE);
  }
  async init() {
    // A rejected initialization can be retried by the next invocation.
    this.ready ||= Promise.all([
      this.table.createTable(), this.container.createIfNotExists(), this.queue.createIfNotExists(),
    ]).catch(error => { this.ready = null; throw error; });
    await this.ready;
  }
  async get(key) {
    try { return await this.table.getEntity(this.partition, key); }
    catch (error) { if (error.statusCode !== 404) throw error; return null; }
  }
  async put(key, value) {
    await this.table.upsertEntity({ partitionKey: this.partition, rowKey: key, ...value }, 'Replace');
  }
  async accept(id, serialized) {
    await this.init();
    // Immutable payloads remain recoverable even if sending to the queue fails.
    const blob = this.container.getBlockBlobClient(`${this.partition}/events/${id}.json`);
    try { await blob.uploadData(Buffer.from(serialized), {
      conditions: { ifNoneMatch: '*' }, blobHTTPHeaders: { blobContentType: 'application/json' },
    }); }
    catch (error) { if (error.statusCode !== 409 && error.statusCode !== 412) throw error; }
    try {
      await this.table.createEntity({ partitionKey: this.partition, rowKey: `event-${id}`,
        done: false, attempts: 0, nextAttempt: 0 });
    } catch (error) { if (error.statusCode !== 409) throw error; }
    if ((await this.get(`event-${id}`))?.done) return 'duplicate';
    // Re-enqueue pending duplicates: a previous invocation may have crashed before send.
    await this.enqueue(id);
    return 'queued';
  }
  async enqueue(id, delay = 0) {
    await this.queue.sendMessage(Buffer.from(JSON.stringify({ id, partition: this.partition })).toString('base64'), {
      visibilityTimeout: Math.min(604800, Math.max(0, Math.ceil(delay / 1000))), messageTimeToLive: -1,
    });
  }
  async payload(id) {
    return JSON.parse((await this.container.getBlockBlobClient(`${this.partition}/events/${id}.json`).downloadToBuffer()).toString());
  }
  async lock() {
    const blob = this.container.getBlockBlobClient(`${this.partition}/worker.lock`);
    try { await blob.uploadData(Buffer.alloc(0), { conditions: { ifNoneMatch: '*' } }); }
    catch (error) { if (error.statusCode !== 409 && error.statusCode !== 412) throw error; }
    const lease = blob.getBlobLeaseClient(randomUUID());
    try { await lease.acquireLease(60); }
    catch (error) { if (error.statusCode === 409) return null; throw error; }
    return {
      renew: () => lease.renewLease(),
      release: async () => {
        try { await lease.releaseLease(); }
        catch (error) { if (![404, 409, 412].includes(error.statusCode)) throw error; }
      },
    };
  }
}
