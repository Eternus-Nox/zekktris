/**
 * Building the mails the server sends
 * -----------------------------------
 * One sender, one recipient, a subject and a text, which can come in HTML as
 * well: RFC 5322 for the message, RFC 2045 and 2046 for its parts, RFC 2047
 * for subjects and names that aren't plain ASCII. What comes out is ASCII in
 * short lines that end in CRLF, so every mail server takes it as it is.
 *
 * People choose their own address, and it ends up in the commands to the mail
 * server as well as in the message. So it has to look like the address of a
 * real mailbox: letters, digits and the signs of a Dot-string (RFC 5321 4.1.2)
 * before the @, a domain name after it. Not taken, on purpose:
 *  - quotes before the @ ("a b"@example.com). Nobody has such an address, and
 *    mail programs disagree on where it ends, which has sent mail to someone
 *    else before.
 *  - letters outside ASCII before the @ (RFC 6531). The app's own check has
 *    none of them (lib/validation.ts), and many mail servers don't either.
 *  - numbers in place of a domain, lists and groups of addresses.
 * Attachments, Cc and the like are left out because the app sends none.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { domainToASCII } from 'node:url';

export interface Mail {
  /** An address, with a name if wanted: `Zekktris <no-reply@example.com>`. */
  from: string;
  /** One address, nothing else. */
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/** What the mail server gets: the two addresses for its commands, and the
    message. All of it is ASCII. */
export interface Letter {
  from: string;
  to: string;
  message: string;
}

/** RFC 5321 4.5.3.1.3: 256 with the brackets around it. */
const ADDRESS_MAX = 254;
/** RFC 2047 allows 76 characters a line, the name of the field included. */
const LINE_MAX = 76;
/** Bytes per encoded word. In base64, and with what goes around them, that is
    64 characters: the most that fits behind "Subject: ". */
const WORD_BYTES = 39;

const LOCAL_PART = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
/** The last part starts with a letter, as in every real domain: with a number
    it would pass for an IP address. */
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The address as mail servers know it. The error is without it: it must not
    get into a log. */
function checkAddress(written: string): string {
  const [, local = '', host = ''] = /^([^@]+)@([^@]+)$/.exec(written) ?? [];
  let domain = host.toLowerCase();
  // domainToASCII takes its input for the host in a URL: it would drop
  // everything after a slash and turn 127.1 into 127.0.0.1. So it gets only
  // what can be part of a name, and only if that isn't ASCII already.
  if (/[\u0080-\uffff]/.test(domain) && !/[^a-z0-9.\u0080-\uffff-]/.test(domain)) {
    domain = domainToASCII(domain);
  }
  const address = `${local}@${domain}`;
  if (address.length > ADDRESS_MAX || !LOCAL_PART.test(local) || !DOMAIN.test(domain)) {
    throw Object.assign(new Error('not a mail address'), { code: 'EENVELOPE' });
  }
  return address;
}

/** Reads what an operator writes into SMTP_FROM: an address alone or in <>,
    with or without a name in front, and that with or without quotes. */
export function parseMailbox(written: string): { name: string; address: string } {
  const text = written.trim();
  const named = /^(?:"((?:[^"\\]|\\[^])*)"\s*|([^<>]*))<([^<>]*)>$/.exec(text);
  if (!named) return { name: '', address: checkAddress(text) };
  const [, quoted, bare = '', address = ''] = named;
  return {
    name: oneLine(quoted?.replace(/\\([^])/g, '$1') ?? bare),
    address: checkAddress(address.trim()),
  };
}

/** A line break in a subject or a name would start a header of its own. */
const oneLine = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

/** Text that can stand in a header as it is. "=?" would be read as the start
    of an encoded word. */
const isPlain = (text: string): boolean => /^[ -~]*$/.test(text) && !text.includes('=?');

/** Always base64: it needs no table of what is allowed where. */
function encodedWords(text: string): string[] {
  const chunks = [''];
  // By character: half of one doesn't show as anything (RFC 2047 5).
  for (const char of text) {
    const longer = chunks[chunks.length - 1] + char;
    if (Buffer.byteLength(longer) > WORD_BYTES) chunks.push(char);
    else chunks[chunks.length - 1] = longer;
  }
  return chunks.map((chunk) => `=?UTF-8?B?${Buffer.from(chunk).toString('base64')}?=`);
}

/** A header field. It goes on in the next line before a part that would make
    this one too long; the parts themselves stay whole. */
function field(name: string, parts: string[]): string {
  let lines = `${name}:`;
  let length = lines.length;
  for (const [i, part] of parts.entries()) {
    if (i > 0 && length + 1 + part.length > LINE_MAX) {
      lines += '\r\n';
      length = 0;
    }
    lines += ` ${part}`;
    length += 1 + part.length;
  }
  return lines;
}

function subjectParts(subject: string): string[] {
  const text = oneLine(subject);
  // Between its words it can be folded; a longer one is as good as encoded.
  return isPlain(text) && !/[^ ]{61}/.test(text) ? text.split(' ') : encodedWords(text);
}

function nameParts(name: string): string[] {
  if (name === '') return [];
  return isPlain(name) && name.length <= 60
    ? [`"${name.replace(/["\\]/g, '\\$&')}"`]
    : encodedWords(name);
}

/** RFC 2045 6.7. Any line break counts as one, and none is left bare. */
function quotedPrintable(text: string): string {
  const encodeLine = (line: string): string => {
    let out = '';
    let length = 0;
    const chars = Array.from(line);
    for (const [i, char] of chars.entries()) {
      // A space at the end of a line gets lost on the way.
      const asIs = /^[!-<>-~]$/.test(char) || (/^[ \t]$/.test(char) && i < chars.length - 1);
      const piece = asIs
        ? char
        : Buffer.from(char).toString('hex').toUpperCase().replace(/../g, '=$&');
      // One less than a line may have, for the "=" that says it goes on.
      if (length + piece.length > LINE_MAX - 1) {
        out += '=\r\n';
        length = 0;
      }
      out += piece;
      length += piece.length;
    }
    return out;
  };
  return text
    .split(/\r\n|\r|\n/)
    .map(encodeLine)
    .join('\r\n');
}

const part = (type: string, text: string): string =>
  `Content-Type: ${type}; charset=utf-8\r\n` +
  'Content-Transfer-Encoding: quoted-printable\r\n' +
  `\r\n${quotedPrintable(text)}\r\n`;

/** Throws when an address isn't one (`code` is EENVELOPE then). */
export function buildMail({ from, to, subject, text, html }: Mail): Letter {
  const sender = parseMailbox(from);
  const recipient = checkAddress(to);
  const inBrackets = sender.name ? `<${sender.address}>` : sender.address;
  const headers = [
    field('From', [...nameParts(sender.name), inBrackets]),
    field('To', [recipient]),
    field('Subject', subjectParts(subject)),
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomUUID()}@${sender.address.slice(sender.address.lastIndexOf('@') + 1)}>`,
    'MIME-Version: 1.0',
  ];
  let body = part('text/plain', text);
  if (html) {
    // "=_" never comes out of quotedPrintable, so no text can contain this.
    const boundary = `=_${randomBytes(16).toString('hex')}`;
    // The last one is the one to show (RFC 2046 5.1.4).
    body =
      `Content-Type: multipart/alternative;\r\n boundary="${boundary}"\r\n\r\n` +
      `--${boundary}\r\n${body}` +
      `--${boundary}\r\n${part('text/html', html)}` +
      `--${boundary}--\r\n`;
  }
  return {
    from: sender.address,
    to: recipient,
    message: `${headers.join('\r\n')}\r\n${body}`,
  };
}
