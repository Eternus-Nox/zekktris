/**
 * The API refuses to start on the placeholder secrets from .env.example.
 *
 * The JWT placeholders are 35 and 45 characters and differ, so they passed
 * the old checks (>= 32 chars, distinct). A by-hand `cp .env.example .env`
 * that skipped "replace these" ran with a signing key anyone can read in the
 * repo: forge a token for any user id, admins included.
 */
import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { placeholderSecrets, placeholderSecretsMessage } from '../src/env';

const EXAMPLE = {
  JWT_SECRET: 'replace-with-32-bytes-of-random-hex',
  JWT_REFRESH_SECRET: 'replace-with-different-32-bytes-of-random-hex',
  DATABASE_URL: 'postgres://commune:change-me-to-a-long-random-string@db:5432/commune',
};

const REAL = {
  JWT_SECRET: '4f0c3b9a1e7d2c5b8a6f9e0d1c2b3a4f5e6d7c8b9a0f1e2d3c4b5a6f7e8d9c0b',
  JWT_REFRESH_SECRET: 'b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9',
  DATABASE_URL: 'postgres://commune:9c1e4b7a2d5f8c3e6b9a1d4f7c2e5b8a0d3f6c9e@db:5432/commune',
};

describe('placeholderSecrets', () => {
  it('flags all three .env.example values', () => {
    expect(placeholderSecrets(EXAMPLE)).toEqual(['JWT_SECRET', 'JWT_REFRESH_SECRET', 'DB_PASSWORD']);
  });

  it('passes real random values, hex or base64', () => {
    expect(placeholderSecrets(REAL)).toEqual([]);
    expect(
      placeholderSecrets({
        JWT_SECRET: 'q3Jx9vT2mZ8kL1pW6sR4nH7cB0yF5dG2aE9uK3oI8tY=',
        JWT_REFRESH_SECRET: 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5=',
        DATABASE_URL: 'postgres://commune:exchangemeeting-at-noon-2026@db:5432/commune',
      }),
    ).toEqual([]);
  });

  it('flags anything written like a placeholder', () => {
    for (const value of [
      'CHANGE_ME_CHANGE_ME_CHANGE_ME_CHANGE_ME',
      'changeme-changeme-changeme-changeme-1234',
      'please-change-me-before-going-live-thanks',
      'Replace-With-A-Long-Random-Secret-Value-Here',
      'replace_with_32_bytes_of_random_hex_please',
    ]) {
      expect(placeholderSecrets({ ...REAL, JWT_SECRET: value })).toEqual(['JWT_SECRET']);
    }
  });

  it('reads DB_PASSWORD out of DATABASE_URL, percent-encoded or not', () => {
    expect(
      placeholderSecrets({ ...REAL, DATABASE_URL: 'postgres://commune:change%2Dme%2Dnow@db:5432/commune' }),
    ).toEqual(['DB_PASSWORD']);
    expect(placeholderSecrets({ ...REAL, DATABASE_URL: 'postgres://commune@db:5432/commune' })).toEqual([]);
    expect(placeholderSecrets({ ...REAL, DATABASE_URL: 'postgres:///commune' })).toEqual([]);
  });

  it('says what to do, including the database step', () => {
    const message = placeholderSecretsMessage(['JWT_SECRET', 'DB_PASSWORD'], EXAMPLE.DATABASE_URL);
    expect(message).toContain('JWT_SECRET');
    expect(message).toContain('openssl rand -hex 32');
    expect(message).toContain('openssl rand -hex 24');
    expect(message).toContain(`ALTER USER commune PASSWORD`);
    expect(message).not.toContain(EXAMPLE.JWT_SECRET);
  });
});

describe('startup', () => {
  /** Load src/env.ts in a fresh process the way the server does. */
  function loadEnv(env: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
    const apiDir = join(__dirname, '..');
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        ['--import', '@zekktris/tsconfig/run', '--input-type=module', '-e', "await import('./src/env.ts')"],
        { cwd: apiDir, env: { PATH: process.env.PATH ?? '', NODE_ENV: 'production', ...env }, timeout: 60_000 },
        (err, _stdout, stderr) => {
          const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
          resolve({ code, stderr });
        },
      );
    });
  }

  it('exits 1 with the explanation on the .env.example secrets, and starts on real ones', async () => {
    const refused = await loadEnv(EXAMPLE);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('Refusing to start');
    expect(refused.stderr).toContain('JWT_SECRET, JWT_REFRESH_SECRET, DB_PASSWORD');

    const started = await loadEnv(REAL);
    expect(started.stderr).not.toContain('✗');
    expect(started.code).toBe(0);
  });
});
