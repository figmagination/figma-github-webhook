const env = process.env;
for (const key of ['FIGMA_TOKEN', 'FIGMA_WEBHOOK_PASSCODE', 'FIGMA_CONTEXT_ID', 'PUBLIC_WEBHOOK_URL']) {
  if (!env[key]?.trim()) throw new Error(`Missing ${key}`);
}
const url = new URL(env.PUBLIC_WEBHOOK_URL);
if (url.protocol !== 'https:' || url.pathname !== '/webhooks/figma') throw new Error('PUBLIC_WEBHOOK_URL must be HTTPS and end in /webhooks/figma');
const context = env.FIGMA_CONTEXT || 'file';
if (!['team', 'project', 'file'].includes(context)) throw new Error('Invalid FIGMA_CONTEXT');
if (env.FIGMA_WEBHOOK_PASSCODE.length > 100) throw new Error('Passcode exceeds 100 characters');
const response = await fetch('https://api.figma.com/v2/webhooks', {
  method: 'POST', signal: AbortSignal.timeout(20000),
  headers: { 'X-Figma-Token': env.FIGMA_TOKEN, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    event_type: 'DEV_MODE_STATUS_UPDATE', context, context_id: env.FIGMA_CONTEXT_ID,
    endpoint: url.href, passcode: env.FIGMA_WEBHOOK_PASSCODE,
    description: 'Create or update GitHub issues for ready-for-dev layers',
  }),
});
if (!response.ok) throw new Error(`Figma registration failed: HTTP ${response.status}`);
const result = await response.json();
console.info(JSON.stringify({ id: result.id, status: result.status, endpoint: url.href }));
