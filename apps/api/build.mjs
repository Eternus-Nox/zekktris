/**
 * Turns the API into plain JavaScript for production: `pnpm build`
 *
 *   dist/bin/index.js          the server
 *   dist/bin/create-admin.js   and the other commands of `zekktris` in the image
 *   dist/migrations/           the SQL files (packages/db/src/migrate.ts looks
 *                              for them next to the folder it runs from)
 *
 * Each program has everything it needs, our own packages and other people's:
 * the image has no node_modules. The server starts in a third of a second and
 * takes half the memory it takes from the sources.
 */
import { cpSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'rolldown';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
rmSync(here('dist'), { recursive: true, force: true });

const programs = {
  index: 'src/index.ts',
  check: 'scripts/check.ts',
  'create-admin': 'scripts/create-admin.ts',
  'reencrypt-fields': 'scripts/reencrypt-fields.ts',
  'vapid-keys': 'scripts/vapid-keys.ts',
  'voice-health': 'scripts/voice-health.ts',
  migrate: '../../packages/db/scripts/migrate.ts',
};

for (const [name, source] of Object.entries(programs)) {
  await build({
    input: here(source),
    platform: 'node',
    // In one piece: what runs first stays what runs first.
    output: {
      file: here(`dist/bin/${name}.js`),
      codeSplitting: false,
      // For the lines in a stack trace. The sources themselves stay out.
      sourcemap: true,
      sourcemapExcludeSources: true,
    },
    onLog(level, log, next) {
      // Anything else that is worth a warning breaks later, on somebody's server.
      if (level === 'warn' && log.code !== 'INEFFECTIVE_DYNAMIC_IMPORT') throw new Error(`${log.code}: ${log.message}`);
      if (level !== 'warn') next(level, log);
    },
  });
}
cpSync(here('../../packages/db/migrations'), here('dist/migrations'), { recursive: true });
writeFileSync(here('dist/package.json'), '{ "private": true, "type": "module" }\n');
