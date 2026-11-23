import { readConfig } from '../src/core.js';
import { AzureStore } from '../src/azure-store.js';

const id = process.argv[2];
if (!/^[a-f0-9]{64}$/.test(id || '')) throw new Error('Usage: node --env-file=.env scripts/replay-azure.js EVENT_HASH');
if (!process.env.AzureWebJobsStorage) throw new Error('Set AzureWebJobsStorage for the deployed storage account');
const store = new AzureStore(process.env.AzureWebJobsStorage, readConfig());
await store.init();
const event = await store.get(`event-${id}`);
if (!event) throw new Error('Event not found');
if (event.done) console.info('Already processed; no replay needed');
else { await store.enqueue(id); console.info(`Queued ${id}`); }
