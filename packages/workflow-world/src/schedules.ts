/**
 * A Durable Object backed dynamic schedule provider for eve.
 *
 * eve intentionally supplies the delivery callback only while it is in an eve request. Keep the
 * persisted schedule payload in a Durable Object, then invoke due items from an Eve schedule at
 * the dispatch interval selected by the Cloudflare build. That path calls the provider's `invoke`
 * method with a fresh Eve delivery target.
 */
export type CloudflareScheduleExpression =
  | { type: 'cron'; cron: string; timezone?: string; jitter?: number }
  | { type: 'single'; at: string; timezone?: string };

export interface CloudflareScheduleRecord {
  name: string;
  displayName?: string;
  scheduleId: string;
  expression: CloudflareScheduleExpression;
  state: 'active' | 'inactive' | 'completed';
  createdAt: number;
  updatedAt: number;
}

interface ProviderContext {
  abortSignal: AbortSignal;
  namespace: string;
  operationId: string;
  target: {
    key: string;
    deliver?: (value: any) => Promise<void>;
  };
}

interface ScheduleRpc {
  scheduleGet(namespace: string, name: string): Promise<{ record: CloudflareScheduleRecord; payload: unknown } | null>;
  scheduleList(namespace: string, offset: number, limit: number): Promise<Array<{ record: CloudflareScheduleRecord }>>;
  schedulePut(namespace: string, name: string, record: CloudflareScheduleRecord, payload: unknown): Promise<void>;
  scheduleDelete(namespace: string, name: string): Promise<boolean>;
  scheduleClaim(namespace: string, name: string, minute: number, executionId: string): Promise<{ claimed: boolean; executionId: string }>;
  scheduleFinish(namespace: string, name: string, minute: number, ok: boolean): Promise<void>;
}

function scheduleStore(): ScheduleRpc {
  const env = (globalThis as typeof globalThis & { __env__?: Record<string, unknown> }).__env__;
  const namespace = env?.WORKFLOW_WORLD as {
    idFromName(name: string): unknown;
    get(id: unknown): ScheduleRpc;
  } | undefined;
  if (!namespace) throw new Error('Cloudflare Workflow World binding WORKFLOW_WORLD is missing. Rebuild with openeve-cloudflare.');
  return namespace.get(namespace.idFromName('eve-dynamic-schedules'));
}

function projection(row: CloudflareScheduleRecord): CloudflareScheduleRecord {
  return { ...row };
}

function dueField(field: string, value: number, min: number, max: number): boolean {
  return field.split(',').some((part) => {
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) return false;
    let start = min;
    let end = max;
    if (rangePart !== '*') {
      const range = rangePart.split('-').map(Number);
      if (range.length === 1) start = end = range[0];
      else [start, end] = range;
    }
    return Number.isInteger(start) && Number.isInteger(end)
      && start >= min && end <= max && start <= end
      && value >= start && value <= end && (value - start) % step === 0;
  });
}

function validateCron(cron: string): void {
  const fields = cron.trim().split(/\s+/u);
  const ranges: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  if (fields.length !== ranges.length) throw new Error('Cloudflare dynamic schedules need a five-field cron expression.');
  for (let index = 0; index < fields.length; index++) {
    const [min, max] = ranges[index];
    const valid = fields[index].split(',').every((part) => {
      const [range, stepText] = part.split('/');
      if (stepText !== undefined && (!/^\d+$/u.test(stepText) || Number(stepText) < 1)) return false;
      if (range === '*') return true;
      const bounds = range.split('-');
      if (bounds.length > 2 || !bounds.every((value) => /^\d+$/u.test(value))) return false;
      const first = Number(bounds[0]);
      const last = Number(bounds[1] ?? bounds[0]);
      return first >= min && last <= max && first <= last;
    });
    if (!valid) throw new Error(`Cloudflare dynamic schedule has an invalid cron field: ${fields[index]}.`);
  }
  if (fields[2] !== '*' && fields[4] !== '*') {
    throw new Error('Cloudflare dynamic schedules cannot restrict both day-of-month and day-of-week in one expression.');
  }
}

export function cloudflareScheduleIsDue(expression: CloudflareScheduleExpression, at = new Date()): boolean {
  if (expression.timezone && expression.timezone !== 'UTC') {
    throw new Error(`Cloudflare Cron uses UTC. Convert this schedule to UTC instead of ${expression.timezone}.`);
  }
  if (expression.type === 'single') {
    const due = parseScheduleTimestamp(expression.at);
    return Number.isFinite(due) && Math.floor(due / 60_000) <= Math.floor(at.getTime() / 60_000);
  }
  const fields = expression.cron?.trim().split(/\s+/u) ?? [];
  if (fields.length !== 5) throw new Error('Cloudflare dynamic schedules need a five-field UTC cron expression.');
  validateCron(fields.join(' '));
  return dueField(fields[0], at.getUTCMinutes(), 0, 59)
    && dueField(fields[1], at.getUTCHours(), 0, 23)
    && dueField(fields[2], at.getUTCDate(), 1, 31)
    && dueField(fields[3], at.getUTCMonth() + 1, 1, 12)
    && dueField(fields[4], at.getUTCDay(), 0, 6);
}

function parseScheduleTimestamp(value: string): number {
  const normalized = value.length === 16 ? `${value}:00` : value;
  return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/u.test(normalized) ? normalized : `${normalized}Z`);
}

/**
 * Call from the generated Eve dispatcher schedule. The Eve client supplies the live delivery
 * target when `invoke` runs, so callbacks survive Worker restarts and isolate changes.
 */
export async function dispatchDueCloudflareSchedules(
  client: { list(input?: { cursor?: string; limit?: number }): Promise<{ cursor: string | null; data: readonly CloudflareScheduleRecord[] }>; invoke(name: string): Promise<void> },
  now = new Date(),
): Promise<number> {
  let cursor: string | undefined;
  let dispatched = 0;
  do {
    const page = await client.list({ cursor, limit: 100 });
    for (const schedule of page.data) {
      if (schedule.state !== 'active' || !cloudflareScheduleIsDue(schedule.expression, now)) continue;
      await client.invoke(schedule.name);
      dispatched++;
    }
    cursor = page.cursor ?? undefined;
  } while (cursor);
  return dispatched;
}

export function cloudflareScheduleProvider(options: { pollIntervalMinutes?: number } = {}) {
  const pollIntervalMinutes = options.pollIntervalMinutes ?? 1;
  if (![1, 30, 60].includes(pollIntervalMinutes)) {
    throw new Error('Cloudflare dynamic schedule polling interval must be 1, 30, or 60 minutes.');
  }
  return {
    kind: 'cloudflare-durable-objects',
    validateExpression(expression: CloudflareScheduleExpression) {
      if (expression.timezone && expression.timezone !== 'UTC') {
        throw new Error('Cloudflare Cron runs in UTC. Convert the expression to UTC and omit timezone or use "UTC".');
      }
      if (expression.type === 'cron' && expression.cron?.trim().split(/\s+/u).length !== 5) {
        throw new Error('Cloudflare dynamic schedules need a five-field cron expression.');
      }
      if (expression.type === 'cron') {
        validateCron(expression.cron);
        const minuteField = expression.cron.trim().split(/\s+/u)[0];
        const offGridMinute = Array.from({ length: 60 }, (_, minute) => minute)
          .find((minute) => dueField(minuteField, minute, 0, 59) && minute % pollIntervalMinutes !== 0);
        if (offGridMinute !== undefined) {
          throw new Error(`This Cloudflare dynamic schedule runs at minute ${offGridMinute}, which is off the selected ${pollIntervalMinutes}-minute dispatch interval.`);
        }
      }
      if (expression.type === 'single') {
        const timestamp = parseScheduleTimestamp(expression.at);
        if (!Number.isFinite(timestamp)) throw new Error('Cloudflare one-time schedules need a valid UTC date and time.');
        const minute = new Date(timestamp).getUTCMinutes();
        if (minute % pollIntervalMinutes !== 0) {
          throw new Error(`This Cloudflare one-time schedule is off the selected ${pollIntervalMinutes}-minute dispatch interval.`);
        }
      }
      if (expression.type === 'cron' && expression.jitter !== undefined) {
        throw new Error('Cloudflare dynamic schedule jitter is not supported; choose a standard Cron minute instead.');
      }
    },
    async create(context: ProviderContext, input: { name: string; expression: CloudflareScheduleExpression; payload: unknown }) {
      const now = Date.now();
      const record: CloudflareScheduleRecord = {
        name: input.name,
        displayName: input.name,
        scheduleId: crypto.randomUUID(),
        expression: input.expression,
        state: 'active',
        createdAt: now,
        updatedAt: now,
      };
      await scheduleStore().schedulePut(context.namespace, record.name, record, input.payload);
      return projection(record);
    },
    async list(context: ProviderContext, query: { cursor?: string; limit?: number }) {
      const offset = Math.max(0, Number(query.cursor ?? 0) || 0);
      const limit = Math.max(1, Math.min(100, query.limit ?? 100));
      const rows = await scheduleStore().scheduleList(context.namespace, offset, limit + 1);
      const data = rows.slice(0, limit).map(({ record }) => projection(record));
      return { cursor: rows.length > limit ? String(offset + limit) : null, data };
    },
    async get(context: ProviderContext, name: string) {
      const row = await scheduleStore().scheduleGet(context.namespace, name);
      return row ? projection(row.record) : null;
    },
    async update(context: ProviderContext, name: string, patch: { expression?: CloudflareScheduleExpression; payload?: unknown }) {
      const row = await scheduleStore().scheduleGet(context.namespace, name);
      if (!row) throw new Error(`Schedule ${name} was not found.`);
      const record = { ...row.record, expression: patch.expression ?? row.record.expression, updatedAt: Date.now() };
      await scheduleStore().schedulePut(context.namespace, name, record, patch.payload ?? row.payload);
      return projection(record);
    },
    async enable(context: ProviderContext, name: string) {
      const row = await scheduleStore().scheduleGet(context.namespace, name);
      if (!row) throw new Error(`Schedule ${name} was not found.`);
      const record = { ...row.record, state: 'active' as const, updatedAt: Date.now() };
      await scheduleStore().schedulePut(context.namespace, name, record, row.payload);
      return projection(record);
    },
    async disable(context: ProviderContext, name: string) {
      const row = await scheduleStore().scheduleGet(context.namespace, name);
      if (!row) throw new Error(`Schedule ${name} was not found.`);
      const record = { ...row.record, state: 'inactive' as const, updatedAt: Date.now() };
      await scheduleStore().schedulePut(context.namespace, name, record, row.payload);
      return projection(record);
    },
    async invoke(context: ProviderContext, name: string) {
      const row = await scheduleStore().scheduleGet(context.namespace, name);
      if (!row) throw new Error(`Schedule ${name} was not found.`);
      if (!context.target.deliver) throw new Error('Eve did not supply a dynamic schedule delivery target.');
      const now = Date.now();
      const minute = Math.floor(now / 60_000);
      const stableExecutionId = `${row.record.scheduleId}:${minute}`;
      const claim = await scheduleStore().scheduleClaim(context.namespace, name, minute, stableExecutionId);
      if (!claim.claimed) return;
      try {
        await context.target.deliver({
          payload: row.payload,
          occurrence: {
            executionId: claim.executionId,
            name,
            scheduleId: row.record.scheduleId,
            scheduledAt: new Date(minute * 60_000).toISOString(),
          },
        });
        if (row.record.expression.type === 'single') {
          const completed = { ...row.record, state: 'completed' as const, updatedAt: now };
          await scheduleStore().schedulePut(context.namespace, name, completed, row.payload);
        }
        await scheduleStore().scheduleFinish(context.namespace, name, minute, true);
      } catch (error) {
        await scheduleStore().scheduleFinish(context.namespace, name, minute, false);
        throw error;
      }
    },
    async delete(context: ProviderContext, name: string) {
      return scheduleStore().scheduleDelete(context.namespace, name);
    },
  };
}
