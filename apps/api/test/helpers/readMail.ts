/**
 * Reads a mail back, for tests: the counterpart to lib/mime.ts, written from
 * the RFCs and not from it. Throws on whatever isn't right.
 */

export interface ReadMail {
  /** The header fields as they stand there, only unfolded. */
  fields: Array<[name: string, value: string]>;
  /** The value of the one field with this name, in plain text. */
  header: (name: string) => string;
  text: string;
  html: string | null;
}

/** RFC 2047 6.2: the space between two encoded words doesn't count. */
function decodeWords(value: string): string {
  return value
    .replace(/(=\?[^\s?]+\?[bq]\?[^\s?]*\?=)\s+(?==\?)/gi, '$1')
    .replace(
      /=\?([^\s?]+)\?([bq])\?([^\s?]*)\?=/gi,
      (word, charset: string, way: string, data: string) => {
        if (word.length > 75) throw new Error(`an encoded word of ${word.length}`);
        const bytes =
          way.toLowerCase() === 'b'
            ? fromBase64(data)
            : fromQuotedPrintable(data.replace(/_/g, ' '));
        return inCharset(charset, bytes);
      },
    );
}

const inCharset = (charset: string, bytes: Buffer): string =>
  new TextDecoder(charset, { fatal: true, ignoreBOM: true }).decode(bytes);

function fromBase64(data: string): Buffer {
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data.replace(/\s/g, '')) throw new Error('not base64');
  return bytes;
}

function fromQuotedPrintable(data: string): Buffer {
  const joined = data.replace(/=\r\n/g, '');
  if (/=(?![0-9A-F]{2})/.test(joined)) throw new Error('not quoted-printable');
  const bytes = joined.replace(/=(..)/g, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
  return Buffer.from(bytes, 'latin1');
}

function splitHeaders(part: string): { fields: Array<[string, string]>; body: string } {
  const end = part.indexOf('\r\n\r\n');
  if (end === -1) throw new Error('no end to the headers');
  const fields = part
    .slice(0, end)
    .replace(/\r\n(?=[ \t])/g, '')
    .split('\r\n')
    .map((line): [string, string] => {
      const field = /^([!-9;-~]+):(.*)$/.exec(line);
      if (!field) throw new Error(`not a header field: ${line}`);
      return [field[1]!, field[2]!.trim()];
    });
  return { fields, body: part.slice(end + 4) };
}

const only = (fields: Array<[string, string]>, name: string): string => {
  const found = fields.filter(([n]) => n.toLowerCase() === name.toLowerCase());
  if (found.length !== 1) throw new Error(`${found.length} times ${name}`);
  return found[0]![1];
};

function readPart(part: string): { type: string; text: string } {
  const { fields, body } = splitHeaders(part);
  const [, type = '', charset = ''] =
    /^([^;\s]+);\s*charset="?([^";\s]+)"?$/.exec(only(fields, 'Content-Type')) ?? [];
  const way = only(fields, 'Content-Transfer-Encoding').toLowerCase();
  if (way === 'quoted-printable' && body.split('\r\n').some((l) => l.length > 76)) {
    throw new Error('a line of quoted-printable is too long');
  }
  const bytes =
    way === 'base64'
      ? fromBase64(body)
      : way === 'quoted-printable'
        ? fromQuotedPrintable(body)
        : Buffer.from(body, 'latin1');
  return { type, text: inCharset(charset, bytes) };
}

export function readMail(message: string): ReadMail {
  if (/[^\x00-\x7f]/.test(message)) throw new Error('not ASCII');
  if (/\r(?!\n)|(?<!\r)\n/.test(message)) throw new Error('half a line break');
  const { fields, body } = splitHeaders(message);
  const boundary = /^multipart\/alternative;\s*boundary="([^"]+)"$/.exec(
    only(fields, 'Content-Type'),
  );
  const mail = { fields, header: (name: string) => decodeWords(only(fields, name)) };
  if (!boundary) return { ...mail, text: readPart(message).text, html: null };
  // The line break before a boundary is part of it (RFC 2046 5.1.1).
  const [before, ...parts] = `\r\n${body}`.split(`\r\n--${boundary[1]}`);
  if (before !== '' || parts.at(-1) !== '--\r\n') throw new Error('not between the boundaries');
  const [text, html, ...more] = parts.slice(0, -1).map((p) => readPart(p.replace(/^\r\n/, '')));
  if (text?.type !== 'text/plain' || html?.type !== 'text/html' || more.length > 0) {
    throw new Error('not a text and its HTML');
  }
  return { ...mail, text: text.text, html: html.text };
}
