export interface D1Result<T = unknown> {
  success: boolean;
  results?: T[];
  meta: { changes: number; last_row_id?: number };
}

export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  run(): Promise<D1Result>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1Database {
  prepare(query: string): D1Statement;
  batch<T = D1Result>(statements: D1Statement[]): Promise<T[]>;
}

export interface CreateRun {
  runId: string;
  workflowName: string;
  status?: string;
  createdAt?: number;
  metadata?: unknown;
}

export interface AppendEvent {
  runId: string;
  eventType: string;
  payload: unknown;
  createdAt?: number;
}

/** Minimal D1 persistence primitives. This is not the Workflow World adapter yet. */
export function createD1Store(db: D1Database) {
  return {
    async createRun(input: CreateRun): Promise<void> {
      const now = input.createdAt ?? Date.now();
      await db
        .prepare(
          `INSERT INTO workflow_runs
            (run_id, workflow_name, status, created_at, updated_at, metadata_json)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          input.runId,
          input.workflowName,
          input.status ?? 'pending',
          now,
          now,
          JSON.stringify(input.metadata ?? null),
        )
        .run();
    },

    async appendEvent(input: AppendEvent): Promise<number> {
      const createdAt = input.createdAt ?? Date.now();
      const results = await db.batch<D1Result>([
        db
          .prepare(
            `UPDATE workflow_runs
             SET next_event_seq = next_event_seq + 1, updated_at = ?
             WHERE run_id = ?`,
          )
          .bind(createdAt, input.runId),
        db
          .prepare(
            `INSERT INTO workflow_events
              (run_id, sequence, event_type, payload_json, created_at)
             SELECT run_id, next_event_seq, ?, ?, ?
             FROM workflow_runs
             WHERE run_id = ?`,
          )
          .bind(
            input.eventType,
            JSON.stringify(input.payload) ?? 'null',
            createdAt,
            input.runId,
          ),
        db
          .prepare('SELECT next_event_seq FROM workflow_runs WHERE run_id = ?')
          .bind(input.runId),
      ]);

      if (results[0]?.meta.changes !== 1 || results[1]?.meta.changes !== 1) {
        throw new Error(`Cannot append event: workflow run ${input.runId} was not found`);
      }
      const row = (results[2] as D1Result<{ next_event_seq: number }> | undefined)?.results?.[0];
      if (!row) throw new Error(`Could not read event sequence for run ${input.runId}`);
      return row.next_event_seq;
    },

    async listEvents(runId: string, afterSequence = 0): Promise<Array<{
      sequence: number;
      eventType: string;
      payload: unknown;
      createdAt: number;
    }>> {
      const result = await db
        .prepare(
          `SELECT sequence, event_type, payload_json, created_at
           FROM workflow_events
           WHERE run_id = ? AND sequence > ?
           ORDER BY sequence ASC`,
        )
        .bind(runId, afterSequence)
        .all<{
        sequence: number;
        event_type: string;
        payload_json: string;
        created_at: number;
      }>();
      return (result.results ?? []).map((row) => ({
        sequence: row.sequence,
        eventType: row.event_type,
        payload: JSON.parse(row.payload_json),
        createdAt: row.created_at,
      }));
    },
  };
}
