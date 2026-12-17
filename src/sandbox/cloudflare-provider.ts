import { AsyncLocalStorage } from 'node:async_hooks';
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import {
  defineSandboxProvider,
  SandboxSessionGoneError,
  type SandboxConnection,
} from 'eve/sandbox/provider';

type SandboxState = { sandboxId: string };
type SandboxNamespace = {
  idFromName(name: string): unknown;
  get(id: unknown): SandboxRpc;
};
type SandboxRpc = {
  spawn(input: { command: string; workingDirectory: string; env: Record<string, string> }): Promise<number>;
  output(pid: number): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
  }>;
  kill(pid: number): Promise<void>;
  readFile(path: string): Promise<string | null>;
  writeFiles(files: Array<{ path: string; content: string }>): Promise<void>;
  removePath(input: { path: string; force: boolean; recursive: boolean }): Promise<void>;
  stop(): Promise<void>;
  deleteWorkspace(): Promise<void>;
};

function sandboxFor(id: string): SandboxRpc {
  const storageKey = Symbol.for('openeve-cloudflare.env-storage');
  const storage = (globalThis as unknown as Record<symbol, AsyncLocalStorage<Record<string, unknown>>>)[storageKey];
  const env = storage?.getStore() as { EVE_SANDBOX?: SandboxNamespace } | undefined;
  const namespace = env?.EVE_SANDBOX;
  if (!namespace) throw new Error('Cloudflare Sandbox is unavailable outside an openeve Cloudflare Worker request.');
  return namespace.get(namespace.idFromName(id));
}

export function isCloudflareSandboxAvailable(): boolean {
  const storageKey = Symbol.for('openeve-cloudflare.env-storage');
  const storage = (globalThis as unknown as Record<symbol, AsyncLocalStorage<Record<string, unknown>>>)[storageKey];
  return Boolean(storage?.getStore());
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function streamFrom(
  result: Promise<{ stdout: string; stderr: string; exitCode: number }>,
  key: 'stdout' | 'stderr',
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async start(controller) {
      try {
        const output = await result;
        const value = output[key];
        controller.enqueue(decodeBase64(value));
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}

function connect(sessionId: string): SandboxConnection {
  const sandbox = sandboxFor(sessionId);
  return {
    async spawn({ command, workingDirectory, env: commandEnv, signal, stdin }) {
      if (signal?.aborted) throw signal.reason;
      if (stdin) throw new Error('The Cloudflare Sandbox provider does not support interactive stdin yet.');
      const pid = await sandbox.spawn({
        command,
        workingDirectory,
        env: { AI_AGENT: 'eve', ...commandEnv },
      });
      const output = sandbox.output(pid);
      return {
        stdout: streamFrom(output, 'stdout'),
        stderr: streamFrom(output, 'stderr'),
        wait: async () => ({ exitCode: (await output).exitCode }),
        kill: async () => sandbox.kill(pid),
      };
    },
    async readFile({ path, signal }) {
      if (signal?.aborted) throw signal.reason;
      const content = await sandbox.readFile(path);
      return content === null ? null : decodeBase64(content);
    },
    async writeFiles({ files, signal }) {
      if (signal?.aborted) throw signal.reason;
      const encoded = await Promise.all(files.map(async ({ path, content }) => ({
        path,
        content: encodeBase64(await toBytes(content)),
      })));
      await sandbox.writeFiles(encoded);
    },
    async removePath({ path, force, recursive, signal }) {
      if (signal?.aborted) throw signal.reason;
      await sandbox.removePath({ path, force: force ?? false, recursive: recursive ?? false });
    },
    async stop() {
      await sandbox.stop();
    },
  };
}

async function toBytes(content: string | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>): Promise<Uint8Array> {
  if (typeof content === 'string') return new TextEncoder().encode(content);
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  if (ArrayBuffer.isView(content)) return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  const chunks: Uint8Array[] = [];
  const reader = content.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export const CloudflareSandbox = defineSandboxProvider({
  name: 'cloudflare-sandbox',
  environment() {
    return {
      async prepare(ctx) {
        const resources = await ctx.resourcesDirectory();
        const context = path.join(process.cwd(), '.openeve-cloudflare-sandbox-context');
        await rm(context, { recursive: true, force: true });
        await mkdir(path.join(context, 'workspace'), { recursive: true });
        await mkdir(path.join(context, 'skills'), { recursive: true });
        if (resources) await cp(resources, context, { recursive: true, force: true });
        return {};
      },
      async start(ctx) {
        const connection = connect(ctx.session.id);
        return { connection, state: { sandboxId: ctx.session.id } };
      },
      async resume(_ctx, _artifact, state: SandboxState) {
        if (!state?.sandboxId) throw new SandboxSessionGoneError('Cloudflare Sandbox session state is missing.');
        return connect(state.sandboxId);
      },
      async onSessionEnd(ctx) {
        await sandboxFor(ctx.session.id).deleteWorkspace();
      },
    };
  },
});
