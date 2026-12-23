/**
 * Where a program of ours from rust/ is: in the image, or where cargo puts it on
 * a machine that runs from source. A variable named like the program (ZK_MEDIA,
 * ZK_SERVER) says it is there and nowhere else.
 */
import { accessSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The profile each is built with (rust/Cargo.toml). */
const PROFILE = { 'zk-media': 'release', 'zk-server': 'server' };

export function rustProgram(name: keyof typeof PROFILE): string | null {
  const given = process.env[name.toUpperCase().replace('-', '_')];
  const places = given
    ? [given]
    : [`/usr/local/bin/${name}`, fileURLToPath(new URL(`../../../../rust/target/${PROFILE[name]}/${name}`, import.meta.url))];
  return places.find(canRun) ?? null;
}

function canRun(program: string): boolean {
  try {
    accessSync(program, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
