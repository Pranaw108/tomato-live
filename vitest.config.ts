import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 60_000,
    env: {
      EVAL_ENABLED: 'true',
      DATABASE_URL: 'postgres://postgres:tomato@127.0.0.1:55470/tomato_test',
      REDIS_URL: 'redis://127.0.0.1:56390/1',
      ANTHROPIC_API_KEY: '',
      SWEEP_MS: '500',
    },
  },
});
