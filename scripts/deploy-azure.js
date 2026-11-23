import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, cp, copyFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readConfig, hash } from '../src/core.js';

const exec = promisify(execFile);
const cli = process.env.AZURE_CLI_PATH || 'az';
const subscription = process.env.AZURE_SUBSCRIPTION_ID;
if (!subscription) throw new Error('Set AZURE_SUBSCRIPTION_ID before deployment');
readConfig(); // Validate credentials before creating anything.
const region = process.env.AZURE_LOCATION || 'centralus';
const group = process.env.AZURE_RESOURCE_GROUP || 'figma-github-webhook-dev';
const suffix = hash(`${subscription}/${group}`).slice(0, 12);
const storage = `figmahook${suffix}`;
const name = `figma-github-hook-${suffix}`;
const temporary = await mkdtemp(join(tmpdir(), 'figma-azure-deploy-'));
const root = resolve(import.meta.dirname, '..');

async function az(args, { secret = false } = {}) {
  try {
    const { stdout } = await exec(cli, [...args, '--subscription', subscription, '--only-show-errors', '-o', 'json'],
      { maxBuffer: 8 * 1024 * 1024 });
    return stdout.trim() ? JSON.parse(stdout) : null;
  } catch (error) {
    // Never include arguments or output from commands handling app settings/secrets.
    throw new Error(secret ? 'Azure app settings operation failed; inspect configuration in Azure.'
      : `Azure ${args.slice(0, 3).join(' ')} failed: ${error.stderr || 'command failed'}`);
  }
}

try {
  console.info(`Preparing ${name} in ${region} (${group})`);
  // Complete packaging before provisioning. Only explicitly selected files can ship.
  const bundle = join(temporary, 'bundle');
  await mkdir(bundle);
  for (const file of ['package.json', 'package-lock.json', 'host.json']) await copyFile(join(root, file), join(bundle, file));
  await cp(join(root, 'src'), join(bundle, 'src'), { recursive: true });
  await exec('npm', ['ci', '--omit=dev', '--ignore-scripts', '--cache', join(tmpdir(), 'figma-webhook-npm-cache')], { cwd: bundle });
  const archive = join(temporary, 'function.zip');
  await exec('zip', ['-qr', archive, '.'], { cwd: bundle });
  const { stdout: listing } = await exec('unzip', ['-Z1', archive]);
  if (listing.split('\n').some(path => !path.startsWith('node_modules/')
    && /(^|\/)(\.env[^/]*|local.settings.json|data|test|\.git)(\/|$)/.test(path))) {
    throw new Error('Unexpected private or development files in deployment archive');
  }
  const provider = await az(['provider', 'show', '--namespace', 'Microsoft.App', '--query', 'registrationState']);
  if (provider !== 'Registered') {
    console.info('Waiting for Microsoft.App resource provider registration');
    await az(['provider', 'register', '--namespace', 'Microsoft.App', '--wait']);
  }
  console.info('Creating resource group and persistent storage');
  await az(['group', 'create', '--name', group, '--location', region, '--tags', 'project=figma-github-webhook', 'environment=dev']);
  await az(['storage', 'account', 'create', '--name', storage, '--resource-group', group, '--location', region,
    '--sku', 'Standard_LRS', '--kind', 'StorageV2', '--min-tls-version', 'TLS1_2', '--allow-blob-public-access', 'false']);
  console.info('Configuring Node.js 24 Flex Consumption (512 MB, scale to zero)');
  const apps = await az(['functionapp', 'list', '--resource-group', group, '--query', '[].name']);
  if (!apps.includes(name)) await az(['functionapp', 'create', '--name', name, '--resource-group', group,
    '--storage-account', storage, '--flexconsumption-location', region, '--runtime', 'node', '--runtime-version', '24',
    '--functions-version', '4', '--instance-memory', '512', '--maximum-instance-count', '1',
    '--disable-app-insights', 'true', '--https-only', 'true']);
  const settings = Object.fromEntries(['FIGMA_WEBHOOK_PASSCODE', 'GITHUB_TOKEN', 'GITHUB_OWNER', 'GITHUB_REPO']
    .map(key => [key, process.env[key]]));
  const settingsPath = join(temporary, 'settings.json');
  await writeFile(settingsPath, JSON.stringify(settings), { mode: 0o600 });
  await az(['functionapp', 'config', 'appsettings', 'set', '--name', name, '--resource-group', group,
    '--settings', `@${settingsPath}`], { secret: true });
  console.info('Deploying verified package (no credentials included in package)');
  await az(['functionapp', 'deployment', 'source', 'config-zip', '--resource-group', group, '--name', name,
    '--src', archive, '--build-remote', 'false']);
  const site = await az(['functionapp', 'show', '--name', name, '--resource-group', group]);
  const hostname = site.defaultHostName || site.properties?.defaultHostName;
  if (!hostname) throw new Error('Azure has not assigned a hostname yet; check Function App provisioning');
  const deployment = { subscription, region, group, storage, name, url: `https://${hostname}/webhooks/figma` };
  await mkdir(join(root, '.azure'), { recursive: true });
  await writeFile(join(root, '.azure/deployment.json'), JSON.stringify(deployment, null, 2) + '\n');
  console.info(JSON.stringify(deployment, null, 2));
} finally { await rm(temporary, { recursive: true, force: true }); }
