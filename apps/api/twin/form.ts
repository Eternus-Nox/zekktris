/** Forms with files in them, as browsers and phones send them. */
import type { Options } from './twin';

export interface Part {
  name: string;
  /** With a name of its own it is a file. */
  file?: string;
  type?: string;
  is: Buffer | string;
}

export const BOUNDARY = '---the-end-of-a-part-of-the-twin-run---';
export const FORM = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` };

/** The way browsers write it. */
export function form(...parts: Part[]): Options {
  const escaped = (text: string) => text.replaceAll('\n', '%0A').replaceAll('\r', '%0D').replaceAll('"', '%22');
  return written(...parts.map(({ name, file, type, is }): [string, Buffer | string] => [
    `Content-Disposition: form-data; name="${escaped(name)}"${file === undefined ? '' : `; filename="${escaped(file)}"`}${type === undefined ? '' : `\r\nContent-Type: ${type}`}`,
    is,
  ]));
}

/** With the lines above each part just as they are given, in Latin-1. */
export function written(...parts: Array<[lines: string, is: Buffer | string]>): Options {
  const pieces = parts.flatMap(([lines, is]) => [Buffer.from(`--${BOUNDARY}\r\n${lines}\r\n\r\n`, 'latin1'), Buffer.from(is as string), Buffer.from('\r\n')]);
  return { headers: FORM, raw: Buffer.concat([...pieces, Buffer.from(`--${BOUNDARY}--\r\n`)]) };
}
