/**
 * The checks the api makes when it starts, database migrations included,
 * without starting it:
 *
 *   docker compose run --rm --entrypoint zekktris api check
 *
 * --settings looks at .env only: no database, no network, no change.
 */

import { parseArgs } from 'node:util';
import { runStartupChecks } from '../src/startup-checks';

const { values } = parseArgs({ options: { settings: { type: 'boolean' } } });
await runStartupChecks({ settingsOnly: values.settings });
// The database's connections would keep it open.
process.exit(0);
