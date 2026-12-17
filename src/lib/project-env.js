import { chmod, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'dotenv';

const SOURCE_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const ENV_REFERENCE_PATTERNS = [
  /\bprocess\s*\.\s*env\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/g,
  /\bprocess\s*\.\s*env\s*\[\s*['"`]([A-Za-z_][A-Za-z0-9_]*)['"`]\s*\]/g,
  /\bimport\s*\.\s*meta\s*\.\s*env\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/g,
  /\bDeno\s*\.\s*env\s*\.\s*get\s*\(\s*['"`]([A-Za-z_][A-Za-z0-9_]*)['"`]/g,
];
const SKIP_DIRECTORIES = new Set(['.git', '.eve', '.output', '.wrangler', 'node_modules', 'dist', 'build']);

export async function readProjectEnvFiles(projectRoot) {
  const values = {};
  for (const filename of ['.env', '.env.local']) {
    const content = await readFile(path.join(projectRoot, filename), 'utf8').catch(() => '');
    Object.assign(values, parse(content));
  }
  return values;
}

export async function findAgentEnvironmentReferences(projectRoot) {
  const directories = [path.join(projectRoot, 'agent')];
  const sourceFiles = [path.join(projectRoot, 'agent.ts')];
  const references = new Set();
  let usesGatewayModel = false;
  let visited = 0;

  while (directories.length > 0 && visited < 5000) {
    const directory = directories.pop();
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      visited++;
      if (visited >= 5000) break;
      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name) && !entry.name.startsWith('.')) directories.push(path.join(directory, entry.name));
        continue;
      }
      if (!entry.isFile() || !SOURCE_EXTENSIONS.has(path.extname(entry.name))) continue;
      sourceFiles.push(path.join(directory, entry.name));
    }
  }

  for (const file of sourceFiles) {
    const content = await readFile(file, 'utf8').catch(() => '');
    if (content.length > 2_000_000) continue;
    for (const pattern of ENV_REFERENCE_PATTERNS) {
      pattern.lastIndex = 0;
      for (const match of content.matchAll(pattern)) references.add(match[1]);
    }
    if (/\bmodel\s*:\s*['"`][^'"`]+['"`]/.test(content)) {
      references.add('AI_GATEWAY_API_KEY');
      usesGatewayModel = true;
    }
    if (/@ai-sdk\/openai\b/.test(content)) references.add('OPENAI_API_KEY');
    if (/@ai-sdk\/anthropic\b/.test(content)) references.add('ANTHROPIC_API_KEY');
  }

  return { names: [...references].sort(), usesGatewayModel };
}

export async function saveProjectEnvValues(projectRoot, additions) {
  if (Object.keys(additions).length === 0) return;
  const filename = path.join(projectRoot, '.env.local');
  const existingText = await readFile(filename, 'utf8').catch(() => '');
  const lines = Object.entries(additions).map(([name, value]) => `${name}=${JSON.stringify(value)}`);
  const separator = existingText.length > 0 && !existingText.endsWith('\n') ? '\n' : '';
  await writeFile(filename, `${existingText}${separator}${lines.join('\n')}\n`, { mode: 0o600 });
  await chmod(filename, 0o600).catch(() => {});
  await ensureEnvFileIsIgnored(projectRoot);
}

async function ensureEnvFileIsIgnored(projectRoot) {
  const filename = path.join(projectRoot, '.gitignore');
  const current = await readFile(filename, 'utf8').catch(() => '');
  const patterns = new Set(current.split(/\r?\n/).map((line) => line.trim()));
  if (patterns.has('.env.local') || patterns.has('.env*')) return;
  const separator = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
  await writeFile(filename, `${current}${separator}.env.local\n`, { mode: 0o600 });
}

export function formatEnvFile(values) {
  return `${Object.entries(values).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join('\n')}\n`;
}
