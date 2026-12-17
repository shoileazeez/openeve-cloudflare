import { defineDynamicSchedules } from "eve/schedules";
import { z } from "zod";

export default defineDynamicSchedules({
  id: "team-reminders",
  description: "Create project-wide recurring or one-time Hade research reminders. Times use UTC; Cloudflare Cron has minute precision.",
  inputSchema: z.object({ task: z.string().min(1).max(1000) }).strict(),
  scope: () => "hade-growth-scout",
  auth: async () => ({ attributes: {} }),
  async run({ payload, occurrence }) {
    const env = (globalThis as typeof globalThis & { __env__?: { HYPERDRIVE?: { connectionString: string } } }).__env__;
    const connectionString = env?.HYPERDRIVE?.connectionString ?? process.env.DATABASE_URL;
    if (!connectionString) throw new Error("Configure HYPERDRIVE or DATABASE_URL to execute dynamic reminders.");
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 8000 });
    try {
      await pool.query(`CREATE TABLE IF NOT EXISTS hade_schedule_runs (execution_id TEXT PRIMARY KEY, task TEXT NOT NULL, scheduled_at TIMESTAMPTZ NOT NULL)`);
      await pool.query(`INSERT INTO hade_schedule_runs (execution_id, task, scheduled_at) VALUES ($1, $2, $3) ON CONFLICT (execution_id) DO NOTHING`, [occurrence.executionId, payload.task, occurrence.scheduledAt]);
    } finally {
      await pool.end();
    }
    const webhook = process.env.SLACK_BOT_TOKEN;
    const channel = process.env.SLACK_CHANNEL_ID;
    if (!webhook || !channel) throw new Error("Configure Slack credentials before executing a dynamic reminder.");
    const response = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { authorization: `Bearer ${webhook}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel, text: `*Scheduled Hade research reminder*\n${payload.task}\nScheduled for ${occurrence.scheduledAt} UTC.`, unfurl_links: false }),
    });
    const result = await response.json() as { ok?: boolean; error?: string };
    if (!response.ok || !result.ok) throw new Error(`Slack rejected the reminder: ${result.error ?? response.statusText}`);
  },
});
