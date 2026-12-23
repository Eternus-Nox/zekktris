import { defineConfig } from 'vitest/config';

/** The gateway conformance suite: see test/conformance/README.md. */
export default defineConfig({
  test: {
    include: [
      process.env.ZK_CONFORM_SLOW
        ? 'test/conformance/*.conf.ts'
        : 'test/conformance/!(*.slow).conf.ts',
    ],
    globalSetup: ['test/conformance/rig/global-setup.ts'],
    setupFiles: ['test/conformance/rig/setup.ts'],
    // A process per file, and as many at a time as Postgres has room for: see
    // SEATS in rig/databases.ts.
    pool: 'forks',
    poolOptions: { forks: { minForks: 1, maxForks: 4 } },
    maxConcurrency: 20,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    cache: false,
  },
});
