/**
 * GATEWAY: who holds the connections. The value is COMPOSE_PROFILES, which
 * Compose and Caddy read too, so it has to mean the same to all three.
 */
import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { envSchema } from '../src/env';

const mode = (value: string | undefined) => envSchema.shape.GATEWAY.parse(value);

describe('GATEWAY', () => {
  it('is this process unless the profile is named exactly', () => {
    for (const v of [undefined, '', 'node', 'Rust-Gateway', 'rust-gateway2', ' rust-gateway', 'a, rust-gateway', 'rust']) {
      expect(mode(v), String(v)).toBe('node');
    }
    for (const v of ['rust-gateway', 'a,rust-gateway', 'rust-gateway,b']) expect(mode(v), v).toBe('external');
  });

  it('refuses to start without the Redis that carries the events', async () => {
    const run = (extra: Record<string, string>) =>
      new Promise<{ code: number | null; err: string }>((resolve) => {
        const env = {
          PATH: process.env.PATH,
          NODE_ENV: 'test',
          DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/none',
          JWT_SECRET: 'a'.repeat(40),
          JWT_REFRESH_SECRET: 'b'.repeat(40),
          GATEWAY: 'rust-gateway',
          ...extra,
        } as NodeJS.ProcessEnv;
        const args = ['--import', '@zekktris/tsconfig/run', '-e', "await import('./src/env.ts'); console.log('fine')"];
        execFile(process.execPath, ['--input-type=module', ...args], { cwd: join(__dirname, '..'), env }, (e, out, err) =>
          resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, err: out + err }),
        );
      });
    const without = await run({});
    expect(without.code).toBe(1);
    expect(without.err).toContain('needs REDIS_URL');
    const withIt = await run({ REDIS_URL: 'redis://127.0.0.1:6379' });
    expect(withIt.err).toContain('fine');
  }, 30_000);
});
