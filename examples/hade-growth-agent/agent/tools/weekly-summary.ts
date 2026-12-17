import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "Read the current Africa/Lagos week's prospect records from PostgreSQL for the Saturday weekly report.",
  inputSchema: z.object({}),
  async execute() {
    const env = (globalThis as typeof globalThis & { __env__?: { HYPERDRIVE?: { connectionString: string } } }).__env__;
    const connectionString = env?.HYPERDRIVE?.connectionString ?? process.env.DATABASE_URL;
    if (!connectionString) throw new Error("Configure the HYPERDRIVE binding for production or DATABASE_URL for local Wrangler development.");
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 8000 });
    try {
      const result = await pool.query(`
        SELECT business_name, city, sector, website, email, growth_gap, hade_service_fit, pitch_idea, confidence, sources, report_date
        FROM hade_business_prospects
        WHERE report_date >= ((CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Lagos')::date - INTERVAL '5 days')
        ORDER BY report_date DESC, confidence DESC
      `);
      return { businesses: result.rows };
    } finally {
      await pool.end();
    }
  },
});
