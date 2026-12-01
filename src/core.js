import { createHash, timingSafeEqual } from 'node:crypto';

const BEGIN = '<!-- figma-webhook:start -->';
const END = '<!-- figma-webhook:end -->';
export const LIMIT = 1024 * 1024;
export const hash = value => createHash('sha256').update(value).digest('hex');
export const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);
const safe = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function readConfig(env = process.env) {
  for (const key of ['FIGMA_WEBHOOK_PASSCODE', 'GITHUB_TOKEN', 'GITHUB_OWNER', 'GITHUB_REPO']) {
    if (!env[key]?.trim()) throw new Error(`Missing ${key}`);
  }
  if (env.FIGMA_WEBHOOK_PASSCODE.length > 100) throw new Error('Figma passcode must be at most 100 characters');
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT');
  return {
    port, host: env.HOST || '0.0.0.0', passcode: env.FIGMA_WEBHOOK_PASSCODE,
    token: env.GITHUB_TOKEN, owner: env.GITHUB_OWNER, repo: env.GITHUB_REPO,
    database: env.DATABASE_PATH || './data/webhooks.sqlite',
    githubUrl: 'https://api.github.com',
  };
}

export class GitHub {
  constructor(config) {
    this.config = config;
    this.root = `/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  }
  async request(method, path, body) {
    const response = await fetch(`${this.config.githubUrl}${this.root}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${this.config.token}`, Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2026-03-10',
        'User-Agent': 'figma-github-webhook',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const error = new Error(`GitHub returned ${response.status}`);
      error.status = response.status;
      error.retryAfter = Math.max(Number(response.headers.get('retry-after')) * 1000 || 0,
        Number(response.headers.get('x-ratelimit-reset')) * 1000 - Date.now() || 0);
      throw error;
    }
    return response.status === 204 ? null : response.json();
  }
  async ensureLabel(name) {
    try { await this.request('GET', `/labels/${encodeURIComponent(name)}`); }
    catch (error) {
      if (error.status !== 404) throw error;
      try { await this.request('POST', '/labels', { name, color: '6E56CF' }); }
      catch (error) {
        if (error.status !== 422) throw error;
        // Another worker may have created this label while our request was in flight.
        await this.request('GET', `/labels/${encodeURIComponent(name)}`);
      }
    }
  }
  async findIssue(label, marker) {
    for (let page = 1; ; page++) {
      const issues = await this.request('GET', `/issues?state=all&labels=${encodeURIComponent(label)}&per_page=100&page=${page}`);
      const match = issues.find(issue => !issue.pull_request && issue.body?.includes(marker));
      if (match) return match;
      if (issues.length < 100) return null;
    }
  }
}

export function renderBlock(payload) {
  const identity = hash(`${payload.file_key}:${payload.node_id}`);
  const marker = `<!-- figma-component:${identity} -->`;
  const url = `https://www.figma.com/design/${encodeURIComponent(payload.file_key)}?node-id=${encodeURIComponent(payload.node_id)}&m=dev`;
  // HTML pre avoids untrusted Markdown fences/mentions escaping the payload block.
  const block = `${BEGIN}\n${marker}\n## Figma: ready for development\n\n[Open component in Figma](${url})\n\nNode: <code>${safe(payload.node_id)}</code> · Updated: ${safe(payload.timestamp)}\n\n### Latest webhook payload\n\n<pre>${safe(JSON.stringify(payload, null, 2))}</pre>\n${END}`;
  return { marker, block };
}

export function prepareEvent(text, config) {
  const reject = (code, error) => ({ code, body: { error } });
  if (Buffer.byteLength(text) > LIMIT) return reject(413, 'Payload too large');
  let payload;
  try { payload = JSON.parse(text); }
  catch { return reject(400, 'Invalid JSON'); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return reject(400, 'Expected an object');
  const actual = hash(typeof payload.passcode === 'string' ? payload.passcode : '');
  if (!timingSafeEqual(Buffer.from(actual), Buffer.from(hash(config.passcode)))) return reject(400, 'Invalid passcode');
  if (typeof payload.event_type !== 'string') return reject(400, 'Missing event_type');
  if (payload.event_type !== 'DEV_MODE_STATUS_UPDATE') return { code: 200, body: { status: 'ignored' } };
  if (!['READY_FOR_DEV', 'NONE', 'COMPLETED'].includes(payload.status)
    || typeof payload.file_key !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(payload.file_key)
    || typeof payload.node_id !== 'string' || !/^\d+:\d+$/.test(payload.node_id)
    || typeof payload.timestamp !== 'string' || !Number.isFinite(Date.parse(payload.timestamp))) {
    return reject(400, 'Invalid Dev Mode event fields');
  }
  if (payload.status !== 'READY_FOR_DEV') return { code: 200, body: { status: 'ignored' } };
  const serialized = JSON.stringify({ ...payload, passcode: '[REDACTED]' }, (_, value) => typeof value === 'string'
    ? value.replaceAll(config.passcode, '[REDACTED]') : value);
  const stored = JSON.parse(serialized);
  if (renderBlock(stored).block.length > 60000) return reject(413, 'Payload exceeds issue body limit');
  return { id: hash(canonical(stored)), serialized };
}

function verifyIssueIdentity(issue, payload, marker) {
  const reject = () => {
    const error = new Error(`Issue #${issue.number} identity does not match the Figma event`);
    error.code = 'ISSUE_IDENTITY_MISMATCH';
    throw error;
  };
  const matches = identity => identity && identity.file_key === payload.file_key && identity.node_id === payload.node_id;
  const body = issue.body || '';
  const start = body.indexOf(BEGIN);
  const end = body.indexOf(END);
  if (issue.pull_request || start === -1 || end < start
    || body.indexOf(BEGIN, start + BEGIN.length) !== -1
    || body.indexOf(END, end + END.length) !== -1) reject();
  const block = body.slice(start, end + END.length);
  const markers = block.match(/<!-- figma-component:[\s\S]*?-->/g) || [];
  if (markers.length !== 1 || markers[0] !== marker) reject();
  const raw = block.match(/<pre>([\s\S]*?)<\/pre>/)?.[1];
  let previous;
  try {
    // Decode exactly once, matching renderBlock's escaping order.
    previous = JSON.parse(raw.replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&'));
  } catch { reject(); }
  if (!matches(previous)) reject();

  // Enrichment survives webhook updates. Cross-check it so a previously
  // overwritten block cannot silently legitimize a bad mapping on the next retry.
  const context = body.match(/<!-- figma-design-context:start -->([\s\S]*?)<!-- figma-design-context:end -->/)?.[1];
  if (context) {
    for (const entry of context.matchAll(/<!-- figma-enrichment-provenance\s+([\s\S]*?)-->/g)) {
      let identity;
      try { identity = JSON.parse(entry[1]); } catch { reject(); }
      if (!matches({ file_key: identity?.file_key ?? identity?.fileKey, node_id: identity?.node_id ?? identity?.nodeId })) reject();
    }
    const fields = context.match(/File:\s*([a-zA-Z0-9_-]+)\s*·\s*Node:\s*(\d+:\d+)/);
    if (fields && !matches({ file_key: fields[1], node_id: fields[2] })) reject();
    const link = context.match(/\[Open design in Figma Dev Mode\]\((https:\/\/[^\s)]+)\)/)?.[1];
    if (link) {
      let url;
      try { url = new URL(link); } catch { reject(); }
      const file = url.pathname.match(/^\/(?:design|file)\/([^/]+)/)?.[1];
      const node = url.searchParams.get('node-id')?.replace(/^(\d+)-(\d+)$/, '$1:$2');
      if (!matches({ file_key: file, node_id: node })) reject();
    }
  }
  // Only interpret the explicit node suffix used by this app/its enrichment.
  // Arbitrary human titles remain supported and are never rewritten.
  const titleNode = issue.title?.match(/^\[Figma\].*\/\s*(\d+:\d+)\s*$/)?.[1];
  if (titleNode && titleNode !== payload.node_id) reject();
}

export async function syncIssue(payload, saved, github) {
  if (saved && Date.parse(saved.timestamp) > Date.parse(payload.timestamp)) return null;
  const labels = ['figma-ready-for-dev'];
  const { marker, block } = renderBlock(payload);
  let issue;
  if (saved) {
    try { issue = await github.request('GET', `/issues/${saved.issue_number}`); }
    catch (error) { if (error.status !== 404 && error.status !== 410) throw error; }
  }
  issue ||= await github.findIssue(labels[0], marker);
  if (issue) verifyIssueIdentity(issue, payload, marker);
  // Validate before any GitHub writes, including label creation.
  for (const label of labels) await github.ensureLabel(label);
  if (issue) {
    const body = issue.body || '';
    const start = body.indexOf(BEGIN);
    const end = body.indexOf(END, start);
    const updated = start !== -1 && end !== -1
      ? body.slice(0, start) + block + body.slice(end + END.length)
      : `${body}\n\n${block}`.trim();
    if (updated.length > 65000) throw new Error('Issue body would exceed GitHub size limit');
    await github.request('POST', `/issues/${issue.number}/labels`, { labels });
    await github.request('PATCH', `/issues/${issue.number}`, { body: updated });
  } else {
    issue = await github.request('POST', '/issues', {
      title: `[Figma] Ready for dev: ${payload.file_name || payload.file_key} / ${payload.node_id}`.replace(/[\r\n]/g, ' ').slice(0, 240),
      body: block, labels,
    });
  }
  return { issue_number: issue.number, timestamp: payload.timestamp };
}
