import { GitHub, LIMIT, hash, prepareEvent, syncIssue } from './core.js';

const response = (status, jsonBody) => ({ status, jsonBody,
  headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' } });

export function createAzureApp(config, store, { github = new GitHub(config), now = Date.now } = {}) {
  return {
    async receive(request, context = console) {
      try {
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return response(415, { error: 'Use application/json' });
        }
        if (Number(request.headers.get('content-length')) > LIMIT) return response(413, { error: 'Payload too large' });
        const result = prepareEvent(await request.text(), config);
        if (!result.id) return response(result.code, result.body);
        const status = await store.accept(result.id, result.serialized);
        return response(200, { status, id: result.id });
      } catch {
        // SDK errors may contain request details; never log them or incoming payloads.
        context.error('Webhook storage request failed');
        return response(503, { error: 'Unable to accept webhook' });
      }
    },
    async process(message, context = console) {
      if (!message || !/^[a-f0-9]{64}$/.test(message.id) || message.partition !== store.partition) {
        throw new Error('Invalid queue message or repository configuration');
      }
      const { id } = message;
      await store.init();
      const lock = await store.lock();
      if (!lock) { await store.enqueue(id, 15000); return; }
      try {
        const event = await store.get(`event-${id}`);
        if (!event) throw new Error('Missing persisted event');
        if (event.done) return;
        if (event.nextAttempt > now()) { await store.enqueue(id, event.nextAttempt - now()); return; }
        try {
          const payload = await store.payload(id);
          const key = `component-${hash(`${payload.file_key}:${payload.node_id}`)}`;
          const entity = await store.get(key);
          // `timestamp` maps to Azure Tables' server-managed Timestamp property.
          // Keep the Figma event time in a separate application-owned property.
          const saved = entity && { issue_number: entity.issue_number, timestamp: entity.eventTimestamp };
          // GitHub helper methods call this wrapper for every HTTP request. Renew the
          // shared lease before each bounded request, including paginated recovery.
          const guarded = Object.create(github);
          guarded.request = async (...args) => { await lock.renew(); return github.request(...args); };
          const component = await syncIssue(payload, saved, guarded);
          await lock.renew();
          if (component) await store.put(key, {
            issue_number: component.issue_number, eventTimestamp: component.timestamp,
          });
          await store.put(`event-${id}`, { done: true, attempts: event.attempts, nextAttempt: 0 });
          context.info(JSON.stringify({ event: 'processed', id }));
        } catch (error) {
          const delay = Math.max(Math.min(1000 * 2 ** Math.min(event.attempts, 12), 3600000), error.retryAfter || 0);
          await lock.renew();
          await store.put(`event-${id}`, { done: false, attempts: event.attempts + 1, nextAttempt: now() + delay });
          // Only acknowledge the original after its replacement is safely persisted.
          await store.enqueue(id, delay);
          context.error(JSON.stringify({ event: 'retry_scheduled', id, delay, status: error.status || null,
            ...(error.code === 'ISSUE_IDENTITY_MISMATCH' ? { code: error.code } : {}) }));
        }
      } finally { await lock.release(); }
    },
  };
}
