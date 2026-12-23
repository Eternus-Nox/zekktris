/**
 * What of the server no story has reached. V8 writes down which stretches of
 * the source were carried out; Node takes the types away without moving
 * anything, so its positions are those in our files.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

interface Script {
  url: string;
  functions: Array<{ functionName: string; ranges: Array<{ startOffset: number; endOffset: number; count: number }> }>;
}

/** The lines, by file, that were passed over in functions that did run.
 *  `files`: paths below `src`. */
export async function unreached(folder: string, dir: string, files: string[]): Promise<Map<string, string[]>> {
  const scripts: Script[] = [];
  for (const file of await readdir(folder)) {
    scripts.push(...(JSON.parse(await readFile(join(folder, file), 'utf8')) as { result: Script[] }).result);
  }
  const missed = new Map<string, string[]>();
  for (const file of files) {
    const path = join(dir, 'src', file);
    const source = await readFile(path, 'utf8');
    const reached = new Uint8Array(source.length).fill(1);
    // Outer ones first, so an inner one has the last word.
    for (const { functions } of scripts.filter(({ url }) => url === pathToFileURL(path).href)) {
      for (const { ranges } of functions) {
        // A function that never ran is another matter: some route not in any story.
        const never = ranges.length === 1 && ranges[0]!.count === 0;
        for (const { startOffset, endOffset, count } of ranges) reached.fill(never ? 2 : Math.min(count, 1), startOffset, endOffset);
      }
    }
    const lines: string[] = [];
    let at = 0;
    for (const [i, line] of source.split('\n').entries()) {
      const code = line.replace(/\/\/.*/, '');
      const missing = [...code].some((char, column) => /[\w'"`]/.test(char) && reached[at + column] === 0);
      if (missing && !/^\s*(\*|\/\*)/.test(line)) lines.push(`${i + 1}: ${line.trim()}`);
      at += line.length + 1;
    }
    missed.set(file, lines);
  }
  return missed;
}
