// Vercel Queues consumer: the dispatch worker. Not reachable over the public internet.
import { handleCallback } from '@vercel/queue';
import { handleJob } from '../dist/modules/dispatch.js';

export const POST = handleCallback(handleJob);
