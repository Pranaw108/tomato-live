const num = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const isProd = process.env.NODE_ENV === 'production';

function secret(name: string, devValue: string): string {
  const value = process.env[name];
  if (value) return value;
  if (isProd) throw new Error(`${name} must be set in production`);
  return devValue;
}

export const config = {
  serverless: Boolean(process.env.VERCEL),
  port: num('PORT', 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://postgres:tomato@127.0.0.1:55470/tomato',
  redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:56390',
  jwtSecret: secret('JWT_SECRET', 'dev-only-jwt-secret'),
  webhookSecret: secret('WEBHOOK_SECRET', 'whsec_aiopen_r2_test'),
  adminEmail: process.env.ADMIN_EMAIL,
  adminPassword: process.env.ADMIN_PASSWORD,
  evalEnabled: process.env.EVAL_ENABLED === 'true',
  offerTtlSeconds: num('OFFER_TTL_SECONDS', 30),
  riderOfflineSeconds: num('RIDER_OFFLINE_SECONDS', 60),
  dispatchRadiusKm: num('DISPATCH_RADIUS_KM', 5),
  sweepMs: num('SWEEP_MS', 3000),
  workerConcurrency: num('WORKER_CONCURRENCY', 10),
  rateLimitPerMinute: num('RATE_LIMIT_PER_MINUTE', 6000),
  anthropicApiKey: process.env.ANTHROPIC_API_KEY,
  aiModel: process.env.AI_MODEL ?? 'claude-opus-5-6',
};
