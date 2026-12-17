import { defineSchedule } from "eve/schedules";

// Cloudflare Cron uses UTC. 08:00 UTC is 09:00 Africa/Lagos year-round.
export default defineSchedule({
  cron: "0 8 * * 6",
  content: "Create the weekly report from the saved Monday-to-Friday prospect data. Call weekly_summary, highlight the strongest evidence-backed Hade service opportunities and research limits, then send the report with send_slack_report. Do not perform a new business discovery sweep.",
});
