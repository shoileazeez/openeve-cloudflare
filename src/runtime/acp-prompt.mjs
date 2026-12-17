import { spawn } from 'node:child_process';
import process from 'node:process';
import path from 'node:path';
import { readProjectEnvFiles } from '../lib/project-env.js';
import { createInterface } from 'node:readline';

const projectRoot = path.resolve(process.argv[2] ?? process.cwd());
const urlIndex = process.argv.indexOf('--url');
const workerUrl = urlIndex >= 0 ? process.argv[urlIndex + 1] : undefined;
const promptIndex = process.argv.indexOf('--prompt');
const userPrompt = promptIndex >= 0
  ? process.argv[promptIndex + 1]
  : 'Reply with exactly: Eve prompt check passed.';
const projectEnv = await readProjectEnvFiles(projectRoot);
const apiKey = process.env.EVE_API_KEY ?? projectEnv.EVE_API_KEY;
const eveCli = path.join(projectRoot, 'node_modules', 'eve', 'bin', 'eve.js');
const args = [eveCli, 'acp'];
if (workerUrl) args.push('--url', workerUrl);
if (apiKey) args.push('--header', `x-eve-api-key:${apiKey}`);
const child = spawn(process.execPath, args, { cwd: projectRoot, stdio: ['pipe', 'pipe', 'inherit'] });
const output = createInterface({ input: child.stdout });
let sessionId;
let response = '';
let finished = false;

const timeout = setTimeout(() => finish(new Error('Timed out waiting for the Eve prompt response.')), 120_000);
child.once('error', finish);
child.once('exit', (code) => {
  if (!finished) finish(new Error(`eve acp exited before completing the prompt (code ${code ?? 'unknown'}).`));
});

function send(message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function finish(error) {
  if (finished) return;
  finished = true;
  clearTimeout(timeout);
  output.close();
  child.kill();
  if (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  console.log(`Prompt: ${userPrompt}`);
  console.log(`Eve: ${response.trim() || '(No text response returned)'}`);
}

output.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === 1) {
    if (message.error) return finish(new Error(message.error.message ?? 'ACP initialization failed.'));
    send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: projectRoot, mcpServers: [] },
    });
  } else if (message.id === 2) {
    if (message.error) return finish(new Error(message.error.message ?? 'Could not create an Eve session.'));
    sessionId = message.result?.sessionId;
    if (!sessionId) return finish(new Error('Eve did not return an ACP session ID.'));
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: userPrompt }] },
    });
  } else if (message.method === 'session/update' && message.params?.sessionId === sessionId) {
    const update = message.params.update;
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      response += update.content.text;
    }
  } else if (message.id === 3) {
    if (message.error) return finish(new Error(message.error.message ?? 'Eve prompt failed.'));
    finish();
  }
});

send({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'openeve-cloudflare-smoke', version: '0.1.0' },
  },
});