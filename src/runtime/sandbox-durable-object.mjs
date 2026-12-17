import { Files } from '@cloudflare/sandbox';
import { DurableObject } from 'cloudflare:workers';

const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;

export class CloudflareSandboxDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.container = ctx.container;
    if (!this.container) throw new Error('Cloudflare Sandbox container is not configured');
    this.files = new Files(this.container);
    this.processes = new Map();
    if (this.container.running) {
      void ctx.blockConcurrencyWhile(() => this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
    }
  }

  async ensureRunning() {
    if (!this.container.running) {
      this.container.start({ image: this.container.images.workspace, enableInternet: false });
    }
    await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
  }

  async spawn({ command, workingDirectory, env }) {
    await this.ensureRunning();
    const process = await this.container.exec(['bash', '-lc', command], {
      cwd: workingDirectory,
      env,
    });
    this.processes.set(process.pid, process);
    return process.pid;
  }

  async output(pid) {
    const process = this.processes.get(pid);
    if (!process) throw new Error(`Unknown Cloudflare Sandbox process ${pid}`);
    const output = await process.output();
    this.processes.delete(pid);
    return {
      stdout: toBase64(new Uint8Array(output.stdout)),
      stderr: toBase64(new Uint8Array(output.stderr)),
      exitCode: output.exitCode,
    };
  }

  async kill(pid) {
    this.processes.get(pid)?.kill();
  }

  async readFile(path) {
    await this.ensureRunning();
    try {
      const response = await this.files.readFile(path);
      return toBase64(new Uint8Array(await response.arrayBuffer()));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async writeFiles(files) {
    await this.ensureRunning();
    for (const file of files) {
      const parent = file.path.slice(0, file.path.lastIndexOf('/')) || '/';
      await this.files.mkdir(parent, { recursive: true });
      await this.files.writeFile(file.path, fromBase64(file.content));
    }
  }

  async removePath({ path, force, recursive }) {
    await this.ensureRunning();
    await this.files.remove(path, { force, recursive });
  }

  async stop() {
    if (this.container.running) await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
  }

  async deleteWorkspace() {
    if (this.container.running) {
      await this.files.remove('/workspace', { force: true, recursive: true });
    }
  }
}

function toBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
