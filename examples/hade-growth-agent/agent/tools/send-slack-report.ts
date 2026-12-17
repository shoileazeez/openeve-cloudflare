import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "Post the completed business prospect digest or weekly growth report to the configured Slack channel. Call this only after the database save succeeds.",
  inputSchema: z.object({ text: z.string().min(1).max(35000) }),
  async execute({ text }) {
    const token = process.env.SLACK_BOT_TOKEN;
    const channel = process.env.SLACK_CHANNEL_ID;
    if (!token || !channel) throw new Error("Configure SLACK_BOT_TOKEN and SLACK_CHANNEL_ID before sending the Slack report.");
    const response = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel, text, unfurl_links: false, unfurl_media: false }),
    });
    const result = await response.json() as { ok?: boolean; error?: string; ts?: string };
    if (!response.ok || !result.ok) throw new Error(`Slack rejected the report: ${result.error ?? response.statusText}`);
    return { sent: true, channel, timestamp: result.ts };
  },
});
