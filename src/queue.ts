import { send } from '@vercel/queue';
import { Queue, Worker } from 'bullmq';
import { config } from './config.js';
import { createRedis } from './redis.js';

/** BullMQ with a long-running worker, or Vercel Queues where nothing stays running. */
export type Job = { kind: 'dispatch'; orderId: string } | { kind: 'expire'; offerId: string };

export const TOPIC = 'dispatch';

let queue: Queue<Job> | undefined;
const getQueue = () =>
  (queue ??= new Queue<Job>(TOPIC, {
    connection: createRedis(),
    defaultJobOptions: { removeOnComplete: true, removeOnFail: 100, attempts: 3, backoff: { type: 'fixed', delay: 500 } },
  }));

export async function enqueue(job: Job, delaySeconds = 0): Promise<void> {
  if (config.serverless) await send(TOPIC, job, delaySeconds ? { delaySeconds } : {});
  else await getQueue().add(job.kind, job, { delay: delaySeconds * 1000 });
}

/** Local and Docker only. On Vercel, api/queue.js is the consumer. */
export function consume(handle: (job: Job) => Promise<void>): () => Promise<void> {
  const worker = new Worker<Job>(TOPIC, ({ data }) => handle(data), {
    connection: createRedis(),
    concurrency: config.workerConcurrency,
  });
  worker.on('failed', (job, err) => console.error('dispatch job failed', job?.data, err));
  return async () => {
    await worker.close();
    await queue?.close();
    queue = undefined;
  };
}
