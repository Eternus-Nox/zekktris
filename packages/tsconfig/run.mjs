/**
 * Runs our TypeScript as it is, for development, tests and scripts:
 *
 *   node --import @zekktris/tsconfig/run src/index.ts
 *
 * Node takes the types away by itself. What it doesn't do is look for the
 * '.ts' that our imports leave out. (In production the API is one bundle of
 * plain JavaScript: apps/api/build.mjs.)
 */
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (err) {
      if (!/^\.\.?\//.test(specifier)) throw err;
      for (const end of ['.ts', '/index.ts']) {
        try {
          return next(specifier + end, context);
        } catch {
          // Not this one.
        }
      }
      throw err;
    }
  },
});
