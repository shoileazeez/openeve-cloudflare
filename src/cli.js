#!/usr/bin/env node
import { access, chmod, copyFile, cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { build as buildBundle } from 'esbuild';
import { parse as parseDotEnv } from 'dotenv';
import { addDependency, isContainerEnvironment, resolveAdapterDependencyEntry, runCommand, runCommandCapture, runEveBuild, runWrangler } from './lib/process.js';
import { findAgentEnvironmentReferences, formatEnvFile, readProjectEnvFiles, saveProjectEnvValues } from './lib/project-env.js';

const parsed = parseArgs(process.argv.slice(2));
const command = parsed.positionals.shift() ?? 'help';
const projectPath = parsed.options.project ?? parsed.positionals.shift() ?? process.cwd();
const root = path.resolve(projectPath);
const adapterRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nonInteractive = parsed.options['non-interactive'] === true || parsed.options.yes === true;

function parseArgs(args) {
  const options = {};
  const positionals = [];
const withValue = new Set(['sandbox', 'name', 'url', 'prompt', 'project', 'profile', 'port', 'schedule-delay', 'cron', 'dynamic-schedules', 'dynamic-schedule-interval', 'log-sample-rate', 'trace-sample-rate', 'postgres', 'env-file', 'secrets-file', 'secrets', 'include-secrets']);
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (!argument.startsWith('--')) {
      positionals.push(argument);
      continue;
    }
    const separator = argument.indexOf('=');
    const name = argument.slice(2, separator < 0 ? undefined : separator);
    if (name === 'no-sandbox') {
      options.sandbox = 'none';
    } else if (separator >= 0) {
      options[name] = argument.slice(separator + 1);
    } else if (withValue.has(name)) {
      options[name] = args[++index];
    } else {
      options[name] = true;
    }
  }
  return { options, positionals };
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(file) {
  try {
    return (await stat(file)).isDirectory();
  } catch {
    return false;
  }
}

async function projectEnvironment(projectRoot, extraFile) {
  const values = await readProjectEnvFiles(projectRoot);
  if (extraFile) {
    const filename = path.resolve(projectRoot, extraFile);
    const content = await readFile(filename, 'utf8');
    const parsedValues = filename.toLowerCase().endsWith('.json') ? JSON.parse(content) : parseDotEnv(content);
    if (!parsedValues || typeof parsedValues !== 'object' || Array.isArray(parsedValues)) {
      throw new Error(`Environment file ${filename} must contain KEY=VALUE entries or a JSON object.`);
    }
    Object.assign(values, parsedValues);
  }
  const vercelProjectFile = path.join(projectRoot, '.vercel', 'project.json');
  const vercelProject = JSON.parse(await readFile(vercelProjectFile, 'utf8').catch(() => '{}'));
  if (vercelProject.projectId) values.VERCEL_PROJECT_ID ??= vercelProject.projectId;
  if (vercelProject.orgId) values.VERCEL_TEAM_ID ??= vercelProject.orgId;
  return values;
}

function isInteractive() {
  return !nonInteractive && Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function observabilitySampleRate(option, environmentName, fallback) {
  const requested = parsed.options[option] ?? process.env[environmentName];
  if (requested === undefined) return fallback;
  const rate = Number(requested);
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new Error(`--${option} must be a number from 0 to 1.`);
  }
  return rate;
}

async function askVisible(question, fallback = '') {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const color = isInteractive();
    const cyan = (value) => color ? `\u001b[36m${value}\u001b[0m` : value;
    const muted = (value) => color ? `\u001b[2m${value}\u001b[0m` : value;
    const suffix = fallback ? muted(` [${fallback}]`) : '';
    return (await prompt.question(`${cyan('?')} ${question}${suffix} ${cyan('›')} `)).trim() || fallback;
  } finally {
    prompt.close();
  }
}

function printChoices(title, choices) {
  const color = isInteractive();
  const bold = (value) => color ? `\u001b[1m${value}\u001b[0m` : value;
  const muted = (value) => color ? `\u001b[2m${value}\u001b[0m` : value;
  console.log(`\n${bold(title)}`);
  for (const [key, label, detail] of choices) {
    console.log(`  ${muted(`${key}.`)} ${label}${detail ? muted(` — ${detail}`) : ''}`);
  }
}

async function askSecret(question) {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') return '';
  const input = process.stdin;
  const output = process.stdout;
  output.write(`${question} (input hidden; press Enter to skip): `);
  return await new Promise((resolve, reject) => {
    const previousRawMode = input.isRaw;
    let value = '';
    const finish = (error) => {
      input.off('data', onData);
      if (previousRawMode !== undefined) input.setRawMode(previousRawMode);
      output.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      for (const character of chunk) {
        if (character === '\u0003') return finish(new Error('Cancelled.'));
        if (character === '\r' || character === '\n') return finish();
        if (character === '\u0008' || character === '\u007f') value = value.slice(0, -1);
        else if (character >= ' ') value += character;
      }
    };
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.resume();
    input.on('data', onData);
  });
}

async function chooseSandbox(projectRoot, args) {
  const selected = parsed.options.sandbox ?? process.env.OPENEVE_SANDBOX;
  const backends = ['none', 'cloudflare', 'sandscale', 'vercel'];
  if (selected !== undefined) {
    if (backends.includes(selected)) return selected;
    throw new Error(`Unknown sandbox backend "${selected}". Choose none, cloudflare, sandscale, or vercel.`);
  }
  if (args.includes('--sandbox')) throw new Error('Use --sandbox=<backend>; supported backends are none, cloudflare, sandscale, and vercel.');

  const sandboxFile = path.join(projectRoot, 'agent', 'sandbox.ts');
  const sandboxDirectoryFile = path.join(projectRoot, 'agent', 'sandbox', 'sandbox.ts');
  const existingFile = await (async () => {
    for (const filename of [sandboxFile, sandboxDirectoryFile]) {
      if (await exists(filename)) return { filename, source: await readFile(filename, 'utf8') };
    }
    return null;
  })();
  if (existingFile?.source.includes('Generated by openeve-cloudflare')) {
    const backend = existingFile.source.includes('SandscaleSandbox')
      ? 'sandscale'
      : existingFile.source.includes('VercelSandbox')
        ? 'vercel'
        : existingFile.source.includes('CloudflareSandbox') ? 'cloudflare' : 'none';
    console.log(`Sandbox: keeping the previously selected ${backend} backend.`);
    return backend;
  }
  if (existingFile) {
    console.log(`Sandbox: using the project-authored ${path.relative(projectRoot, existingFile.filename)}; no adapter backend selection is needed.`);
    return 'custom';
  }
  if (!(await hasSandboxUsage(projectRoot))) {
    console.log('Sandbox: no sandbox feature found in Eve source; skipping backend selection.');
    return 'none';
  }
  if (!isInteractive()) {
    throw new Error('Sandbox usage was found in Eve source. Choose --sandbox=none|cloudflare|sandscale|vercel.');
  }
  printChoices('Sandbox use detected in Eve source. Choose a runtime backend:', [
    ['0', 'No adapter sandbox backend'],
    ['1', 'Cloudflare Containers'],
    ['2', 'SandScale microVMs'],
    ['3', 'Vercel Sandbox'],
  ]);
  const answer = await askVisible('Sandbox backend', '0');
  return ({ '0': 'none', none: 'none', '1': 'cloudflare', cloudflare: 'cloudflare', '2': 'sandscale', sandscale: 'sandscale', '3': 'vercel', vercel: 'vercel' })[answer.toLowerCase()] ?? 'none';
}

async function hasSandboxUsage(projectRoot) {
  const rootDirectory = path.join(projectRoot, 'agent');
  const pending = [rootDirectory];
  const sourceExtensions = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
  let visited = 0;
  while (pending.length > 0 && visited < 5000) {
    const directory = pending.pop();
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (++visited >= 5000) break;
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.')) pending.push(path.join(directory, entry.name));
        continue;
      }
      if (!entry.isFile() || !sourceExtensions.has(path.extname(entry.name))) continue;
      const source = await readFile(path.join(directory, entry.name), 'utf8').catch(() => '');
      if (/\b(?:getSandbox|defineSandbox|sandboxProvider)\s*\(|\b(?:ctx|context)\.getSandbox\s*\(|from\s*['"]eve\/sandbox(?:\/[^'"]*)?['"]/u.test(source)) return true;
    }
  }
  return false;
}

async function ensureEnvironment(projectRoot, backend) {
  const source = await findAgentEnvironmentReferences(projectRoot);
  const required = new Set();
  if (source.usesGatewayModel) required.add('AI_GATEWAY_API_KEY');
  if (backend === 'sandscale') required.add('SANDSCALE_API_KEY');
  const existing = await projectEnvironment(projectRoot, parsed.options['env-file']);
  const names = new Set([...source.names, ...required]);
  if (backend === 'vercel') {
    names.add('VERCEL_OIDC_TOKEN');
    names.add('VERCEL_TOKEN');
  }
  if (names.size > 0) {
    const available = [...names].filter((name) => existing[name]?.trim() || process.env[name]?.trim());
    if (available.length > 0) console.log(`Environment: found ${available.length} referenced value${available.length === 1 ? '' : 's'} in .env/.env.local, the selected env file, or the process environment.`);
  }
  const vercelTokenNames = backend === 'vercel' ? new Set(['VERCEL_OIDC_TOKEN', 'VERCEL_TOKEN']) : new Set();
  let missing = [...names].filter((name) => !vercelTokenNames.has(name) && !existing[name]?.trim() && !process.env[name]?.trim());
  const additions = {};

  if (missing.length > 0 && isInteractive() && !parsed.options['env-file']) {
    printChoices('Eve source references environment values that are not set.', [
      ['1', 'Enter the missing values securely'],
      ['2', 'Load values from another .env or JSON file'],
    ]);
    const sourceChoice = await askVisible('Environment values source', '1');
    if (sourceChoice === '2') {
      const filename = await askVisible('Environment file path');
      if (!filename) throw new Error('Enter a path to an environment file or choose secure value entry.');
      Object.assign(existing, await projectEnvironment(projectRoot, filename));
      missing = [...names].filter((name) => !vercelTokenNames.has(name) && !existing[name]?.trim() && !process.env[name]?.trim());
    }
  }

  if (missing.length > 0 && !isInteractive()) {
    const missingRequired = missing.filter((name) => required.has(name));
    if (missingRequired.length > 0) {
      throw new Error(`Missing required environment values: ${missingRequired.join(', ')}. Add them to ${path.join(projectRoot, '.env.local')} or pass them in the build environment.`);
    }
    console.warn(`Optional environment values referenced by the Eve agent are not set: ${missing.join(', ')}`);
  } else {
    for (const name of missing) {
      const value = await askSecret(`Environment value for ${name}${required.has(name) ? ' (required)' : ''}`);
      if (value) additions[name] = value;
      else if (required.has(name)) throw new Error(`${name} is required for the selected model or sandbox backend.`);
    }
  }

  if (backend === 'vercel') {
    const withValues = { ...existing, ...additions, ...process.env };
    if (!withValues.VERCEL_OIDC_TOKEN && !withValues.VERCEL_TOKEN) {
      if (!isInteractive()) {
        throw new Error('Vercel Sandbox needs VERCEL_TOKEN or VERCEL_OIDC_TOKEN. Add one to .env.local or pass it in the build environment.');
      }
      printChoices('Vercel Sandbox needs one credential.', [
        ['1', 'Vercel API token', 'recommended for a long-running Cloudflare Worker'],
        ['2', 'Vercel OIDC token', 'short-lived; useful for build-time setup'],
      ]);
      const credential = await askVisible('Vercel credential type', '1');
      const name = credential === '2' ? 'VERCEL_OIDC_TOKEN' : 'VERCEL_TOKEN';
      const value = await askSecret(`${name} (required)`);
      if (!value) throw new Error(`${name} is required for the selected Vercel Sandbox backend.`);
      additions[name] = value;
    }
  }

  if (backend === 'vercel') {
    const withAdditions = { ...existing, ...additions, ...process.env };
    if (!withAdditions.VERCEL_OIDC_TOKEN && !withAdditions.VERCEL_TOKEN) {
      throw new Error('Vercel Sandbox needs VERCEL_OIDC_TOKEN or VERCEL_TOKEN for build-time preparation. Run `vercel link` and `vercel env pull`, or provide a Vercel access token.');
    }
    if (!withAdditions.VERCEL_TOKEN) {
      console.warn('Vercel OIDC tokens expire. For a long-running Cloudflare Worker, configure VERCEL_TOKEN plus VERCEL_TEAM_ID and VERCEL_PROJECT_ID for renewable sandbox authentication.');
    } else {
      for (const name of ['VERCEL_TEAM_ID', 'VERCEL_PROJECT_ID']) {
        if (withAdditions[name]?.trim()) continue;
        if (!isInteractive()) throw new Error(`${name} is required with VERCEL_TOKEN for the Vercel Sandbox runtime. Add it to .env.local or link the Vercel project.`);
        const value = await askVisible(`${name} for the Vercel Sandbox project`);
        if (!value) throw new Error(`${name} is required with VERCEL_TOKEN for the Vercel Sandbox runtime.`);
        additions[name] = value;
        await saveProjectEnvValues(projectRoot, { [name]: value });
      }
    }
  }

  await saveProjectEnvValues(projectRoot, additions);
  return { ...existing, ...additions, ...process.env };
}

async function choosePostgresBackend(projectRoot, environment) {
  const source = await findAgentEnvironmentReferences(projectRoot);
  const manifest = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'));
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies };
  const connectionNames = source.names.filter((name) => /^(?:DATABASE_URL|POSTGRES_URL|POSTGRESQL_URL|PG_URL|DB_URL)$/u.test(name));
  const usesPostgres = connectionNames.length > 0 || ['pg', 'postgres', 'postgres.js'].some((name) => Object.hasOwn(dependencies, name));
  if (!usesPostgres) return { mode: 'none' };

  const metadataPath = path.join(projectRoot, '.openeve-cloudflare.json');
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8').catch(() => '{}'));
  const previous = metadata.postgres ?? {};
  const requested = parsed.options.postgres ?? process.env.OPENEVE_POSTGRES ?? previous.mode;
  let mode = requested;
  if (mode === undefined) {
    if (!isInteractive()) {
      throw new Error('This Eve project uses PostgreSQL. Choose --postgres=hyperdrive or --postgres=direct (use Hyperdrive for pooled Worker connections).');
    }
    printChoices('PostgreSQL usage detected. Choose how the Cloudflare Worker connects:', [
      ['1', 'Create a project-owned Hyperdrive config', 'pooled connections'],
      ['2', 'Use the connection URL directly as a Worker secret', 'no Hyperdrive binding'],
    ]);
    const answer = await askVisible('PostgreSQL connection mode', previous.mode === 'direct' ? '2' : '1');
    mode = ['2', 'direct'].includes(answer.toLowerCase()) ? 'direct' : 'hyperdrive';
  }
  if (!['hyperdrive', 'direct'].includes(mode)) {
    throw new Error(`Unknown PostgreSQL mode "${mode}". Choose hyperdrive or direct.`);
  }

  const connectionName = connectionNames.includes('DATABASE_URL')
    ? 'DATABASE_URL'
    : connectionNames[0] ?? 'DATABASE_URL';
  let connectionUrl = environment[connectionName];
  if (!connectionUrl && isInteractive()) {
    connectionUrl = await askSecret(`Connection URL for ${connectionName}`);
    if (connectionUrl) {
      environment[connectionName] = connectionUrl;
      await saveProjectEnvValues(projectRoot, { [connectionName]: connectionUrl });
    }
  }
  if (!connectionUrl) throw new Error(`${connectionName} is required for the selected PostgreSQL mode. Add it to .env.local.`);

  let hyperdriveId = previous.hyperdriveId;
  if (mode === 'hyperdrive' && !hyperdriveId) {
    const wranglerEntry = await resolveAdapterDependencyEntry(adapterRoot, 'wrangler/bin/wrangler.js');
    const workerName = inferWorkerName(projectRoot, manifest, {});
    const result = await runCommandCapture(process.execPath, [
      wranglerEntry, 'hyperdrive', 'create', `${workerName}-postgres`,
      '--connection-string', connectionUrl,
      '--caching-disabled',
    ], { cwd: projectRoot, env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' } });
    if (result.code !== 0) {
      throw new Error(`Could not create a new Hyperdrive config (Wrangler exited ${result.code}). Check Cloudflare login and Hyperdrive permissions.`);
    }
    hyperdriveId = result.stdout.match(/\b[0-9a-f]{32}\b/iu)?.[0];
    if (!hyperdriveId) throw new Error('Wrangler created a Hyperdrive config but did not return its ID. Check `wrangler hyperdrive list` before rebuilding.');
  }

  const nextMetadata = {
    ...metadata,
    postgres: {
      mode,
      ...(hyperdriveId ? { hyperdriveId } : {}),
    },
  };
  await writeFile(metadataPath, `${JSON.stringify(nextMetadata, null, 2)}\n`, { mode: 0o600 });
  console.log(mode === 'hyperdrive'
    ? `PostgreSQL: project-owned Hyperdrive config ${hyperdriveId}`
    : 'PostgreSQL: direct connection URL; no Hyperdrive binding will be generated.');
  return { mode, connectionName, hyperdriveId };
}

async function prepareSandscaleSandboxSource(projectRoot) {
  const sandboxFile = path.join(projectRoot, 'agent', 'sandbox.ts');
  const currentSandbox = await exists(sandboxFile) ? await readFile(sandboxFile, 'utf8') : '';
  if (currentSandbox && !currentSandbox.includes('Generated by openeve-cloudflare')) {
    console.error(`SandScale setup stopped: ${sandboxFile} already exists. Move or merge that custom sandbox first.`);
    return false;
  }
  const manifestPath = path.join(projectRoot, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!manifest.dependencies?.['@sandscale/sdk']) {
    const installCode = await addDependency(projectRoot, '@sandscale/sdk@^1.0.0');
    if (installCode !== 0) return false;
  }
  const adapterRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const libraryPath = path.join(projectRoot, 'agent', 'lib');
  await mkdir(libraryPath, { recursive: true });
  await copyFile(path.join(adapterRoot, 'src', 'sandbox', 'sandscale-provider.ts'), path.join(libraryPath, 'sandscale-provider.ts'));
  await writeFile(sandboxFile, `// Generated by openeve-cloudflare. Remove this file to restore eve's default sandbox selection.\nimport { defineSandbox } from 'eve/sandbox';\nimport { SandscaleSandbox } from './lib/sandscale-provider';\n\nexport const environment = SandscaleSandbox.environment({\n  region: process.env.SANDSCALE_REGION === 'eu' ? 'eu' : 'us',\n  template: process.env.SANDSCALE_TEMPLATE || 'builtin:base',\n});\nexport default defineSandbox(() => environment.open());\n`);
  return true;
}

async function prepareCloudflareSandboxSource(projectRoot) {
  const sandboxFile = path.join(projectRoot, 'agent', 'sandbox.ts');
  const currentSandbox = await exists(sandboxFile) ? await readFile(sandboxFile, 'utf8') : '';
  const isGenerated = currentSandbox.includes('Generated by openeve-cloudflare');
  if (currentSandbox && !isGenerated) {
    console.error(`Cloudflare Sandbox setup stopped: ${sandboxFile} already exists. Move or merge that custom sandbox first.`);
    return false;
  }

  const manifestPath = path.join(projectRoot, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.dependencies?.['@cloudflare/sandbox'] !== '1.0.1') {
    const installCode = await addDependency(projectRoot, '@cloudflare/sandbox@1.0.1');
    if (installCode !== 0) {
      console.error('Cloudflare Sandbox setup could not install @cloudflare/sandbox.');
      return false;
    }
  }

  const adapterRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const libraryPath = path.join(projectRoot, 'agent', 'lib');
  await mkdir(libraryPath, { recursive: true });
  await copyFile(path.join(adapterRoot, 'src', 'sandbox', 'cloudflare-provider.ts'), path.join(libraryPath, 'cloudflare-provider.ts'));
  await writeFile(sandboxFile, `// Generated by openeve-cloudflare. Remove this file to restore eve's default sandbox selection.\nimport { DefaultSandbox, defineSandbox } from 'eve/sandbox';\nimport { CloudflareSandbox, isCloudflareSandboxAvailable } from './lib/cloudflare-provider';\n\nconst cloudflareBuild = process.env.NITRO_PRESET === 'cloudflare_module';\nexport const environment = cloudflareBuild || isCloudflareSandboxAvailable()\n  ? CloudflareSandbox.environment()\n  : DefaultSandbox.environment();\nexport default defineSandbox(() => environment.open());\n`);
  return true;
}

async function prepareVercelSandboxSource(projectRoot) {
  const sandboxFile = path.join(projectRoot, 'agent', 'sandbox.ts');
  const currentSandbox = await exists(sandboxFile) ? await readFile(sandboxFile, 'utf8') : '';
  if (currentSandbox && !currentSandbox.includes('Generated by openeve-cloudflare')) {
    console.error(`Vercel Sandbox setup stopped: ${sandboxFile} already exists. Move or merge that custom sandbox first.`);
    return false;
  }
  const manifestPath = path.join(projectRoot, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!manifest.dependencies?.['@vercel/sandbox']) {
    const installCode = await addDependency(projectRoot, '@vercel/sandbox@^5.3.1');
    if (installCode !== 0) {
      console.error('Vercel Sandbox setup could not install @vercel/sandbox.');
      return false;
    }
  }
  await mkdir(path.dirname(sandboxFile), { recursive: true });
  await writeFile(sandboxFile, `// Generated by openeve-cloudflare. Remove this file to restore eve's default sandbox selection.\nimport { defineSandbox } from 'eve/sandbox';\nimport { VercelSandbox } from 'eve/sandbox/vercel';\n\nexport const environment = VercelSandbox.environment();\nexport default defineSandbox(() => environment.open());\n`);
  return true;
}

async function clearGeneratedSandbox(projectRoot) {
  const sandboxFile = path.join(projectRoot, 'agent', 'sandbox.ts');
  if (!(await exists(sandboxFile))) return;
  const current = await readFile(sandboxFile, 'utf8');
  if (!current.includes('Generated by openeve-cloudflare')) {
    console.log('Keeping the project’s authored agent/sandbox.ts.');
    return;
  }
  await rm(sandboxFile);
  console.log('Removed the previously generated custom sandbox selection.');
}

function inferWorkerName(projectRoot, manifest, config) {
  const requested = parsed.options.name;
  const proposed = requested ?? config.name ?? manifest.name ?? path.basename(projectRoot);
  const normalized = String(proposed).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  if (!normalized) throw new Error('Could not determine a valid Cloudflare Worker name. Pass --name <worker-name>.');
  return normalized;
}

async function configureCloudflareSandboxOutput(projectRoot, outputPath, config) {
  const adapterRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  await copyFile(path.join(adapterRoot, 'src', 'runtime', 'sandbox-durable-object.mjs'), path.join(outputPath, 'server', 'sandbox-durable-object.mjs'));
  const workerEntry = path.join(outputPath, 'server', 'openeve-worker.mjs');
  const workerEntrySource = await readFile(workerEntry, 'utf8');
  if (!workerEntrySource.includes("export { CloudflareSandboxDO }")) {
    await writeFile(workerEntry, `${workerEntrySource}\nexport { CloudflareSandboxDO } from './sandbox-durable-object.mjs';\n`);
  }

  const sandboxContext = path.join(projectRoot, '.openeve-cloudflare-sandbox-context');
  const containerContext = path.join(outputPath, 'server', 'resources');
  await mkdir(path.join(containerContext, 'workspace'), { recursive: true });
  await mkdir(path.join(containerContext, 'skills'), { recursive: true });
  if (await exists(sandboxContext)) await cp(sandboxContext, containerContext, { recursive: true, force: true });
  await writeFile(path.join(outputPath, 'server', 'Dockerfile'), 'FROM node:24-trixie-slim\nCOPY --from=docker.io/cloudflare/sandbox:1.0.1 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim\nRUN mkdir -p /workspace /root/.agents/skills\nCOPY resources/workspace/. /workspace/\nCOPY resources/skills/. /root/.agents/skills/\nCMD ["sleep", "infinity"]\n');

  config.durable_objects.bindings = [
    ...config.durable_objects.bindings.filter(({ name }) => name !== 'EVE_SANDBOX'),
    { name: 'EVE_SANDBOX', class_name: 'CloudflareSandboxDO' },
  ];
  config.migrations[0].new_sqlite_classes = [...new Set([...config.migrations[0].new_sqlite_classes, 'CloudflareSandboxDO'])];
  config.containers = [
    ...(config.containers ?? []).filter(({ class_name }) => class_name !== 'CloudflareSandboxDO'),
    { class_name: 'CloudflareSandboxDO', scheduling_policy: 'durable_object', images: { workspace: { dockerfile: './Dockerfile' } } },
  ];
  return true;
}

async function injectWorkflowWorldSelection(outputPath) {
  const chunkDirectory = path.join(outputPath, 'server', '_chunks');
  const chunks = (await readdir(chunkDirectory)).filter((name) => name.endsWith('.mjs'));
  for (const name of chunks) {
    const file = path.join(chunkDirectory, name);
    const source = await readFile(file, 'utf8');
    // Eve's Nitro bundle renames imported functions (for example `Wi` or `Da`), and the
    // surrounding whitespace changes between releases. Match the semantic local-world setup
    // rather than one minifier's exact formatting.
    const localWorldSetup = /const workflowWorld = await [\w$]+\(\{\s*dataDir:\s*resolveLocalWorkflowWorldDataDirectory\(process\.cwd\(\)\),\s*recoverActiveRuns:\s*true\s*\}\);/;
    if (!localWorldSetup.test(source)) continue;
    const injected = source.replace(localWorldSetup, 'const workflowWorld = createCloudflareWorkflowWorld();');
    await writeFile(file, `import { createWorld as createCloudflareWorkflowWorld } from "@hardeynuga/workflow-world";\n${injected}`);
    return;
  }
  throw new Error(`Could not find Eve's generated local Workflow World setup under ${chunkDirectory}; this eve build output is not supported yet.`);
}

async function patchEveBundledModulePathResolution(outputPath) {
  const modulePathResolver = /function resolveCurrentModulePath\(\)\s*\{\s*return [^{}]*?resolveCurrentModulePathFromStack\(\);?\s*\}/u;
  const sourceCheckoutRealm = /const CORE_HOST_REALM\s*=\s*import\.meta\.url\.endsWith\(`\.ts`\)\s*\?\s*`:src`\s*:\s*``;/u;
  for (const directoryName of ['_libs', '_chunks']) {
    const directory = path.join(outputPath, 'server', directoryName);
    const files = (await readdir(directory).catch(() => [])).filter((name) => name.endsWith('.mjs'));
    for (const name of files) {
      const filename = path.join(directory, name);
      let source = await readFile(filename, 'utf8');
      const resolvedModulePath = modulePathResolver.test(source);
      const resolvedCoreHostRealm = sourceCheckoutRealm.test(source);
      const missingImportMetaUrl = /(?:[\w$]+\.)?fileURLToPath\(import\.meta\.url\)/u.test(source);
      const missingImportMetaUrlBase = /new URL\([^\n]+,\s*import\.meta\.url\)/u.test(source);
      if (resolvedCoreHostRealm) source = source.replace(sourceCheckoutRealm, 'const CORE_HOST_REALM = ``;');
      if (resolvedModulePath) {
        const replacement = `function resolveCurrentModulePath() {
  if (typeof import.meta.filename === 'string' && isAbsolute(import.meta.filename)) return import.meta.filename;
  if (typeof import.meta.url === 'string' && import.meta.url.startsWith('file:')) return fileURLToPath(import.meta.url);
  const stackPath = resolveCurrentModulePathFromStack();
  return isAbsolute(stackPath) ? stackPath : join('/', stackPath);
}`;
        source = source.replace(modulePathResolver, replacement);
      }
      if (missingImportMetaUrl) {
        source = source.replace(/([\w$]+\.)?fileURLToPath\(import\.meta\.url\)/gu, (_match, namespace = '') => `(typeof import.meta.url === 'string' ? ${namespace}fileURLToPath(import.meta.url) : '/bundle/${name}')`);
      }
      if (missingImportMetaUrlBase) {
        source = source.replace(/new URL\(([^\n]+),\s*import\.meta\.url\)/gu, (_match, url) => `new URL(${url}, typeof import.meta.url === 'string' ? import.meta.url : 'file:///bundle/${name}')`);
      }
      if (resolvedModulePath || resolvedCoreHostRealm || missingImportMetaUrl || missingImportMetaUrlBase) await writeFile(filename, source);
    }
  }
}

async function configureCloudflareWorkflowWorldOutput(outputPath, config) {
  const adapterRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let workflowWorldWorker;
  try {
    workflowWorldWorker = await resolveAdapterDependencyEntry(adapterRoot, '@hardeynuga/workflow-world/worker');
  } catch {
    throw new Error('Could not resolve @hardeynuga/workflow-world/worker. Reinstall openeve-cloudflare and its dependencies.');
  }
  if (!(await exists(workflowWorldWorker))) {
    throw new Error(`The Cloudflare Workflow World worker entry was not found at ${workflowWorldWorker}. Reinstall openeve-cloudflare and its dependencies.`);
  }
  const workflowWorldEntry = await resolveAdapterDependencyEntry(adapterRoot, '@hardeynuga/workflow-world');
  const workflowWorldSchedules = await resolveAdapterDependencyEntry(adapterRoot, '@hardeynuga/workflow-world/schedules');
  config.alias = {
    ...(config.alias ?? {}),
    '@hardeynuga/workflow-world': workflowWorldEntry,
    '@hardeynuga/workflow-world/worker': workflowWorldWorker,
    '@hardeynuga/workflow-world/schedules': workflowWorldSchedules,
  };
  await injectWorkflowWorldSelection(outputPath);
  await patchEveBundledModulePathResolution(outputPath);
  await configureQuickJsWorkflowExecutor(outputPath, adapterRoot);

  const workerEntry = path.join(outputPath, 'server', 'openeve-worker.mjs');
  const exportLine = "export { QueueConsumer, QueueShard, RunStreams, Runner, WorldStore } from '@hardeynuga/workflow-world/worker';";
  let workerSource = await readFile(workerEntry, 'utf8');
  if (!workerSource.includes('QueueConsumer, QueueShard')) {
    workerSource += `\n${exportLine}\n`;
    await writeFile(workerEntry, workerSource);
  }
  if (!workerSource.includes("from '@hardeynuga/workflow-world/worker'")) {
    throw new Error('Cloudflare Worker output is missing the Workflow World exports.');
  }

  const classNames = ['WorldStore', 'QueueShard', 'RunStreams', 'Runner'];
  config.durable_objects ??= {};
  config.durable_objects.bindings = [
    ...(config.durable_objects.bindings ?? []).filter(({ name }) => !['WORLD_STORE', 'QUEUE_SHARD', 'RUN_STREAMS', 'RUNNER'].includes(name)),
    { name: 'WORLD_STORE', class_name: 'WorldStore' },
    { name: 'QUEUE_SHARD', class_name: 'QueueShard' },
    { name: 'RUN_STREAMS', class_name: 'RunStreams' },
    { name: 'RUNNER', class_name: 'Runner' },
  ];
  config.migrations ??= [];
  config.migrations = config.migrations.filter(({ tag }) => tag !== 'openeve-workflow-v1');
  config.migrations.push({ tag: 'openeve-workflow-v1', new_sqlite_classes: classNames });

  const bucketPrefix = String(config.name ?? 'openeve-cloudflare').toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 45);
  config.r2_buckets = [
    ...(config.r2_buckets ?? []).filter(({ binding }) => !['DLQ', 'PAYLOADS'].includes(binding)),
    { binding: 'DLQ', bucket_name: `${bucketPrefix}-workflow-dlq` },
    { binding: 'PAYLOADS', bucket_name: `${bucketPrefix}-workflow-payloads` },
  ];
  config.services = [
    ...(config.services ?? []).filter(({ binding }) => binding !== 'CONSUMER'),
    { binding: 'CONSUMER', service: config.name, entrypoint: 'QueueConsumer' },
  ];
  config.vars ??= {};
  config.vars.WORKFLOW_VM = 'quickjs';
  config.vars.WORKFLOW_SPEC_VERSION = '9';
  config.vars.DEPLOYMENT_ID ??= config.name ?? 'openeve-cloudflare';
  const retainedRules = (config.rules ?? []).filter(({ type, globs = [] }) =>
    !(type === 'Text' && globs.includes('**/*.sql'))
    && !(type === 'CompiledWasm' && globs.includes('**/*.wasm')),
  );
  config.rules = [
    ...retainedRules,
    { type: 'Text', globs: ['**/*.sql'], fallthrough: true },
    { type: 'CompiledWasm', globs: ['**/*.wasm'], fallthrough: true },
  ];
  config.no_bundle = false;
}

async function findDynamicScheduleFiles(projectRoot) {
  const scheduleRoot = path.join(projectRoot, 'agent', 'schedules');
  const pending = [scheduleRoot];
  const matches = [];
  while (pending.length) {
    const directory = pending.pop();
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith('.')) pending.push(filename);
      else if (entry.isFile() && /\.(?:[cm]?[jt]sx?)$/u.test(entry.name)) {
        const source = await readFile(filename, 'utf8').catch(() => '');
        if (/\bdefineDynamicSchedules\s*\(/u.test(source)) matches.push(filename);
      }
    }
  }
  return matches.sort();
}

async function chooseDynamicScheduleBackend(files, requestedOverride) {
  if (files.length === 0) return 'none';
  const selected = requestedOverride ?? parsed.options['dynamic-schedules'] ?? process.env.OPENEVE_DYNAMIC_SCHEDULES;
  if (selected === 'cloudflare') return selected;
  if (selected === 'custom') {
    for (const filename of files) {
      const source = await readFile(filename, 'utf8');
      if (!/\bprovider\s*:/u.test(source)) {
        throw new Error(`Dynamic schedule ${filename} needs an explicit provider when using --dynamic-schedules=custom.`);
      }
    }
    return selected;
  }
  if (selected !== undefined) throw new Error(`Unknown dynamic schedule backend "${selected}". Choose cloudflare or custom.`);
  if (!isInteractive()) {
    console.log('Dynamic Eve schedules detected; selecting the Cloudflare Durable Object provider and Cron dispatcher. Pass --dynamic-schedules=custom to use authored providers.');
    return 'cloudflare';
  }
  printChoices('Dynamic Eve schedule collections detected. Choose a runtime provider:', [
    ['1', 'Cloudflare Durable Objects and Cron', 'adapter-managed storage and dispatch'],
    ['2', 'Keep project-authored custom providers'],
  ]);
  const answer = await askVisible('Dynamic schedule backend', '1');
  if (['1', 'cloudflare'].includes(answer.toLowerCase())) return 'cloudflare';
  if (['2', 'custom'].includes(answer.toLowerCase())) return chooseDynamicScheduleBackend(files, 'custom');
  return 'cloudflare';
}

const dynamicScheduleIntervals = {
  minute: { minutes: 1, cron: '* * * * *', label: 'every minute' },
  '30m': { minutes: 30, cron: '*/30 * * * *', label: 'every 30 minutes' },
  hour: { minutes: 60, cron: '0 * * * *', label: 'hourly' },
};

async function chooseDynamicScheduleInterval(dynamicScheduleBackend) {
  const requested = parsed.options['dynamic-schedule-interval'] ?? process.env.OPENEVE_DYNAMIC_SCHEDULE_INTERVAL;
  if (dynamicScheduleBackend !== 'cloudflare') {
    if (requested !== undefined) throw new Error('--dynamic-schedule-interval applies only when --dynamic-schedules=cloudflare is selected.');
    return null;
  }
  if (requested !== undefined) {
    const interval = dynamicScheduleIntervals[requested];
    if (!interval) throw new Error(`Unknown dynamic schedule interval "${requested}". Choose minute, 30m, or hour.`);
    return interval;
  }
  if (!isInteractive()) {
    console.log('Dynamic schedule dispatch defaults to every minute. Pass --dynamic-schedule-interval=30m or =hour to reduce checks.');
    return dynamicScheduleIntervals.minute;
  }
  printChoices('Choose how often Cloudflare checks Eve dynamic schedules:', [
    ['1', 'Every minute', 'one-minute precision; highest polling use'],
    ['2', 'Every 30 minutes', 'up to 30-minute delay; times must align to :00 or :30'],
    ['3', 'Hourly', 'up to one-hour delay; times must align to :00'],
  ]);
  const answer = await askVisible('Dynamic schedule check interval', '1');
  if (['2', '30m'].includes(answer.toLowerCase())) return dynamicScheduleIntervals['30m'];
  if (['3', 'hour', '1h'].includes(answer.toLowerCase())) return dynamicScheduleIntervals.hour;
  return dynamicScheduleIntervals.minute;
}

async function generateDynamicScheduleDispatcher(projectRoot, files, interval) {
  if (files.length === 0) return null;
  const scheduleRoot = path.join(projectRoot, 'agent', 'schedules');
  const generatedFile = path.join(scheduleRoot, 'openeve-cloudflare-dispatcher.ts');
  if (await exists(generatedFile)) {
    throw new Error(`${generatedFile} already exists. Rename it before asking the CLI to generate its Cloudflare dynamic schedule dispatcher.`);
  }
  const imports = files.map((filename, index) => {
    const relative = path.relative(scheduleRoot, filename).replace(/\.(?:[cm]?[jt]sx?)$/u, '').split(path.sep).join('/');
    return `import dynamicCollection${index} from ${JSON.stringify(relative.startsWith('.') ? relative : `./${relative}`)};`;
  });
  const dispatches = files.map((_, index) => `await dispatchDueCloudflareSchedules(await schedules(dynamicCollection${index}));`);
  const source = [
    '// Temporary Cloudflare dispatcher generated by openeve-cloudflare during the Eve build.',
    'import { defineSchedule, schedules } from "eve/schedules";',
    'import { dispatchDueCloudflareSchedules } from "@hardeynuga/workflow-world/schedules";',
    ...imports,
    '',
    'export default defineSchedule({',
    `  cron: ${JSON.stringify(interval.cron)},`,
    '  async run() {',
    ...dispatches.map((line) => `    ${line}`),
    '  },',
    '});',
    '',
  ].join('\n');
  await writeFile(generatedFile, source);
  return generatedFile;
}

async function configureCloudflareDynamicSchedulesOutput(outputPath, intervalMinutes) {
  const libraryPath = path.join(outputPath, 'server', '_libs');
  const files = (await readdir(libraryPath)).filter((name) => name.endsWith('.mjs'));
  const defaultProvider = /provider:\s*e\.provider\s*\?\?\s*vercelScheduleProvider\(\)/u;
  for (const name of files) {
    const filename = path.join(libraryPath, name);
    const source = await readFile(filename, 'utf8');
    if (!defaultProvider.test(source)) continue;
    const patched = source.replace(defaultProvider, `provider: e.provider ?? cloudflareScheduleProvider({ pollIntervalMinutes: ${intervalMinutes} })`);
    await writeFile(filename, `import { cloudflareScheduleProvider } from "@hardeynuga/workflow-world/schedules";\n${patched}`);
    return;
  }
  throw new Error(`Eve's bundled dynamic schedule default provider was not found under ${libraryPath}; this Eve version is not supported by the automatic Cloudflare schedule adapter.`);
}

async function findPnpmPackage(storePath, packagePrefix) {
  const entries = await readdir(storePath).catch(() => []);
  const directory = entries.find((name) => name.startsWith(packagePrefix));
  if (!directory) return null;
  return path.join(storePath, directory, 'node_modules');
}

async function configureQuickJsWorkflowExecutor(outputPath, adapterRoot) {
  const projectRoot = root;
  const evePackagePath = path.join(projectRoot, 'node_modules', 'eve', 'package.json');
  const evePackage = JSON.parse(await readFile(evePackagePath, 'utf8'));
  const coreVersion = evePackage.dependencies?.['@workflow/core']
    ?? evePackage.peerDependencies?.['@workflow/core']
    ?? evePackage.devDependencies?.['@workflow/core'];
  if (!coreVersion) throw new Error('Could not determine Eve\'s @workflow/core version for QuickJS compatibility.');

  const stores = [path.join(projectRoot, 'node_modules', '.pnpm'), path.join(adapterRoot, 'node_modules', '.pnpm')];
  let coreRoot;
  for (const store of stores) {
    const packageModules = await findPnpmPackage(store, `@workflow+core@${coreVersion}_`);
    if (packageModules && await exists(path.join(packageModules, '@workflow', 'core', 'dist', 'runtime', 'spec9', 'quickjs-entrypoint.js'))) {
      coreRoot = path.join(packageModules, '@workflow', 'core');
      break;
    }
  }
  if (!coreRoot) throw new Error(`Could not find @workflow/core ${coreVersion} QuickJS runtime in the pnpm store.`);

  const quickjsAssetsPath = path.join(coreRoot, 'dist', 'runtime', 'quickjs-assets.generated.js');
  const assetsSource = await readFile(quickjsAssetsPath, 'utf8');
  const wasiVersion = assetsSource.match(/quickjsWasiVersion\s*=\s*["']([^"']+)["']/)?.[1];
  if (!wasiVersion) throw new Error('Could not determine the QuickJS WASI asset version.');
  const digestSource = assetsSource.match(/export const quickjsAssetDigests\s*=\s*(\{[\s\S]*?\});/)?.[1];
  if (!digestSource) throw new Error('Could not read QuickJS asset digests from the installed Workflow Core package.');
  let quickjsAssetDigests;
  try {
    quickjsAssetDigests = JSON.parse(digestSource);
  } catch {
    throw new Error('The installed Workflow Core package has invalid QuickJS asset digests.');
  }
  let quickjsWasiRoot;
  for (const store of stores) {
    const packageModules = await findPnpmPackage(store, `quickjs-wasi@${wasiVersion}`);
    if (packageModules && await exists(path.join(packageModules, 'quickjs-wasi', 'quickjs.wasm'))) {
      quickjsWasiRoot = path.join(packageModules, 'quickjs-wasi');
      break;
    }
  }
  if (!quickjsWasiRoot) throw new Error(`Could not find quickjs-wasi ${wasiVersion} assets in the pnpm store.`);

  const quickjsOutput = path.join(outputPath, 'server', '_libs');
  await mkdir(quickjsOutput, { recursive: true });
  const assetsTemplate = await readFile(path.join(adapterRoot, 'src', 'runtime', 'quickjs-assets-worker.js'), 'utf8');
  const assetsAlias = path.join(quickjsOutput, 'quickjs-assets.generated.js');
  await writeFile(assetsAlias, assetsTemplate
    .replace('__QUICKJS_WASI_VERSION__', wasiVersion)
    .replace('__QUICKJS_ASSET_DIGESTS__', JSON.stringify(quickjsAssetDigests)));
  const wasmFiles = [
    ['quickjs.wasm', 'quickjsWasm.wasm'],
    ['extensions/encoding/encoding.so', 'encodingSo.wasm'],
    ['extensions/headers/headers.so', 'headersSo.wasm'],
    ['extensions/url/url.so', 'urlSo.wasm'],
    ['extensions/structured-clone/structured-clone.so', 'structuredCloneSo.wasm'],
  ];
  for (const [source, target] of wasmFiles) {
    const sourcePath = path.join(quickjsWasiRoot, source);
    if (!(await exists(sourcePath))) throw new Error(`Missing QuickJS WebAssembly asset: ${sourcePath}`);
    await copyFile(sourcePath, path.join(quickjsOutput, target));
  }

  const stubRoot = path.join(adapterRoot, 'src', 'runtime', 'quickjs-stubs');
  const entrypoint = path.join(coreRoot, 'dist', 'runtime', 'spec9', 'quickjs-entrypoint.js');
  const bundlePath = path.join(quickjsOutput, 'quickjs-entrypoint.mjs');
  await buildBundle({
    entryPoints: [entrypoint],
    outfile: bundlePath,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    plugins: [{
      name: 'openeve-cloudflare-quickjs',
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => {
          if (args.path === './quickjs-assets.generated.js') return { path: assetsAlias };
          if (args.path === '@workflow/world-local' || args.path === '@workflow/world-vercel') return { path: path.join(stubRoot, 'world.js') };
          if (args.path === '@workflow/world-vercel/run-id') return { path: path.join(stubRoot, 'run-id.js') };
          if (args.path === '@vercel/functions') return { path: path.join(stubRoot, 'vercel-functions.js') };
          if (args.path.endsWith('.wasm')) return { path: args.path, external: true };
          return undefined;
        });
      },
    }],
    logLevel: 'silent',
  });

  let quickJsSource = await readFile(bundlePath, 'utf8');
  const staticWasmReplacements = [
    ['module = await WebAssembly.compile(descriptor.wasm);', 'module = descriptor.wasm;'],
    ['return WebAssembly.compile(wasmInput);', 'return Promise.resolve(wasmInput);'],
    ['return WebAssemblyGlobal.compile(quickjsWasm2);', 'return Promise.resolve(quickjsWasm2);'],
    ['return WebAssemblyGlobal.compile(ext.wasm);', 'return Promise.resolve(ext.wasm);'],
    ['WebAssemblyGlobal.compile(quickjsWasm2)', 'Promise.resolve(quickjsWasm2)'],
    ['WebAssemblyGlobal.compile(ext.wasm)', 'Promise.resolve(ext.wasm)'],
  ];
  let staticWasmPatchCount = 0;
  for (const [before, after] of staticWasmReplacements) {
    const count = quickJsSource.split(before).length - 1;
    if (count) {
      quickJsSource = quickJsSource.split(before).join(after);
      staticWasmPatchCount += count;
    }
  }
  if (staticWasmPatchCount === 0) throw new Error('Could not find the QuickJS WASM compilation hooks to adapt for Cloudflare Workers.');
  await writeFile(bundlePath, quickJsSource);

  const quickJsLibs = (await readdir(quickjsOutput)).filter((name) => name.endsWith('.mjs'));
  let quickJsStub;
  for (const name of quickJsLibs) {
    const candidate = path.join(quickjsOutput, name);
    const source = await readFile(candidate, 'utf8');
    if (source.includes('Unsupported in eve: QuickJS workflow VM')) {
      quickJsStub = candidate;
      break;
    }
  }
  if (!quickJsStub) throw new Error(`Could not find Eve's unsupported QuickJS stub in ${quickjsOutput}.`);
  const stubName = path.basename(quickJsStub);
  const escapedStubName = stubName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const stubImports = new Map();
  for (const name of quickJsLibs) {
    if (name === stubName) continue;
    const source = await readFile(path.join(quickjsOutput, name), 'utf8');
    const pattern = new RegExp(`(?:import|export)\\s*\\{([^}]+)\\}\\s*from\\s*["']\\./${escapedStubName}["']`, 'gu');
    for (const statement of source.matchAll(pattern)) {
      for (const specifier of statement[1].split(',')) {
        const [importedName, localName = importedName] = specifier.trim().split(/\s+as\s+/u);
        if (/^[$\w]+$/u.test(importedName) && /^[$\w]+$/u.test(localName)) stubImports.set(importedName, localName);
      }
    }
  }
  if (!stubImports.size) throw new Error(`Could not find Eve's QuickJS stub exports referenced by generated modules in ${quickjsOutput}.`);
  const shimExports = [...stubImports].map(([importedName, localName]) => `${localName} as ${importedName}`).join(', ');
  await writeFile(quickJsStub, `export { ${shimExports} } from './quickjs-entrypoint.mjs';\n`);
}

async function doctor() {
  const manifestPath = path.join(root, 'package.json');
  if (!(await exists(manifestPath))) {
    console.error(`No package.json found in ${root}`);
    process.exitCode = 1;
    return;
  }

  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const dependencies = {
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.optionalDependencies,
  };
  const hasEve = Object.hasOwn(dependencies, 'eve');
  const hasAgentDirectory = await isDirectory(path.join(root, 'agent'));
  const hasFlatAgent = await exists(path.join(root, 'agent.ts'));
  const hasBuiltOutput = await isDirectory(path.join(root, '.output'));

  console.log(`eve Cloudflare adapter: project check\n${root}\n`);
  console.log(`${hasEve ? '[x]' : '[ ]'} eve dependency in package.json`);
  console.log(`${hasAgentDirectory || hasFlatAgent ? '[x]' : '[ ]'} agent source layout detected`);
  console.log(`${hasBuiltOutput ? '[x]' : '[ ]'} .output/ Nitro build output ${hasBuiltOutput ? 'found' : 'not found (run openeve build first)'}`);

  if (!hasEve) {
    console.error('\nAdd eve to this project before using the adapter.');
    process.exitCode = 1;
    return;
  }

  console.log('\nThe doctor command only inspects the eve project.');
}

async function build() {
  const manifestPath = path.join(root, 'package.json');
  if (!(await exists(manifestPath))) {
    console.error(`No package.json found in ${root}`);
    process.exitCode = 1;
    return;
  }

  const bold = (value) => isInteractive() ? `\u001b[1m${value}\u001b[0m` : value;
  const accent = (value) => isInteractive() ? `\u001b[36m${value}\u001b[0m` : value;
  console.log(`${bold('OpenEve Cloudflare')} ${accent('›')} build setup\n${root}\n`);
  const sandboxBackend = await chooseSandbox(root, parsed.positionals);
  const dynamicScheduleFiles = await findDynamicScheduleFiles(root);
  const dynamicScheduleBackend = await chooseDynamicScheduleBackend(dynamicScheduleFiles);
  const dynamicScheduleInterval = await chooseDynamicScheduleInterval(dynamicScheduleBackend);
  const env = await ensureEnvironment(root, sandboxBackend);
  const postgresBackend = await choosePostgresBackend(root, env);
  const sandboxFile = path.join(root, 'agent', 'sandbox.ts');
  const generatedSandbox = await exists(sandboxFile) && (await readFile(sandboxFile, 'utf8')).includes('Generated by openeve-cloudflare');
  if (generatedSandbox && sandboxBackend === 'none') await clearGeneratedSandbox(root);
  if (sandboxBackend === 'cloudflare' && !(await prepareCloudflareSandboxSource(root))) {
    process.exitCode = 1;
    return;
  }
  if (sandboxBackend === 'sandscale' && !(await prepareSandscaleSandboxSource(root))) {
    process.exitCode = 1;
    return;
  }
  if (sandboxBackend === 'vercel' && !(await prepareVercelSandboxSource(root))) {
    process.exitCode = 1;
    return;
  }

  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const inputName = chooseWorkerName(root, manifest);
  console.log(`Worker name: ${inputName}`);
  const skipSandboxPrewarm = parsed.options['skip-sandbox-prewarm'] === true
    || sandboxBackend === 'none'
    || await isContainerEnvironment();
  if (skipSandboxPrewarm) {
    console.log(sandboxBackend === 'none'
      ? 'No sandbox backend selected; skipping Eve sandbox template preparation.'
      : 'Container build detected; skipping Eve sandbox template preparation.');
    env.OPENEVE_SKIP_SANDBOX_PREWARM = '1';
  }
  const buildEnvironment = { ...env, NITRO_PRESET: 'cloudflare_module' };
  let exitCode;
  let generatedDispatcher = null;
  try {
    if (dynamicScheduleBackend === 'cloudflare') {
      generatedDispatcher = await generateDynamicScheduleDispatcher(root, dynamicScheduleFiles, dynamicScheduleInterval);
    }
    exitCode = await runEveBuild(root, buildEnvironment).catch((error) => {
      console.error(error.message);
      return 1;
    });
  } finally {
    if (generatedDispatcher) await rm(generatedDispatcher, { force: true });
  }

  if (exitCode !== 0) {
    process.exitCode = exitCode;
    return;
  }

  const outputPath = path.join(root, '.output');
  const wranglerPath = path.join(outputPath, 'server', 'wrangler.json');
  if (!(await exists(wranglerPath))) {
    console.error(`eve build finished but did not generate ${wranglerPath}`);
    process.exitCode = 1;
    return;
  }

  const config = JSON.parse(await readFile(wranglerPath, 'utf8'));
  const logsSampleRate = observabilitySampleRate('log-sample-rate', 'OPENEVE_LOG_SAMPLE_RATE', config.observability?.logs?.head_sampling_rate ?? 0.1);
  const tracesSampleRate = observabilitySampleRate('trace-sample-rate', 'OPENEVE_TRACE_SAMPLE_RATE', config.observability?.traces?.head_sampling_rate ?? 0.05);
  configurePostgresBinding(config, postgresBackend);
  const workerEntryPath = path.join(outputPath, 'server', 'openeve-worker.mjs');
  await copyFile(path.join(adapterRoot, 'src', 'runtime', 'worker-entry.mjs'), workerEntryPath);
  config.main = 'openeve-worker.mjs';
  config.compatibility_date ??= '2026-12-14';
  config.compatibility_flags = [...new Set([...(config.compatibility_flags ?? []), 'nodejs_compat', 'fetch_redirect_error'])];
  config.name = inputName;
  config.observability = {
    ...(config.observability ?? {}),
    enabled: true,
    logs: {
      ...(config.observability?.logs ?? {}),
      enabled: true,
      invocation_logs: true,
      head_sampling_rate: logsSampleRate,
      persist: true,
    },
    traces: {
      ...(config.observability?.traces ?? {}),
      enabled: true,
      head_sampling_rate: tracesSampleRate,
      persist: true,
    },
  };
  config.durable_objects ??= {};
  config.durable_objects.bindings = (config.durable_objects.bindings ?? []).filter(({ name }) => name !== 'WORKFLOW_WORLD');
  config.migrations = (config.migrations ?? []).filter(({ tag }) => tag !== 'openeve-v1');
  if (dynamicScheduleBackend === 'cloudflare') {
    config.durable_objects.bindings.push({ name: 'WORKFLOW_WORLD', class_name: 'WorkflowWorldDO' });
    config.migrations.push({ tag: 'openeve-v1', new_sqlite_classes: ['WorkflowWorldDO'] });
  }
  if (sandboxBackend === 'cloudflare') {
    await configureCloudflareSandboxOutput(root, outputPath, config);
  } else if (sandboxBackend === 'none') {
    await configureNoSandboxOutput(outputPath);
  }
  if (dynamicScheduleBackend === 'cloudflare') {
    await configureCloudflareDynamicSchedulesOutput(outputPath, dynamicScheduleInterval.minutes);
  }
  await configureCloudflareWorkflowWorldOutput(outputPath, config);
  await patchWorkerOnlyDynamicRequire(outputPath);
  if (Array.isArray(config.triggers?.crons)) {
    config.triggers.crons = [...new Set(config.triggers.crons)];
  }
  await writeFile(wranglerPath, `${JSON.stringify(config, null, 2)}\n`);

  const d1Bindings = config.d1_databases ?? [];
  console.log(`\nCloudflare Worker output: ${outputPath}`);
  console.log(`Cloudflare Worker name: ${config.name}`);
  console.log(`Wrangler config: ${wranglerPath}`);
  console.log('Cloudflare Workflow World: Durable Objects, R2 payloads and dead letters; workflow recovery uses Durable Object alarms.');
  console.log(`Observability sampling: logs ${logsSampleRate * 100}%, traces ${tracesSampleRate * 100}%. Override with --log-sample-rate and --trace-sample-rate.`);
  console.log(`Sandbox backend: ${sandboxBackend}`);
  if (dynamicScheduleBackend !== 'none') console.log(`Dynamic schedules: ${dynamicScheduleBackend === 'cloudflare' ? `Cloudflare Durable Objects; dispatcher ${dynamicScheduleInterval.label}` : 'project-authored custom provider'}`);
  if (d1Bindings.length > 0) {
    console.log(`D1 bindings: ${d1Bindings.map(({ binding }) => binding).join(', ')}`);
  }
}

function configurePostgresBinding(config, postgresBackend) {
  if (postgresBackend.mode === 'hyperdrive') {
    config.hyperdrive = [
      ...(config.hyperdrive ?? []).filter(({ binding }) => binding !== 'HYPERDRIVE'),
      { binding: 'HYPERDRIVE', id: postgresBackend.hyperdriveId },
    ];
    return;
  }
  if (postgresBackend.mode === 'direct') {
    config.hyperdrive = (config.hyperdrive ?? []).filter(({ binding }) => binding !== 'HYPERDRIVE');
    if (config.hyperdrive.length === 0) delete config.hyperdrive;
  }
}

async function patchWorkerOnlyDynamicRequire(outputPath) {
  const libraryPath = path.join(outputPath, 'server', '_libs');
  const files = (await readdir(libraryPath)).filter((name) => name.endsWith('.mjs'));
  const dynamicRequire = 'var mod = eval(`quire`.replace(/^/, `re`))(moduleName);';
  for (const name of files) {
    const filename = path.join(libraryPath, name);
    const source = await readFile(filename, 'utf8');
    if (!source.includes(dynamicRequire)) continue;
    await writeFile(filename, source.replaceAll(dynamicRequire, 'var mod = null;'));
  }
}

async function configureNoSandboxOutput(outputPath) {
  const libraryPath = path.join(outputPath, 'server', '_libs');
  const files = (await readdir(libraryPath)).filter((name) => name.endsWith('.mjs'));
  const optionalJustBashImport = 'importModule: async () => await import(`just-bash`),';
  for (const name of files) {
    const filename = path.join(libraryPath, name);
    const source = await readFile(filename, 'utf8');
    if (!source.includes(optionalJustBashImport)) continue;
    await writeFile(filename, source.replace(optionalJustBashImport, 'importModule: async () => { throw new Error("This Eve project was built without a sandbox backend."); },'));
  }
}

function chooseWorkerName(projectRoot, manifest) {
  return inferWorkerName(projectRoot, manifest, {});
}

async function start() {
  const generatedConfig = path.join(root, '.output', 'server', 'wrangler.json');
  if (!(await exists(generatedConfig))) {
    console.error(`No Cloudflare build found at ${generatedConfig}. Run openeve build first.`);
    process.exitCode = 1;
    return;
  }
  const projectEnv = await projectEnvironment(root);
  const agentEnvironment = await findAgentEnvironmentReferences(root);
  const names = new Set(agentEnvironment.names);
  if (agentEnvironment.usesGatewayModel) names.add('AI_GATEWAY_API_KEY');
  names.add('CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE');
  const sandboxFile = path.join(root, 'agent', 'sandbox.ts');
  const sandboxSource = await readFile(sandboxFile, 'utf8').catch(() => '');
  if (sandboxSource.includes('VercelSandbox')) {
    for (const name of ['VERCEL_OIDC_TOKEN', 'VERCEL_TOKEN', 'VERCEL_TEAM_ID', 'VERCEL_PROJECT_ID']) names.add(name);
  }
  const env = {};
  for (const name of names) {
    const value = process.env[name] ?? projectEnv[name];
    if (value !== undefined && value !== '') env[name] = value;
  }
  if (Object.keys(env).length) await writeFile(path.join(path.dirname(generatedConfig), '.dev.vars'), formatEnvFile(env), { mode: 0o600 });
  const adapterRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let wranglerConfig = path.join(path.dirname(generatedConfig), 'wrangler.local.json');
  const localConfig = JSON.parse(await readFile(generatedConfig, 'utf8'));
  const port = Number(parsed.options.port ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid local port: ${parsed.options.port}`);
  localConfig.vars ??= {};
  localConfig.vars.PORT = String(port);
  localConfig.dev = { ...(localConfig.dev ?? {}), port };
  if (!env.DATABASE_URL && Array.isArray(localConfig.hyperdrive)) {
    const hasLocalUrl = localConfig.hyperdrive.some((binding) => binding.localConnectionString || binding.remote === true);
    if (!hasLocalUrl) {
      delete localConfig.hyperdrive;
      console.warn('DATABASE_URL is not set; local Hyperdrive bindings are disabled. Add DATABASE_URL to .env.local to test PostgreSQL.');
    }
  }
  if (process.platform === 'win32') {
    if (localConfig.containers?.length) {
      // Wrangler cannot run local containers on Windows; keep the deployed config intact.
      localConfig.dev.enable_containers = false;
      console.warn('Local Wrangler run skips Cloudflare Sandbox containers on Windows. Use WSL with Docker to exercise Cloudflare Container sandbox tools.');
    }
  }
  await writeFile(wranglerConfig, `${JSON.stringify(localConfig, null, 2)}\n`);
  const wranglerEnv = { ...process.env, ...env };
  if (env.DATABASE_URL && !wranglerEnv.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE) {
    wranglerEnv.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = env.DATABASE_URL;
  }
  const requestedDelay = parsed.options['schedule-delay'];
  if (requestedDelay !== undefined) {
    const delayMinutes = Number(requestedDelay);
    if (!Number.isInteger(delayMinutes) || delayMinutes < 1 || delayMinutes > 1440) {
      throw new Error('--schedule-delay must be a whole number from 1 through 1440 minutes.');
    }
    const scheduleCron = String(parsed.options.cron ?? localConfig.triggers?.crons?.[0] ?? '');
    if (!scheduleCron) {
      throw new Error('This project has no static or dynamic Eve schedules to trigger. Add a schedule, or pass --cron explicitly for a manual local event.');
    }
    console.log(`Local schedule smoke test for "${scheduleCron}" will fire ${delayMinutes} minute(s) after Wrangler becomes ready.`);
    void triggerLocalScheduleWhenReady(`http://localhost:${port}`, delayMinutes, scheduleCron);
  }
  process.exitCode = await runWrangler(adapterRoot, ['dev', '--config', wranglerConfig, '--local', '--test-scheduled'], { cwd: root, env: wranglerEnv });
}

async function triggerLocalScheduleWhenReady(baseUrl, delayMinutes, cron) {
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    try {
      const health = await fetch(`${baseUrl}/__openeve/health`, { signal: AbortSignal.timeout(1500) });
      if (health.ok) {
        await new Promise((resolve) => setTimeout(resolve, delayMinutes * 60_000));
        const query = encodeURIComponent(cron).replaceAll('%20', '+');
        const response = await fetch(`${baseUrl}/cdn-cgi/local/scheduled?cron=${query}`);
        console.log(`Local scheduled event triggered (HTTP ${response.status}). Check Wrangler output for the schedule run.`);
        return;
      }
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  console.error('Local schedule smoke test was not triggered: Wrangler did not become ready within 10 minutes.');
}

async function scheduleTest() {
  const port = Number(parsed.options.port ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid local port: ${parsed.options.port}`);
  const outputConfig = path.join(root, '.output', 'server', 'wrangler.json');
  const generated = JSON.parse(await readFile(outputConfig, 'utf8').catch(() => '{}'));
  const cron = String(parsed.options.cron ?? generated.triggers?.crons?.[0] ?? '');
  if (!cron) {
    throw new Error('This build has no static or dynamic Eve Cron triggers. Add a schedule, rebuild, or pass --cron explicitly for a manual local event.');
  }
  const query = encodeURIComponent(cron).replaceAll('%20', '+');
  const response = await fetch(`http://localhost:${port}/cdn-cgi/local/scheduled?cron=${query}`);
  const body = await response.text();
  console.log(`Scheduled event returned HTTP ${response.status}${body ? `\n${body}` : ''}`);
  if (!response.ok) process.exitCode = 1;
}

async function deploy() {
  const config = path.join(root, '.output', 'server', 'wrangler.json');
  if (!(await exists(config))) throw new Error(`No Cloudflare build found at ${config}. Run openeve build first.`);
  const adapterRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const args = ['deploy', '--config', config];
  if (parsed.options.profile) args.push('--env', String(parsed.options.profile));
  if (parsed.options['dry-run']) args.push('--dry-run');
  const secrets = await chooseDeploymentSecrets(root);
  let secretsFile;
  try {
    if (!parsed.options['dry-run']) await ensureGeneratedR2Buckets(adapterRoot, config);
    if (Object.keys(secrets).length > 0) {
      secretsFile = path.join(path.dirname(config), `.openeve-secrets-${process.pid}.json`);
      await writeFile(secretsFile, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
      await chmod(secretsFile, 0o600).catch(() => {});
      args.push('--secrets-file', secretsFile);
      console.log(`Uploading Worker secrets: ${Object.keys(secrets).sort().join(', ')}`);
    } else {
      console.log('No new secrets selected; existing Worker secrets will be preserved.');
    }
    process.exitCode = await runWrangler(adapterRoot, args, { cwd: root });
  } finally {
    if (secretsFile) await rm(secretsFile, { force: true });
  }
}

async function ensureGeneratedR2Buckets(adapterRoot, configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const requiredNames = [...new Set((config.r2_buckets ?? []).map(({ bucket_name }) => bucket_name).filter(Boolean))];
  if (requiredNames.length === 0) return;
  const wrangler = await resolveAdapterDependencyEntry(adapterRoot, 'wrangler/bin/wrangler.js');
  const options = { cwd: root, env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' } };
  const listed = await runCommandCapture(process.execPath, [wrangler, 'r2', 'bucket', 'list'], options);
  if (listed.code !== 0) throw new Error('Could not list Cloudflare R2 buckets required for this Worker. Check Cloudflare login and R2 permissions.');
  const existing = new Set([...listed.stdout.matchAll(/^name:\s+([a-z0-9-]+)\s*$/gimu)].map((match) => match[1]));
  for (const name of requiredNames) {
    if (existing.has(name)) continue;
    const created = await runCommandCapture(process.execPath, [wrangler, 'r2', 'bucket', 'create', name], options);
    if (created.code !== 0) throw new Error(`Could not create required R2 bucket "${name}" (Wrangler exited ${created.code}).`);
    console.log(`Created required R2 bucket: ${name}`);
  }
}

async function chooseDeploymentSecrets(projectRoot) {
  const references = await findAgentEnvironmentReferences(projectRoot);
  const requiredNames = new Set(references.names);
  if (references.usesGatewayModel) requiredNames.add('AI_GATEWAY_API_KEY');
  const explicitlyIncluded = String(parsed.options['include-secrets'] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  for (const name of explicitlyIncluded) {
    if (!/^[A-Z_][A-Z0-9_]*$/u.test(name)) throw new Error(`Invalid secret name "${name}" in --include-secrets.`);
    requiredNames.add(name);
  }
  const metadata = JSON.parse(await readFile(path.join(projectRoot, '.openeve-cloudflare.json'), 'utf8').catch(() => '{}'));
  if (metadata.postgres?.mode === 'hyperdrive') {
    for (const name of [...requiredNames]) {
      if (/^(?:DATABASE_URL|POSTGRES_URL|POSTGRESQL_URL|PG_URL|DB_URL)$/u.test(name)) requiredNames.delete(name);
    }
  }
  if (requiredNames.size === 0) return {};

  let source = parsed.options['secrets-file'] ? 'file' : parsed.options.secrets;
  if (source === undefined && isInteractive()) {
    console.log('Choose how to provide secrets for this Worker deployment:');
    console.log('  1. Read referenced values from .env.local');
    console.log('  2. Read referenced values from another .env or JSON secrets file');
    console.log('  3. Enter values individually (input is hidden)');
    console.log('  4. Keep existing Worker secrets; add no new values');
    const answer = await askVisible('Deployment secrets source', '1');
    source = ({ '1': 'env', '2': 'file', '3': 'prompt', '4': 'skip' })[answer] ?? answer;
  }
  if (source === undefined) {
    if (parsed.options['secrets-file']) source = 'file';
    else if (parsed.options.yes === true || parsed.options['non-interactive'] === true) {
      throw new Error('Choose a deployment secret source: --secrets=env|prompt|skip or --secrets-file=<path>.');
    } else {
      source = 'env';
    }
  }
  if (!['env', 'file', 'prompt', 'skip'].includes(source)) {
    throw new Error(`Unknown deployment secrets source "${source}". Choose env, file, prompt, or skip.`);
  }
  if (source === 'skip') return {};

  let supplied = {};
  if (source === 'env') {
    supplied = await projectEnvironment(projectRoot);
  } else if (source === 'file') {
    const requestedPath = parsed.options['secrets-file'] ?? (isInteractive() ? await askVisible('Secrets file path') : '');
    if (!requestedPath) throw new Error('Pass --secrets-file=<path> or choose a secrets file in the deploy prompt.');
    const secretPath = path.resolve(projectRoot, requestedPath);
    const content = await readFile(secretPath, 'utf8');
    supplied = secretPath.toLowerCase().endsWith('.json') ? JSON.parse(content) : parseDotEnv(content);
    if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) throw new Error('Secrets file must contain an object of string values or KEY=VALUE entries.');
  }

  const selected = {};
  for (const name of [...requiredNames].sort()) {
    let value = source === 'prompt' ? '' : supplied[name];
    if (!value && source === 'prompt' && isInteractive()) value = await askSecret(`Worker secret ${name}`);
    if (typeof value === 'string' && value.length > 0) selected[name] = value;
  }

  const requiredModelSecret = references.usesGatewayModel ? 'AI_GATEWAY_API_KEY' : null;
  if (requiredModelSecret && !selected[requiredModelSecret]) {
    throw new Error(`${requiredModelSecret} is required for this project. Add it to .env.local, the secrets file, or enter it when prompted.`);
  }
  const missing = [...requiredNames].filter((name) => !selected[name]);
  if (missing.length > 0) console.warn(`No deployment value supplied for: ${missing.join(', ')}. Add these Worker secrets before using features that need them.`);
  return selected;
}

async function promptCheck() {
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'runtime', 'acp-prompt.mjs');
  const prompt = parsed.options.prompt ?? 'What can you help with?';
  const args = [script, root, ...(parsed.options.url ? ['--url', parsed.options.url] : []), '--prompt', prompt];
  process.exitCode = await runCommand(process.execPath, args, { cwd: root });
}

function help() {
  console.log(`openeve-cloudflare ${command === 'help' ? '' : `(${command})`}

Usage:
  openeve doctor [eve-project-path]
  openeve build [eve-project-path] [--sandbox=none|cloudflare|sandscale|vercel] [--env-file <path>] [--dynamic-schedules=cloudflare|custom] [--dynamic-schedule-interval=minute|30m|hour] [--log-sample-rate=0..1] [--trace-sample-rate=0..1] [--postgres=hyperdrive|direct]
  openeve start [eve-project-path] [--port <port>] [--schedule-delay <minutes>]
  openeve schedule-test [eve-project-path] [--cron <expression>] [--port <port>]
  openeve deploy [eve-project-path] [--secrets-file <path>] [--secrets=env|prompt|skip] [--include-secrets <NAME,...>] [--dry-run]
  openeve prompt-check [eve-project-path] [--url <worker-url>] [--prompt <text>]

The build command loads .env and .env.local, then runs eve's Nitro build with the Cloudflare module preset. Environment names referenced by Eve source are detected; existing values are used silently and missing values are requested securely. Use --env-file to load an alternate .env or JSON file. The CLI only asks about sandbox configuration when agent/sandbox.ts or agent/sandbox/sandbox.ts exists, or when --sandbox is explicitly selected. SandScale selection requests SANDSCALE_API_KEY when missing; Vercel Sandbox requests either VERCEL_TOKEN or VERCEL_OIDC_TOKEN when neither is configured. PostgreSQL projects choose a project-owned Hyperdrive config or a direct URL secret. Dynamic schedule collections are detected under agent/schedules; choose Cloudflare Durable Objects and a dispatch interval in the prompts or pass --dynamic-schedules=cloudflare --dynamic-schedule-interval=minute|30m|hour. Coarser intervals require schedule times aligned to that interval. Worker logs and traces remain enabled with Free-plan-friendly defaults of 10% and 5%; set --log-sample-rate=1 --trace-sample-rate=1 to capture every invocation. Deploy can upload referenced secrets from .env.local, a secrets file, or hidden per-value prompts; use --include-secrets for explicitly requested values not referenced by source.
Use openeve start to run that Cloudflare output in local Wrangler.`);
}

if (command === 'doctor') await doctor();
else if (command === 'build') await build();
else if (command === 'start') await start();
else if (command === 'schedule-test') await scheduleTest();
else if (command === 'deploy') await deploy();
else if (command === 'prompt-check') await promptCheck();
else help();
