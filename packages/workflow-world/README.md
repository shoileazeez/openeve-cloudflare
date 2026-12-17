# Eve Cloudflare Workflow World

This package implements the Workflow SDK `World` contract used by Eve 1.11.0. It stores run state,
ordered events, steps, hooks, waits, stream chunks, snapshots, indexes, and queue state in SQLite
Durable Objects. R2 holds large payloads and dead letters. DO alarms deliver jobs; the Worker's Cron
handler drains the recovery outbox. The package targets `@workflow/core` 5.9.0 and
`@workflow/world` 5.4.2, the versions resolved by the Eve sample.

`createWorld()` is the package factory. `src/worker.ts` exports the Durable Object classes, the
queue service entrypoint, and the scheduled recovery handler for the adapter's generated Worker.
The adapter owns those bindings and build integrations; a consuming Eve project's `agent.ts` is
not modified by the adapter CLI.

This implementation is based on the Apache-2.0 `world-cloudflare` 0.2.1 project. Its license is
retained in this directory. The fork pins Eve's Workflow SDK contract and adds the adapter's Eve
queue entrypoint and generated Worker integration.

Build with `pnpm --filter @openeve-cloudflare/workflow-world build` and verify types with
`pnpm --filter @openeve-cloudflare/workflow-world typecheck`.

## Cloudflare bindings

The generated Worker needs SQLite Durable Objects `WORLD_STORE`, `QUEUE_SHARD`, `RUN_STREAMS`, and
`RUNNER`; R2 buckets `DLQ` and `PAYLOADS`; and `CONSUMER` and `SELF` service bindings. A one minute
Cron calls `scheduled()` to drain recovery work. Durable Object SQLite migrations must be declared
for all four classes.
