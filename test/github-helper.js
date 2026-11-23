import assert from 'node:assert/strict';
import { createServer } from 'node:http';
export async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}
export async function mockGitHub(t) {
  const state = { labels: new Set(), issues: [], calls: [], failures: 0, loseCreateResponse: false, pageOneFull: false };
  const gh = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    state.calls.push({ method: req.method, url: req.url, body });
    assert.equal(req.headers.authorization, 'Bearer test-token');
    const url = new URL(req.url, 'http://localhost');
    const path = decodeURIComponent(url.pathname.replace('/repos/acme/widgets', ''));
    const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (state.failures > 0) { state.failures--; return send(503, { message: 'Unavailable' }); }
    if (path.startsWith('/labels/') && req.method === 'GET') return send(state.labels.has(path.slice(8)) ? 200 : 404, {});
    if (path === '/labels' && req.method === 'POST') { state.labels.add(body.name); return send(201, body); }
    if (path === '/issues' && req.method === 'GET') {
      if (state.pageOneFull && url.searchParams.get('page') === '1') return send(200, Array.from({ length: 100 }, (_, i) => ({ number: 1000 + i, body: 'unrelated' })));
      return send(200, state.issues.filter(i => i.labels.includes(url.searchParams.get('labels'))));
    }
    if (path === '/issues' && req.method === 'POST') {
      const issue = { number: state.issues.length + 1, state: 'open', ...body };
      state.issues.push(issue);
      if (state.loseCreateResponse) { state.loseCreateResponse = false; req.socket.destroy(); return; }
      return send(201, issue);
    }
    const match = path.match(/^\/issues\/(\d+)(\/labels)?$/);
    if (match) {
      const issue = state.issues.find(i => i.number === Number(match[1]));
      if (!issue) return send(404, {});
      if (match[2]) { issue.labels = [...new Set([...issue.labels, ...body.labels])]; return send(200, issue.labels); }
      if (req.method === 'PATCH') Object.assign(issue, body);
      return send(200, issue);
    }
    return send(501, { message: 'Unmodeled endpoint' });
  });
  const githubUrl = await listen(gh);
  t.after(() => new Promise(resolve => gh.close(resolve)));
  return { state, githubUrl };
}

