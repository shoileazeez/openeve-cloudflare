import { defineTool } from "eve/tools";
import { z } from "zod";

const businessSchema = z.object({
  name: z.string().min(2).max(240),
  city: z.string().max(120).default(""),
  sector: z.string().max(120),
  website: z.string().url().or(z.literal("")),
  email: z.string().email().or(z.literal("")),
  socialLinks: z.array(z.string().url()).max(10),
  evidence: z.string().min(20).max(3000),
  growthGap: z.string().min(10).max(2000),
  hadeServiceFit: z.string().min(10).max(1000),
  pitchIdea: z.string().min(20).max(2000),
  confidence: z.number().min(0).max(1),
  sources: z.array(z.string().url()).min(1).max(20),
});

export default defineTool({
  description: "Save up to ten verified Ethiopian business prospects and their evidence-based Hade Agency proposal ideas in PostgreSQL. Existing business records are updated instead of duplicated.",
  inputSchema: z.object({ businesses: z.array(businessSchema).min(1).max(10) }),
  async execute({ businesses }) {
    const env = (globalThis as typeof globalThis & { __env__?: { HYPERDRIVE?: { connectionString: string } } }).__env__;
    const connectionString = env?.HYPERDRIVE?.connectionString ?? process.env.DATABASE_URL;
    if (!connectionString) throw new Error("Configure the HYPERDRIVE binding for production or DATABASE_URL for local Wrangler development.");
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 8000 });
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS hade_business_prospects (
          id BIGSERIAL PRIMARY KEY,
          business_name TEXT NOT NULL,
          city TEXT NOT NULL DEFAULT '',
          sector TEXT NOT NULL,
          website TEXT NOT NULL DEFAULT '',
          email TEXT NOT NULL DEFAULT '',
          social_links JSONB NOT NULL DEFAULT '[]'::jsonb,
          evidence TEXT NOT NULL,
          growth_gap TEXT NOT NULL,
          hade_service_fit TEXT NOT NULL,
          pitch_idea TEXT NOT NULL,
          confidence DOUBLE PRECISION NOT NULL,
          sources JSONB NOT NULL DEFAULT '[]'::jsonb,
          report_date DATE NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Lagos')::date,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          UNIQUE (business_name, website)
        )
      `);
      let saved = 0;
      for (const business of businesses) {
        await pool.query(`
          INSERT INTO hade_business_prospects
            (business_name, city, sector, website, email, social_links, evidence, growth_gap, hade_service_fit, pitch_idea, confidence, sources)
          VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12::jsonb)
          ON CONFLICT (business_name, website) DO UPDATE SET
            city = EXCLUDED.city, sector = EXCLUDED.sector, email = EXCLUDED.email,
            social_links = EXCLUDED.social_links, evidence = EXCLUDED.evidence, growth_gap = EXCLUDED.growth_gap,
            hade_service_fit = EXCLUDED.hade_service_fit, pitch_idea = EXCLUDED.pitch_idea,
            confidence = EXCLUDED.confidence, sources = EXCLUDED.sources, updated_at = now()
        `, [business.name, business.city, business.sector, business.website, business.email,
          JSON.stringify(business.socialLinks), business.evidence, business.growthGap,
          business.hadeServiceFit, business.pitchIdea, business.confidence, JSON.stringify(business.sources)]);
        saved++;
      }
      return { saved, total: businesses.length };
    } finally {
      await pool.end();
    }
  },
});
