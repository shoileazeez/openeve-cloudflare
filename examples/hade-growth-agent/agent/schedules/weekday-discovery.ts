import { defineSchedule } from "eve/schedules";

// Cloudflare Cron uses UTC. 08:00 UTC is 09:00 Africa/Lagos year-round.
export default defineSchedule({
  cron: "0 8 * * 1-5",
  content: "Research today's Ethiopian businesses that could benefit from Hade Agency. Verify public evidence and citations, select at most 10 new or materially updated businesses, use save_businesses, and only after it succeeds send a concise source-linked digest with send_slack_report. Do not contact prospects.",
});
