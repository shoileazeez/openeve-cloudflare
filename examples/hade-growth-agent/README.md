# Hade Ethiopia Growth Scout

An Eve agent that researches Ethiopian businesses for evidence-backed Hade Agency service opportunities. Hade offers customer acquisition, sales automation, business operations, AI and workflow automation, growth strategy, advertising and campaigns, SEO, social media management, and conversion-focused websites. Real estate is one possible sector, not the agent's business category.

The project includes:

- Weekday discovery at 09:00 Africa/Lagos (08:00 UTC) and a Saturday report at the same local time.
- Eve `web_search` plus Tavily MCP search/extract/crawl.
- PostgreSQL persistence through a project-owned Hyperdrive config in a Worker. The build creates a new config for the selected database; local Wrangler uses `DATABASE_URL` as its connection string.
- Slack reporting through `chat.postMessage`.
- Eve dynamic schedules selected by the adapter CLI, backed by its Durable Object store and dispatched by a one-minute Eve schedule generated during the build. Dynamic schedule expressions use UTC.
- No sandbox backend; this project does not author sandbox tools.

## Configure locally

Copy `.env.example` to `.env.local` and set the AI Gateway, Eve API, Tavily, Slack, and PostgreSQL values. The build explicitly selects Hyperdrive; pass `--postgres=direct` for a Worker secret connection URL without a Hyperdrive binding. The agent only sends reports to the configured Slack channel; it does not contact prospects.

For local PostgreSQL, `openeve start` passes `DATABASE_URL` to Wrangler as the Hyperdrive local connection string. Ensure the database is reachable from this computer. The save tool creates `hade_business_prospects` and `hade_schedule_runs` on first use.

Use a separate test database before running scheduled tasks. A live schedule can add or update prospect rows and send messages to the configured Slack channel.

## Build and test

From this directory:

```sh
pnpm install
pnpm build
pnpm start -- --schedule-delay=5
```

Wrangler prints the local URL once ready. The CLI triggers a local scheduled event five minutes after the Worker is ready, using the first project cron. You can trigger one immediately from another terminal:

```sh
pnpm exec openeve schedule-test --cron="0 8 * * 1-5"
pnpm exec openeve schedule-test --cron="0 8 * * 6"
pnpm exec openeve schedule-test --cron="* * * * *"
```

The first two exercise the weekday and Saturday static schedules; the last exercises dynamic schedule dispatch. The build command opts into the adapter's Cloudflare dynamic-schedule provider. No provider import or dispatcher schedule needs to be added to the Eve source. Dynamic schedule creation is exposed through Eve's `team-reminders` schedule tools.

## Deploy

The build creates a separate Hyperdrive configuration for this project and records its ID in `.openeve-cloudflare.json`. Run `openeve deploy` to deploy the Worker; the CLI offers `.env.local`, another secrets file, or hidden one-by-one entry for deployment secrets. `DATABASE_URL` is not uploaded when Hyperdrive is selected. In direct mode, the CLI includes the URL as a Worker secret. Then run:

```sh
pnpm build
pnpm exec openeve deploy
```

Workers Cron uses UTC; the two daily triggers use 08:00 UTC, which is 09:00 Africa/Lagos. Keep a separate database for any deployment used to verify the agent.
