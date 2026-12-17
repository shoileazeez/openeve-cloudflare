import { createHash } from 'node:crypto';
import { Sandscale } from '@sandscale/sdk';
import {
  defineSandboxProvider,
  SANDBOX_AGENT_ENV,
  SandboxSessionGoneError,
  type SandboxConnection,
} from 'eve/sandbox/provider';

type Region = 'us' | 'eu';
type Artifact = { snapshotId: string; region: Region };
type State = { sandboxId: string; region: Region };

function client(): Sandscale {
  if (!process.env.SANDSCALE_API_KEY) throw new Error('SandScale requires SANDSCALE_API_KEY. Add it to .env.local or configure it as a Worker secret.');
  return new Sandscale({ apiKey: process.env.SANDSCALE_API_KEY });
}

function connection(boxId: string, region: Region): SandboxConnection {
  const api = client();
  return {
    async spawn({ command, workingDirectory, env, signal, stdin }) {
      if (stdin) throw new Error('SandScale currently accepts initial command stdin only; Eve interactive stdin is not supported by this adapter.');
      if (signal?.aborted) throw signal.reason;
      const killController = new AbortController();
      const requestSignal = signal ? AbortSignal.any([signal, killController.signal]) : killController.signal;
      let stdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
      let stderrController: ReadableStreamDefaultController<Uint8Array> | undefined;
      const stdoutStream = new ReadableStream<Uint8Array>({ start(controller) { stdoutController = controller; } });
      const stderrStream = new ReadableStream<Uint8Array>({ start(controller) { stderrController = controller; } });
      const push = (controller: ReadableStreamDefaultController<Uint8Array> | undefined, value: string) => {
        if (value) controller?.enqueue(new TextEncoder().encode(value));
      };
      const run = api.sandboxes.run(boxId, ['bash', '-lc', command], {
        region,
        workdir: workingDirectory,
        env: { ...SANDBOX_AGENT_ENV, ...env },
        signal: requestSignal,
        timeoutSeconds: 300,
        onStdout: (chunk) => push(stdoutController, chunk),
        onStderr: (chunk) => push(stderrController, chunk),
      });
      void run.then(() => { stdoutController?.close(); stderrController?.close(); }, (error) => {
        stdoutController?.error(error);
        stderrController?.error(error);
      });
      signal?.addEventListener('abort', () => {
        stdoutController?.error(signal.reason);
        stderrController?.error(signal.reason);
      }, { once: true });
      return {
        stdout: stdoutStream,
        stderr: stderrStream,
        wait: async () => ({ exitCode: (await run).exitCode }),
        kill: async () => killController.abort(new Error('Sandbox command was killed.')),
      };
    },
    async readFile({ path, signal }) {
      try {
        return await api.sandboxes.readFile(boxId, path, { region, signal });
      } catch (error) {
        const status = (error as { status?: number; statusCode?: number }).status ?? (error as { statusCode?: number }).statusCode;
        if (status === 404) return null;
        throw error;
      }
    },
    async writeFiles({ files, signal }) {
      for (const file of files) {
        if (signal?.aborted) throw signal.reason;
        await api.sandboxes.writeFile(boxId, file.path, file.content, { region, signal });
      }
    },
    async removePath({ path, force, recursive, signal }) {
      const args = ['rm', ...(recursive ? ['-r'] : []), ...(force ? ['-f'] : []), '--', path];
      const result = await api.sandboxes.run(boxId, args, { region, signal, timeoutSeconds: 60 });
      if (result.exitCode !== 0 && !force) throw new Error(result.stderr || `SandScale could not remove ${path}.`);
    },
    async stop() {
      await api.sandboxes.pause(boxId, { region });
    },
  };
}

export const SandscaleSandbox = defineSandboxProvider({
  name: 'sandscale',
  stateProtocolVersion: 1,
  environment(options: { region?: Region; template?: string }) {
    const region = options.region ?? 'us';
    const template = options.template ?? 'builtin:base';
    return {
      async prepare(ctx) {
        const api = client();
        const box = await api.sandboxes.create({ template, timeoutSeconds: 1800, region });
        try {
          await ctx.populate(connection(box.id, region));
          const snapshot = await api.sandboxes.snapshot(box.id, { region, label: `eve-${ctx.templateKey({ template, region }).slice(0, 24)}` });
          if (snapshot.status !== 'ready') throw new Error(`SandScale snapshot did not become ready (status: ${snapshot.status}).`);
          return { snapshotId: snapshot.id, region };
        } finally {
          await api.sandboxes.stop(box.id, { region });
        }
      },
      async start(ctx, _openOptions, artifact: Artifact) {
        const api = client();
        const sessionHash = createHash('sha256').update(ctx.session.id).digest('hex').slice(0, 32);
        const box = await api.sandboxes.create({
          snapshotId: artifact.snapshotId,
          region: artifact.region,
          timeoutSeconds: 300,
          name: `eve-${sessionHash}`,
          env: SANDBOX_AGENT_ENV,
        });
        return { connection: connection(box.id, artifact.region), state: { sandboxId: box.id, region: artifact.region } };
      },
      async resume(_ctx, _artifact, state: State) {
        try {
          await client().sandboxes.resume(state.sandboxId, { region: state.region });
        } catch (error) {
          const status = (error as { status?: number; statusCode?: number }).status ?? (error as { statusCode?: number }).statusCode;
          if (status === 404) throw new SandboxSessionGoneError(`SandScale sandbox "${state.sandboxId}" is gone.`);
          throw error;
        }
        return connection(state.sandboxId, state.region);
      },
      async onSessionIdle(_ctx, state) {
        if (state) await client().sandboxes.pause(state.sandboxId, { region: state.region });
      },
      async onSessionEnd(_ctx, state) {
        if (state) await client().sandboxes.stop(state.sandboxId, { region: state.region });
      },
    };
  },
});
