import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import spawn from 'cross-spawn';

export async function runCommand(command, args, options = {}) {
  const { input, ...spawnOptions } = options;
  const child = spawn(command, args, { stdio: input === undefined ? 'inherit' : ['pipe', 'inherit', 'inherit'], ...spawnOptions });
  if (input !== undefined) child.stdin.end(input);
  return await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => signal ? reject(new Error(`${command} stopped by ${signal}`)) : resolve(code ?? 1));
  });
}

export async function runCommandCapture(command, args, options = {}) {
  const { input, ...spawnOptions } = options;
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], ...spawnOptions });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => stdout += chunk);
  child.stderr.setEncoding('utf8').on('data', (chunk) => stderr += chunk);
  if (input !== undefined) child.stdin.end(input);
  return await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => signal
      ? reject(new Error(`${command} stopped by ${signal}`))
      : resolve({ code: code ?? 1, stdout, stderr }));
  });
}

export async function detectPackageManager(projectRoot) {
  const manifest = await readFile(path.join(projectRoot, 'package.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  const declared = manifest.packageManager?.split('@')[0];
  if (['pnpm', 'npm', 'yarn', 'bun'].includes(declared)) return declared;
  for (const [filename, manager] of [
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lockb', 'bun'],
    ['bun.lock', 'bun'],
    ['package-lock.json', 'npm'],
  ]) {
    try {
      await access(path.join(projectRoot, filename));
      return manager;
    } catch {}
  }
  const userAgent = process.env.npm_config_user_agent ?? '';
  const fromAgent = userAgent.match(/^(pnpm|npm|yarn|bun)\//)?.[1];
  return fromAgent ?? 'npm';
}

export async function isContainerEnvironment() {
  if (process.env.container || process.env.DOCKER_CONTAINER || process.env.KUBERNETES_SERVICE_HOST) return true;
  if (process.platform === 'linux') {
    for (const filename of ['/.dockerenv', '/run/.containerenv']) {
      try {
        await access(filename);
        return true;
      } catch {}
    }
    const cgroup = await readFile('/proc/1/cgroup', 'utf8').catch(() => '');
    return /docker|containerd|kubepods|podman|lxc/i.test(cgroup);
  }
  return false;
}

export async function addDependency(projectRoot, specifier) {
  const manager = await detectPackageManager(projectRoot);
  const commands = {
    pnpm: ['pnpm', ['add', specifier]],
    npm: ['npm', ['install', specifier]],
    yarn: ['yarn', ['add', specifier]],
    bun: ['bun', ['add', specifier]],
  };
  const [command, args] = commands[manager];
  return runCommand(command, args, { cwd: projectRoot });
}

export async function runEveBuild(projectRoot, environment) {
  const entry = path.join(projectRoot, 'node_modules', 'eve', 'bin', 'eve.js');
  try {
    await access(entry);
  } catch {
    throw new Error(`Could not find Eve at ${entry}. Install dependencies in the Eve project and retry.`);
  }
  const args = [entry, 'build', ...(environment.OPENEVE_SKIP_SANDBOX_PREWARM === '1' ? ['--skip-sandbox-prewarm'] : [])];
  return runCommand(process.execPath, args, { cwd: projectRoot, env: environment });
}

export async function runWrangler(adapterRoot, args, options = {}) {
  const entry = path.join(adapterRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  try {
    await access(entry);
  } catch {
    throw new Error('Wrangler was not found in the OpenEve Cloudflare package. Reinstall openeve-cloudflare and try again.');
  }
  return runCommand(process.execPath, [entry, ...args], {
    ...options,
    env: { ...process.env, ...options.env, WRANGLER_HIDE_BANNER: 'true' },
  });
}
