import { it } from 'vitest';
import { TARGET } from './settings';

/**
 * A scenario Rust must pass and Node is known to fail. On Node it has to fail an
 * expectation. If anything else goes wrong it is an ordinary failure, and so it
 * is when Node suddenly passes: then use a plain `it`.
 */
export function itFailsOnNode(name: string, scenario: () => Promise<void>, ms?: number): void {
  if (TARGET !== 'node') return void it(name, scenario, ms);
  it(
    `${name} [known bug in Node]`,
    async () => {
      const failure = await scenario().then(
        () => new Error('Node passes this now: make it a plain it()'),
        (error: unknown) => error,
      );
      if (!(failure instanceof Error && failure.name === 'AssertionError')) throw failure;
    },
    ms,
  );
}
