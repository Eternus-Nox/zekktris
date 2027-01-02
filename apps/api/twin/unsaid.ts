/** What may stand in no line of a log: what somebody writes, what people and
 *  their servers are called, and whatever lets somebody in. */
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Json } from './json';
import type { Request, Row } from './side';

const PRIVATE = /(name|content|bio|topic|title|description|email|token|secret|hash|code|text|pronouns|answer|reason|question|label|nickname)$/;
const LETS_IN = /token|secret|password|challenge|code/i;
/** These could stand in any sentence, so they only count as all of a value. */
const PLAIN = /^(.{1,7}|[a-z]+)$/i;

const ROOT = join(import.meta.dirname, '../../..');
let sources: string | undefined;

/** Whether one of the programs says just that whatever has happened. */
function isOurs(sentence: string): boolean {
  sources ??= globSync(['apps/api/src/**/*.ts', 'rust/crates/*/src/**/*.rs'], { cwd: ROOT }).map((file) => readFileSync(join(ROOT, file), 'utf8')).join('\n');
  return ['"', "'", '`'].some((quote) => sources!.includes(quote + sentence + quote));
}

export class Unsaid {
  private readonly texts = new Set<string>();

  /** Another world: what its people have and have written. */
  begin(tables: Map<string, Row[]>): void {
    this.texts.clear();
    for (const row of [...tables.values()].flat()) {
      for (const [column, value] of Object.entries(row)) if (PRIVATE.test(column)) this.add(value as Json);
    }
  }

  /** What came with a request, whatever it is called there. */
  sent({ headers, body }: Request): void {
    const { authorization, cookie } = headers;
    for (const one of [authorization, cookie].flat()) this.add(one?.replace(/^(\w+ |[\w-]+=)/, ''));
    if (!Buffer.isBuffer(body)) return;
    const text = body.toString();
    try {
      this.add(JSON.parse(text) as Json);
    } catch {
      for (const [, name, is] of text.matchAll(/filename="([^"\r\n]*)"|\r\n\r\n([^\r\n\0]{1,500})\r\n-/g)) this.add(name ?? is);
    }
  }

  /** What opens something that was given out. */
  said(json: Json | undefined): void {
    if (Array.isArray(json)) json.forEach((one) => this.said(one));
    else if (json && typeof json === 'object') {
      for (const [name, value] of Object.entries(json)) {
        if (LETS_IN.test(name)) this.add(value);
        else if (name !== 'error') this.said(value);
      }
    }
  }

  private add(value: Json | undefined): void {
    if (typeof value === 'string') {
      // Neither an id nor a time.
      if (value.length > 2 && !/^[\d\s.:TZ+-]*$/.test(value)) this.texts.add(value);
    } else if (value && typeof value === 'object') Object.values(value).forEach((one) => this.add(one));
  }

  /** Lines that say it all the same, each after what it says. */
  in(lines: string[]): string[] {
    return lines.flatMap((line) => {
      let said = this.saidBy(line);
      if (said !== undefined) {
        // What somebody wrote can be a part of what we say anyway.
        const [all, sentence] = /"msg":("(?:[^"\\]|\\.)*")/.exec(line) ?? [];
        if (all && isOurs(JSON.parse(sentence!) as string)) said = this.saidBy(line.replace(all, '"msg":""'));
      }
      return said === undefined ? [] : [`${said}: ${line}`];
    });
  }

  private saidBy(line: string): string | undefined {
    const values = new Set([...line.matchAll(/"((?:[^"\\]|\\.)*)"(?!:)/g)].map(([, value]) => value));
    return [...this.texts].find((text) => {
      const written = JSON.stringify(text).slice(1, -1);
      return values.has(written) || (!PLAIN.test(written) && line.includes(written));
    });
  }
}
