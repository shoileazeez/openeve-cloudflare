# Eve on Cloudflare Workers: runtime compatibility

This adapter targets the Eve agent runtime on Cloudflare Workers. It does not run `eve deploy`, `withEve`, a Vercel Function, or a Node server. Eve's framework and authored agent code remain Eve code; the adapter changes the host build output and runtime entrypoint.

## Vercel runtime services and the Cloudflare path

| Eve capability | Vercel hosted behavior | Cloudflare Worker path | Binding policy |
| --- | --- | --- | --- |
| Sessions, streams, approvals, workflow resumption | Vercel Workflow | QuickJS Workflow World on Durable Objects and R2, with an internal Worker service entrypoint and a recovery Cron | Adapter-owned Durable Objects, R2, service binding, and recovery Cron are required by the runtime. |
| Static Eve schedules | Vercel Schedules | Eve's Nitro `scheduled` handler, invoked by Cloudflare Cron; authored Eve schedules remain the source of the trigger expressions | Only authored Eve schedules add their own Cron expressions. The adapter also keeps a five-minute recovery Cron for durable workflow runs. |
| Dynamic Eve schedules | Vercel Schedules/Queues with an Eve delivery route | When opted in, the CLI selects the adapter Durable Object provider and generates a temporary one-minute Eve dispatcher schedule for the build. It calls Eve's schedule client so Eve supplies a live delivery target; no Vercel schedule API is used. | Dynamic collections under `agent/schedules/` trigger a CLI choice. Use `--dynamic-schedules=cloudflare` or `--dynamic-schedules=custom`; no source provider import or dispatcher schedule is needed for Cloudflare. |
| Sandboxed bash and file tools | Vercel Sandbox by default | Explicit choice: no sandbox, Cloudflare Containers, SandScale, or Vercel Sandbox | No-sandbox projects get no container binding or sandbox source. Container bindings and Docker output are added only for `--sandbox=cloudflare`. |
| Model access by AI Gateway OIDC | Vercel project OIDC | `AI_GATEWAY_API_KEY` secret; direct provider keys remain authored by the project | No binding is added. Store keys in `.env.local` for local Wrangler or Cloudflare Worker secrets for deployment. |
| PostgreSQL, D1, Redis, and other application storage | User's selected integration/service | PostgreSQL projects choose a dedicated project-owned Hyperdrive config or a direct URL Worker secret. Direct TCP Postgres is supported; Hyperdrive is recommended for pooling. Other clients and bindings remain project-authored. | Hyperdrive is created only when selected. Direct mode generates no `HYPERDRIVE` binding and uploads the URL as a Worker secret. |
| Eve workflow delivery queue | Vercel Workflow's internal delivery queue | Durable Object queue shards, an internal Worker runner, and the `CONSUMER` service binding | These are generated as part of the Workflow World SDK because Eve workflows require them. |
| Cloudflare Queues | Optional application messaging service | User-authored queue producers and consumers can use Cloudflare Queues independently | The adapter does not generate native Queues for Eve workflow delivery. Add native Queues only when application code uses them. |
| Tracing and logs | Vercel Agent Runs | Cloudflare Worker logs; Eve OpenTelemetry configuration remains application-authored | No observability exporter is silently installed. Configure an OTLP provider if the project needs a trace backend. |
| Vercel Connect / OAuth integrations | Vercel Connect credential broker | Integration-specific: portable API tokens work as Worker secrets; Vercel Connect itself remains an external service | The adapter does not add a Vercel binding. Review each integration and choose its supported auth mode. |
| `withEve`, Next.js hosting, Vercel project env, Vercel deployment lifecycle | Vercel build/deploy integration | Not part of a Cloudflare Worker-only Eve deployment | Use the adapter CLI and the Worker's own bindings/secrets. |

Eve's runtime allows authored tools, channels, connections, and schedules to keep their own database and service choices. Cloudflare compatibility does not mean replacing Postgres with D1 or Redis with a Durable Object.

## Scheduling behavior

Cloudflare Cron evaluates expressions in UTC. Static schedule expressions from Eve are copied into the generated Wrangler configuration. For a stable 09:00 Africa/Lagos schedule, use `08:00 UTC`; Nigeria does not observe daylight saving time.

Dynamic schedule collections are opt-in at build time. When the CLI detects `defineDynamicSchedules()` under `agent/schedules/`, select `cloudflare` in its prompt or pass `--dynamic-schedules=cloudflare`; the build temporarily generates the one-minute Eve dispatcher and switches Eve's default dynamic provider to the adapter's Durable Object provider. `--dynamic-schedules=custom` keeps the providers explicitly authored by the project. The Cloudflare provider stores payloads in a Durable Object and invokes Eve's live delivery callback from the dispatcher. It supports UTC cron expressions and one-time UTC times at minute precision.

Local Wrangler does not run Cron on the wall clock by default. `openeve start --schedule-delay=5` waits for the server to become ready, then triggers its first project Cron expression after five minutes. `openeve schedule-test --cron="..."` invokes the local scheduled handler immediately through Wrangler's test route. Those commands exercise the same generated Worker scheduled handler as Cloudflare Cron.

## What must be configured per project

- Put AI Gateway and tool/connection credentials in `.env.local` for local use and Cloudflare secrets for deployment.
- For PostgreSQL, choose Hyperdrive or direct mode during `openeve build`. Hyperdrive creates a dedicated config for the selected database; `DATABASE_URL` is used locally and omitted from deployment secrets. Direct mode creates no Hyperdrive binding and uses the URL as a Worker secret.
- During deploy, select `.env.local`, a secrets file, or hidden per-value entry. Only names referenced by Eve source are uploaded; existing Worker secrets are retained when no new values are selected.
- Leave existing D1, Redis, Postgres, queue, and other application bindings in the Eve project. The adapter merges its runtime requirements into the generated output.
- Select a sandbox only when the Eve project uses sandbox-backed tools. Cloudflare Containers need Docker support locally (WSL on Windows); the other backends are separate user choices.
- Replace Eve's placeholder route auth with the application's intended auth policy before exposing a production Worker.

## Known runtime boundaries

- Cloudflare Worker APIs are not a full Node server. A package that needs unsupported Node APIs, native binaries, arbitrary subprocesses, or unrestricted filesystem access may need a Cloudflare-compatible alternative.
- Cloudflare Cron has minute precision and UTC timing. Eve schedules with a non-UTC timezone need conversion before deployment.
- SandScale and Vercel Sandbox execute outside the Worker and need their own credentials/network access. A Cloudflare-only deployment can still use the selected custom backend, but the execution itself is remote to that provider.
- Cloudflare Worker logs replace Vercel Agent Runs unless the project configures another OpenTelemetry destination.
