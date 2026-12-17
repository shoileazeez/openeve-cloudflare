import { WorkerEntrypoint } from 'cloudflare:workers';
import { FLOW_PATH } from './constants.js';
import { drainOutbox } from './index.js';
import { DeliveryResult } from './enums.js';
import type { Delivery, DeliveryOutcome, WorldEnv } from './types.js';

export { QueueShard } from './queue/queue-shard.js';
export { Runner } from './runner/runner.js';
export { WorldStore } from './store/world-store.js';
export { RunStreams } from './streams/run-streams.js';

type WorkerEnv = WorldEnv;
type Consumer = WorldEnv['CONSUMER'];
type WorkerFetch = { fetch(request: Request): Promise<Response> | Response };

/** Worker Entrypoint used by QueueShard RPC to deliver durable Workflow jobs. */
export class QueueConsumer extends WorkerEntrypoint<WorkerEnv> implements Consumer {
  latestDeploymentId(): Promise<string> {
    return Promise.resolve(this.env.DEPLOYMENT_ID);
  }

  async invoke(delivery: Delivery): Promise<{ status: number; body: string }> {
    const response = await this.mainWorker().fetch(this.toFlowRequest(delivery));
    return { status: response.status, body: await response.text() };
  }

  consume(deliveries: Delivery[]): Promise<DeliveryOutcome[]> {
    return Promise.all(deliveries.map(async (delivery) => {
      try {
        if (delivery.body.targetDeployment && delivery.body.targetDeployment !== this.env.DEPLOYMENT_ID) {
          return { kind: DeliveryResult.Failed, error: `Deployment ${delivery.body.targetDeployment} is unavailable` };
        }
        const response = await this.mainWorker().fetch(this.toFlowRequest(delivery));
        if (!response.ok) {
          const error = await response.text();
          return { kind: DeliveryResult.Failed, error: `Workflow flow returned ${response.status}: ${error}` };
        }
        const value = await response.json() as { timeoutSeconds?: unknown };
        return typeof value.timeoutSeconds === 'number' && Number.isFinite(value.timeoutSeconds) && value.timeoutSeconds >= 0
          ? { kind: DeliveryResult.Wake, seconds: value.timeoutSeconds }
          : { kind: DeliveryResult.Done };
      } catch (error) {
        return { kind: DeliveryResult.Failed, error: String(error) };
      }
    }));
  }

  private mainWorker(): WorkerFetch {
    const exports = this.ctx.exports as unknown as Record<string, unknown>;
    return exports.default as WorkerFetch;
  }

  private toFlowRequest(delivery: Delivery): Request {
    const body = delivery.body;
    return new Request(`https://internal${FLOW_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-vqs-queue-name': body.queueName,
        'x-vqs-message-id': delivery.id,
        'x-vqs-message-attempt': String(delivery.attempt),
        ...(delivery.deliveryCount === undefined ? {} : { 'x-vqs-delivery-count': String(delivery.deliveryCount) }),
        'x-vqs-created-at': String(delivery.enqueuedAt),
        'x-workflow-invocation-started-at': String(Date.now()),
      },
      body: body.encoded,
    });
  }
}

export async function scheduled(env: Pick<WorldEnv, 'WORLD_STORE' | 'QUEUE_SHARD'>): Promise<number> {
  return drainOutbox(env);
}
