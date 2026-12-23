/** `pnpm db:migrate`: brings the database at DATABASE_URL up to date. */
import { runMigrations } from '../src/migrate';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}
console.log('▶ Running database migrations…');
try {
  const { durationMs } = await runMigrations(url);
  console.log(`✓ Migrations applied in ${durationMs} ms`);
} catch (err) {
  console.error('✗ Migration failed:', err);
  process.exit(1);
}
