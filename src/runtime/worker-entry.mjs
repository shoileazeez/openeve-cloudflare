import { DurableObject } from 'cloudflare:workers';
import { AsyncLocalStorage } from 'node:async_hooks';
import { scheduled as recoverWorkflowWorld } from '@openeve-cloudflare/workflow-world/worker';

let appModule;
const envStorageKey = Symbol.for('openeve-cloudflare.env-storage');
const envStorage = globalThis[envStorageKey] ??= new AsyncLocalStorage();
function loadApp() {
  appModule ??= import('./index.mjs');
  return appModule;
}

/** Cloudflare SQLite Durable Object for the adapter's idempotent inbox. */
export class WorkflowWorldDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS dynamic_schedules (
        namespace TEXT NOT NULL,
        name TEXT NOT NULL,
        record_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (namespace, name)
      );
      CREATE TABLE IF NOT EXISTS dynamic_schedule_runs (
        namespace TEXT NOT NULL,
        name TEXT NOT NULL,
        minute INTEGER NOT NULL,
        execution_id TEXT NOT NULL,
        status TEXT NOT NULL,
        lease_until INTEGER NOT NULL,
        PRIMARY KEY (namespace, name, minute)
      );
    `);
  }

  async status() {
    const row = this.ctx.storage.sql.exec('SELECT COUNT(*) AS count FROM dynamic_schedules').one();
    return { dynamicSchedules: row.count };
  }

  async schedulePut(namespace, name, record, payload) {
    this.ctx.storage.sql.exec(
      `INSERT INTO dynamic_schedules (namespace, name, record_json, payload_json) VALUES (?, ?, ?, ?)
       ON CONFLICT(namespace, name) DO UPDATE SET record_json = excluded.record_json, payload_json = excluded.payload_json`,
      String(namespace), String(name), JSON.stringify(record), JSON.stringify(payload),
    );
    return { ok: true };
  }

  async scheduleGet(namespace, name) {
    const row = this.ctx.storage.sql.exec(
      'SELECT record_json, payload_json FROM dynamic_schedules WHERE namespace = ? AND name = ?',
      String(namespace), String(name),
    ).toArray()[0];
    return row ? { record: JSON.parse(row.record_json), payload: JSON.parse(row.payload_json) } : null;
  }

  async scheduleList(namespace, offset, limit) {
    return this.ctx.storage.sql.exec(
      'SELECT record_json FROM dynamic_schedules WHERE namespace = ? ORDER BY name LIMIT ? OFFSET ?',
      String(namespace), Number(limit), Number(offset),
    ).toArray().map((row) => ({ record: JSON.parse(row.record_json) }));
  }

  async scheduleDelete(namespace, name) {
    const result = this.ctx.storage.sql.exec(
      'DELETE FROM dynamic_schedules WHERE namespace = ? AND name = ?',
      String(namespace), String(name),
    );
    return result.rowsWritten > 0;
  }

  async scheduleClaim(namespace, name, minute, executionId) {
    const row = this.ctx.storage.sql.exec(
      'SELECT execution_id, status, lease_until FROM dynamic_schedule_runs WHERE namespace = ? AND name = ? AND minute = ?',
      String(namespace), String(name), Number(minute),
    ).toArray()[0];
    if (row?.status === 'done' || (row?.status === 'running' && Number(row.lease_until) > Date.now())) {
      return { claimed: false, executionId: row.execution_id };
    }
    const stableId = row?.execution_id ?? String(executionId);
    this.ctx.storage.sql.exec(
      `INSERT INTO dynamic_schedule_runs (namespace, name, minute, execution_id, status, lease_until)
       VALUES (?, ?, ?, ?, 'running', ?)
       ON CONFLICT(namespace, name, minute) DO UPDATE SET status = 'running', lease_until = excluded.lease_until`,
      String(namespace), String(name), Number(minute), stableId, Date.now() + 5 * 60_000,
    );
    return { claimed: true, executionId: stableId };
  }

  async scheduleFinish(namespace, name, minute, ok) {
    this.ctx.storage.sql.exec(
      'UPDATE dynamic_schedule_runs SET status = ?, lease_until = ? WHERE namespace = ? AND name = ? AND minute = ?',
      ok ? 'done' : 'failed', ok ? Number.MAX_SAFE_INTEGER : 0, String(namespace), String(name), Number(minute),
    );
    return { ok: true };
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/__openeve/health') {
      const db = env.WORKFLOW_DB ? await env.WORKFLOW_DB.prepare('SELECT 1 AS ok').first() : null;
      const id = env.WORKFLOW_WORLD.idFromName('eve-dynamic-schedules');
      const world = await env.WORKFLOW_WORLD.get(id).status();
      return Response.json({
        ok: true,
        cloudflare: { d1: db?.ok === 1, dynamicSchedules: world.dynamicSchedules, durableObjects: true },
      });
    }
    return envStorage.run(env, async () => {
      const { default: app } = await loadApp();
      return app.fetch(request, env, ctx);
    });
  },

  async queue(batch, env, ctx) {
    await envStorage.run(env, async () => {
      const { default: app } = await loadApp();
      if (typeof app.queue === 'function') await app.queue(batch, env, ctx);
      else for (const message of batch.messages) message.ack();
    });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(envStorage.run(env, async () => {
      const { default: app } = await loadApp();
      await app.scheduled?.(event, env, ctx);
      await recoverWorkflowWorld(env);
    }));
  },
};
