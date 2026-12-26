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
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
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

/**
 * When the database ends a connection in the middle of a transaction,
 * postgres 3.4.11 goes on using it. The next statement then ends the whole
 * process, or, if somebody else has the connection by now, is carried out
 * outside of any transaction. What stands here for index.js refuses it.
 *
 * For connection.js, where a new connection found what the old one had left:
 *   - an answer that was cut off in its middle: the first one on the new
 *     connection began with as many empty rows;
 *   - the error of the last question, which the first one got too;
 *   - a write that was planned and called off: nothing was sent any more;
 *   - after a reset, questions still to be sent (the `rollback` of a
 *     transaction): they waited for ever, and all later ones behind them.
 */
const mends = {
  'index.js': [
    ['      , prepare = null\n', '      , prepare = null\n      , lost = null\n'],
    [
      'connection.onclose = reject)',
      'connection.onclose = e => {\n          lost = e\n          while (queries.length)\n            queries.shift().reject(e)\n          reject(e)\n        })',
    ],
    ['uncaughtError || (uncaughtError = e))\n', 'uncaughtError || (uncaughtError = e))\n        if (lost)\n          return q.reject(lost)\n'],
  ],
  'connection.js': [
    [
      '    clearImmediate(nextWriteTimer)\n    socket.removeListener(',
      '    clearImmediate(nextWriteTimer)\n    chunk = nextWriteTimer = null\n    rows = 0\n    socket.removeListener(',
    ],
    ['    !hadError && (query || sent.length) && error(', '    ;(query || sent.length) && error('],
    ['    closedTime = performance.now()\n', '    query = results = errorResponse = null\n    closedTime = performance.now()\n'],
  ],
};
const mended = new Set();
const mendPostgres = {
  name: 'mend postgres',
  load(id) {
    const file = /[\\/]postgres[\\/]src[\\/](index|connection)\.js$/.test(id) && basename(id);
    if (!file) return null;
    let code = readFileSync(id, 'utf8');
    for (const [before, after] of mends[file]) {
      if (code.split(before).length !== 2) throw new Error('postgres is another one now: see whether it still needs this');
      code = code.replace(before, after);
    }
    mended.add(file);
    return code;
  },
};

for (const [name, source] of Object.entries(programs)) {
  await build({
    input: here(source),
    platform: 'node',
    plugins: [mendPostgres],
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
if (mended.size !== 2) throw new Error('postgres was not mended: it lies somewhere else now');
cpSync(here('../../packages/db/migrations'), here('dist/migrations'), { recursive: true });
writeFileSync(here('dist/package.json'), '{ "private": true, "type": "module" }\n');
