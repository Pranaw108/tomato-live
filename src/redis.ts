import { Redis } from 'ioredis';
import { config } from './config.js';

export function createRedis(): Redis {
  // BullMQ workers require maxRetriesPerRequest: null.
  const client = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  client.on('error', (err) => console.error('redis error', err.message));
  return client;
}

export const redis = createRedis();
