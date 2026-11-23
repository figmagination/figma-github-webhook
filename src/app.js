import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { GitHub, readConfig, LIMIT, prepareEvent, syncIssue } from './core.js';
export { GitHub, readConfig, renderBlock } from './core.js';

export function createApp(config, { github = new GitHub(config), log = console } = {}) {
  if (config.database !== ':memory:') mkdirSync(dirname(config.database), { recursive: true });
  const db = new DatabaseSync(config.database);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, payload TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt INTEGER NOT NULL DEFAULT 0, last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS components (
      file_key TEXT NOT NULL, node_id TEXT NOT NULL, issue_number INTEGER NOT NULL,
      timestamp TEXT NOT NULL, PRIMARY KEY(file_key, node_id)
    );`);
  const insert = db.prepare('INSERT OR IGNORE INTO events(id,payload) VALUES (?,?)');
  let running = null;
  let stopping = false;

  async function sync(payload) {
    const saved = db.prepare('SELECT * FROM components WHERE file_key=? AND node_id=?').get(payload.file_key, payload.node_id);
    const component = await syncIssue(payload, saved, github);
    if (!component) return;
    db.prepare(`INSERT INTO components VALUES (?,?,?,?) ON CONFLICT(file_key,node_id)
      DO UPDATE SET issue_number=excluded.issue_number,timestamp=excluded.timestamp`)
      .run(payload.file_key, payload.node_id, component.issue_number, component.timestamp);
  }

  async function work() {
    while (!stopping) {
      // One oldest pending event per component; a retry must precede later updates to it.
      const event = db.prepare(`SELECT e.* FROM events e WHERE done=0 AND next_attempt<=?
        AND NOT EXISTS (SELECT 1 FROM events older WHERE older.done=0 AND older.seq<e.seq
          AND json_extract(older.payload,'$.file_key')=json_extract(e.payload,'$.file_key')
          AND json_extract(older.payload,'$.node_id')=json_extract(e.payload,'$.node_id'))
        ORDER BY seq LIMIT 1`).get(Date.now());
      if (!event) return;
      try {
        await sync(JSON.parse(event.payload));
        db.prepare('UPDATE events SET done=1,last_error=NULL WHERE id=?').run(event.id);
        log.info(JSON.stringify({ event: 'processed', id: event.id }));
      } catch (error) {
        const delay = Math.max(Math.min(1000 * 2 ** Math.min(event.attempts, 12), 3600000), error.retryAfter || 0);
        db.prepare('UPDATE events SET attempts=attempts+1,next_attempt=?,last_error=? WHERE id=?')
          .run(Date.now() + delay, error.message, event.id);
        log.error(JSON.stringify({ event: 'retry_scheduled', id: event.id, delay, error: error.message }));
      }
    }
  }
  function drain() {
    if (!running && !stopping) running = work().finally(() => { running = null; });
    return running;
  }
  const timer = setInterval(drain, 1000);
  timer.unref();
  const reply = (res, code, value) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };
  const server = createServer(async (req, res) => {
    try {
      if (req.url === '/healthz' && req.method === 'GET') {
        const { pending } = db.prepare('SELECT count(*) AS pending FROM events WHERE done=0').get();
        return reply(res, 200, { status: 'ok', pending });
      }
      if (req.url !== '/webhooks/figma') return reply(res, 404, { error: 'Not found' });
      if (req.method !== 'POST') return reply(res, 405, { error: 'Use POST' });
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return reply(res, 415, { error: 'Use application/json' });
      }
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > LIMIT) { reply(res, 413, { error: 'Payload too large' }); req.resume(); return; }
        chunks.push(chunk);
      }
      const prepared = prepareEvent(Buffer.concat(chunks).toString('utf8'), config);
      if (!prepared.id) return reply(res, prepared.code, prepared.body);
      const { id, serialized } = prepared;
      const result = insert.run(id, serialized);
      reply(res, 200, { status: result.changes ? 'queued' : 'duplicate', id });
      void drain();
    } catch {
      log.error('Webhook request failed');
      if (!res.headersSent) reply(res, 500, { error: 'Unable to accept webhook' });
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  return { server, db, drain, async close() {
    stopping = true;
    clearInterval(timer);
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await running;
    db.close();
  } };
}
