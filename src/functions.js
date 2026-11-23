import { app } from '@azure/functions';
import { readConfig } from './core.js';
import { AzureStore, QUEUE } from './azure-store.js';
import { createAzureApp } from './azure-app.js';

let receiver;
function getReceiver() {
  if (!receiver) {
    const config = readConfig();
    const store = new AzureStore(process.env.AzureWebJobsStorage, config);
    receiver = createAzureApp(config, store);
  }
  return receiver;
}

app.http('figmaWebhook', {
  methods: ['POST'], authLevel: 'anonymous', route: 'webhooks/figma',
  handler: (request, context) => getReceiver().receive(request, context),
});
app.http('health', {
  methods: ['GET'], authLevel: 'anonymous', route: 'healthz',
  handler: () => { getReceiver(); return { jsonBody: { status: 'ok' } }; },
});
app.storageQueue('processFigmaEvent', {
  queueName: QUEUE, connection: 'AzureWebJobsStorage',
  handler: (message, context) => getReceiver().process(message, context),
});
