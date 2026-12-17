# D1-backed Workflow World

## Direction

Treat Cloudflare D1 as the durable SQL store for a new Workflow World implementation. Reuse the local World's schema and behavior as a reference, but do not load `@workflow/world-local` unchanged.

The local World creates one SQLite file at `.workflow-data/world.db`, initializes a file-based queue auth key, and uses an in-memory queue that it reconstructs after a process restart. Its storage, streams, queue, and recovery code are coupled to the local Node process and filesystem.

D1 is also SQLite-based, but Workers access it through the asynchronous `D1Database` binding. It is not a `node:sqlite` database handle or a local file. A D1 implementation needs its own `createWorld()` factory and must implement the Workflow `World` contract against D1 operations.

## Required pieces

- **D1:** runs, ordered events, steps, waits, hooks, token ownership, and stream metadata/chunks.
- **Durable delivery:** Cloudflare Queues for work messages, with a D1 outbox and idempotent delivery because D1 writes and Queue sends do not share one transaction. A Durable Object alarm can handle delayed wakes if that gives cleaner recovery semantics.
- **Payload storage:** start with D1 for small payloads; add R2 for larger stream chunks once size behavior is measured.
- **Workflow engine:** set `WORKFLOW_VM=quickjs` for Workers. The current Node VM engine calls `node:vm`, which Cloudflare only exposes as a non-functional stub.
- **Eve build integration:** use Nitro's `cloudflare_module` preset, provide `unenv`, select/register the custom World before Eve initializes its local default, and merge the D1/Queue/R2 bindings and migrations into Wrangler config.

## First implementation slice

An initial D1 schema is in [`packages/world-d1/migrations/0001_initial.sql`](../packages/world-d1/migrations/0001_initial.sql), and [`packages/world-d1/src/store.ts`](../packages/world-d1/src/store.ts) implements the first D1 primitives for run creation and ordered event append/replay. [`packages/world-d1/d1-smoke-worker.ts`](../packages/world-d1/d1-smoke-worker.ts) exercises these primitives against Wrangler's local D1 binding. The package does not yet export the complete Workflow World interface and cannot be selected by Eve; this is an early storage slice, not a production Workflow World.

1. The exact Workflow SDK types used by Eve 1.11.0 are pinned in the package (`@workflow/world` 5.4.2 and `@workflow/core` 5.9.0); implement the required storage namespaces to that contract.
2. Extend and verify run, step, and event persistence against local D1, then implement hooks and streams.
3. Add an outbox consumer and prove a queued delivery is not lost when a Worker stops between the D1 commit and Queue send.
4. Add waits, hooks, stream reads/writes, cleanup/retention, and recovery until the SDK World contract is complete.
5. Inject the World into Eve's compiled Cloudflare Worker and exercise the health route plus a full agent turn in `workerd`.

Do not claim durable Eve sessions from a D1 table prototype alone. Queue recovery, hook ownership, ordered writes, streaming, and retry/idempotency behavior are part of the World contract.

## Cloudflare-native comparison

The Workflow repository currently contains a private experimental `@workflow/world-cloudflare` implementation. It uses one SQLite-backed Durable Object per run, with object alarms and no D1 or Cloudflare Queues. That is a useful reference for a Cloudflare-native design, but the package is not published on npm and is a different persistence choice. The separate community package `world-cloudflare` is experimental and uses Durable Objects plus R2. Keep either as a reference; this project is following the D1 direction for now.

References:

- [Eve Workflow Worlds guide](https://github.com/vercel/eve/blob/main/docs/guides/deployment/workflow-worlds.md)
- [Workflow local World source](https://github.com/vercel/workflow/blob/main/packages/world-local/src/index.ts)
- [Experimental official Cloudflare World README](https://github.com/vercel/workflow/blob/main/packages/world-cloudflare/README.md)
- [Community Cloudflare World README](https://github.com/vaishnav-mk/world-cloudflare/blob/main/packages/world-cloudflare/README.md)
