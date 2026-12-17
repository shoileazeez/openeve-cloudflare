import { createD1Store, type D1Database } from './src/index.ts';

interface Env {
  WORKFLOW_DB: D1Database;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/smoke') {
      return new Response('not found', { status: 404 });
    }

    const store = createD1Store(env.WORKFLOW_DB);
    const runId = `smoke-${crypto.randomUUID()}`;
    await store.createRun({ runId, workflowName: 'd1-smoke' });
    const first = await store.appendEvent({
      runId,
      eventType: 'smoke.created',
      payload: { order: 1 },
    });
    const second = await store.appendEvent({
      runId,
      eventType: 'smoke.completed',
      payload: { order: 2 },
    });
    const events = await store.listEvents(runId);

    return Response.json({ runId, first, second, events });
  },
};
