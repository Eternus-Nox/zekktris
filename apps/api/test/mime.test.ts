/**
 * lib/mime.ts: what goes in has to come out at the other end, whatever is in
 * it, and nothing in it may turn into a header, another recipient or a line
 * that a mail server doesn't take. test/helpers/readMail.ts reads them back.
 */
import { describe, it, expect } from 'vitest';
import { buildMail, parseMailbox } from '../src/lib/mime';
import { dice } from './helpers/dice';
import { readMail } from './helpers/readMail';

const SENDER = 'no-reply@example.com';
const build = (mail: Partial<Parameters<typeof buildMail>[0]> = {}) =>
  buildMail({ from: SENDER, to: 'sam@example.org', subject: 'Hello', text: 'Hi', ...mail });
const lines = (message: string): string[] => message.split('\r\n');
/** Break points as a reader shows them. */
const asShown = (text: string): string => text.replace(/\r\n/g, '\n');

describe('a mail with a text and its HTML', () => {
  const { from, to, message } = build({
    from: 'Zekktris <no-reply@example.com>',
    subject: 'Reset your Zekktris password',
    text: 'Someone — hopefully you —\nasked for this: https://example.com/?a=1&b=2\n\n  Bye ',
    html: '<p class="x">Someone&nbsp;— hopefully “you”</p>\n',
  });

  it('comes out as it went in', () => {
    const mail = readMail(message);
    expect({ from, to }).toEqual({ from: SENDER, to: 'sam@example.org' });
    expect(mail.header('From')).toBe('"Zekktris" <no-reply@example.com>');
    expect(mail.header('To')).toBe('sam@example.org');
    expect(mail.header('Subject')).toBe('Reset your Zekktris password');
    expect(asShown(mail.text)).toBe(
      'Someone — hopefully you —\nasked for this: https://example.com/?a=1&b=2\n\n  Bye ',
    );
    expect(asShown(mail.html!)).toBe('<p class="x">Someone&nbsp;— hopefully “you”</p>\n');
  });

  it('has the headers that every mail needs, once each', () => {
    const { fields, header } = readMail(message);
    expect(fields.map(([name]) => name)).toEqual([
      'From',
      'To',
      'Subject',
      'Date',
      'Message-ID',
      'MIME-Version',
      'Content-Type',
    ]);
    // RFC 5322 3.3, in universal time.
    expect(header('Date')).toMatch(
      /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d\d (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d\d:\d\d:\d\d \+0000$/,
    );
    expect(Math.abs(Date.parse(header('Date')) - Date.now())).toBeLessThan(60_000);
    expect(header('Message-ID')).toMatch(/^<[0-9a-f-]{36}@example\.com>$/);
    expect(header('MIME-Version')).toBe('1.0');
  });

  it('is not the same mail as the next one', () => {
    const other = readMail(build().message);
    expect(other.header('Message-ID')).not.toBe(readMail(message).header('Message-ID'));
  });
});

it('a mail without HTML is only the text', () => {
  const mail = readMail(build({ text: 'Just text' }).message);
  expect(mail.html).toBeNull();
  expect(mail.header('Content-Type')).toBe('text/plain; charset=utf-8');
  expect(mail.text).toBe('Just text\r\n');
});

describe('the same mail from nodemailer 8.0.7, recorded', () => {
  it('reads the same: a text and its HTML, in German', () => {
    const recorded = [
      'From: =?UTF-8?Q?Z=C3=A9kktris=2C_der_Chat?= <no-reply@example.com>',
      'To: someone@xn--mnchen-3ya.example',
      'Subject: =?UTF-8?Q?Gr=C3=BC=C3=9Fe_aus_Zekktris=3A_dein_Pas?=',
      ' =?UTF-8?Q?swort_=3D_zur=C3=BCckgesetzt=3F?=',
      'Message-ID: <4b30ecc2-8326-8aaa-822e-3cb734370371@example.com>',
      'Date: Tue, 22 Dec 2026 18:57:20 +0000',
      'MIME-Version: 1.0',
      'Content-Type: multipart/alternative;',
      ' boundary="--_NmP-942c64d8568be007-Part_1"',
      '',
      '----_NmP-942c64d8568be007-Part_1',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Hallo =E2=80=94 hier ist dein Link:',
      'https://example.com/reset-password?=',
      'token=3Dabcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
      '.',
      '..zwei Punkte=20',
      'Ende',
      '----_NmP-942c64d8568be007-Part_1',
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: 7bit',
      '',
      '<p>Hallo &mdash; <a href="https://example.com/?a=1&amp;b=2">hier</a></p>',
      '',
      '----_NmP-942c64d8568be007-Part_1--',
      '',
    ].join('\r\n');
    const ours = buildMail({
      from: 'Zékktris, der Chat <no-reply@example.com>',
      to: 'someone@münchen.example',
      subject: 'Grüße aus Zekktris: dein Passwort = zurückgesetzt?',
      text: 'Hallo — hier ist dein Link:\nhttps://example.com/reset-password?token=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG\n.\n..zwei Punkte \nEnde',
      html: '<p>Hallo &mdash; <a href="https://example.com/?a=1&amp;b=2">hier</a></p>\n',
    });
    const [old, own] = [readMail(recorded), readMail(ours.message)];
    for (const name of ['From', 'To', 'Subject', 'MIME-Version']) {
      expect(own.header(name)).toBe(old.header(name));
    }
    expect(own.text).toBe(old.text);
    expect(own.html).toBe(old.html);
    expect(own.fields.map(([name]) => name).sort()).toEqual(old.fields.map(([n]) => n).sort());
    expect(ours.to).toBe('someone@xn--mnchen-3ya.example');
  });

  it('reads the same: only a text, in Japanese', () => {
    const recorded = [
      'From: no-reply@example.com',
      'To: someone@example.org',
      'Subject: =?UTF-8?B?44K844Kv44OI44Oq44K544Gu44OR44K544Ov44O8?=',
      ' =?UTF-8?B?44OJ44KS5YaN6Kit5a6a44GX44Gm44GP44Gg44GV?=',
      ' =?UTF-8?B?44GE44CB5pyf6ZmQ44Gv5YWt5Y2B5YiG44Gn44GZ?=',
      'Message-ID: <30f0aabf-e148-3617-1496-0f993b118e41@example.com>',
      'Content-Transfer-Encoding: base64',
      'Date: Tue, 22 Dec 2026 18:57:20 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      '44OR44K544Ov44O844OJ44KS5YaN6Kit5a6a44GZ44KL44Gr44Gv44CB5qyh44Gu44Oq44Oz44Kv',
      '44KS6ZaL44GE44Gm44GP44Gg44GV44GE44CCCg==',
      '',
    ].join('\r\n');
    const ours = buildMail({
      from: 'no-reply@example.com',
      to: 'someone@example.org',
      subject: 'ゼクトリスのパスワードを再設定してください、期限は六十分です',
      text: 'パスワードを再設定するには、次のリンクを開いてください。\n',
    });
    const [old, own] = [readMail(recorded), readMail(ours.message)];
    expect(own.header('Subject')).toBe(old.header('Subject'));
    expect(own.text.trim()).toBe(old.text.trim());
  });
});

describe('what mail servers take', () => {
  it('encodes a subject as in RFC 2047, and leaves a plain one alone', () => {
    expect(build({ subject: 'Grüße' }).message).toContain(
      '\r\nSubject: =?UTF-8?B?R3LDvMOfZQ==?=\r\n',
    );
    expect(build({ subject: 'Hi, "Sam" <3' }).message).toContain('\r\nSubject: Hi, "Sam" <3\r\n');
    // It would show as an encoded word if it went out like that.
    expect(readMail(build({ subject: 'What is =?UTF-8?Q?x?=' }).message).fields[2]).toEqual([
      'Subject',
      '=?UTF-8?B?V2hhdCBpcyA9P1VURi04P1E/eD89?=',
    ]);
  });

  it('writes text as in RFC 2045 6.7', () => {
    const body = (text: string): string => build({ text }).message.split('\r\n\r\n')[1]!;
    expect(body('1 + 1 = 2')).toBe('1 + 1 =3D 2\r\n');
    expect(body('é€😀')).toBe('=C3=A9=E2=82=AC=F0=9F=98=80\r\n');
    // Whitespace at the end of a line gets lost on the way.
    expect(body('a \nb\t\n ')).toBe('a=20\r\nb=09\r\n=20\r\n');
    expect(body('\0\x07\x7f')).toBe('=00=07=7F\r\n');
    // Any line break is one.
    expect(body('a\nb\r\nc\rd')).toBe('a\r\nb\r\nc\r\nd\r\n');
    expect(body('a'.repeat(76))).toBe(`${'a'.repeat(75)}=\r\na\r\n`);
    // A character is never spread over two lines, which not every program can
    // put together again.
    expect(body('a'.repeat(70) + '€')).toBe(`${'a'.repeat(70)}=\r\n=E2=82=AC\r\n`);
  });

  it('keeps every line short', () => {
    const long = [
      build({ subject: 'word '.repeat(60), from: `${'Zekktris '.repeat(6)}<${SENDER}>` }),
      build({ subject: 'w'.repeat(3000), from: `${'Z'.repeat(500)} <${SENDER}>` }),
      build({ subject: 'Grüße '.repeat(60), from: `"${'Zékktris '.repeat(30)}" <${SENDER}>` }),
      build({ subject: '😀'.repeat(200), text: 'é'.repeat(5000), html: 'x'.repeat(5000) }),
      build({ text: `${'word '.repeat(400)}\n${'='.repeat(2000)}` }),
    ];
    for (const { message } of long) {
      expect(lines(message).filter((line) => line.length > 76)).toEqual([]);
      expect(() => readMail(message)).not.toThrow();
    }
    expect(readMail(long[0]!.message).header('Subject')).toBe('word '.repeat(60).trim());
    expect(readMail(long[1]!.message).header('Subject')).toBe('w'.repeat(3000));
    expect(readMail(long[2]!.message).header('From')).toBe(
      `${'Zékktris '.repeat(30).trim()} <${SENDER}>`,
    );
    // The longest address there is still fits into the 998 of RFC 5322.
    const address = `${'a'.repeat(64)}@${`${'b'.repeat(60)}.`.repeat(3)}example`.slice(0, 254);
    expect(address).toHaveLength(254);
    expect(Math.max(...lines(build({ to: address }).message).map((l) => l.length))).toBeLessThan(
      300,
    );
  });

  it('a text can hold what looks like the end of a part', () => {
    const [, boundary] = /boundary="(.*)"/.exec(build({ html: 'x' }).message) ?? [];
    const text = `--\n--${boundary}\n\n.\n..\nFrom me\n--${boundary}--\nContent-Type: text/html\n\n<b>`;
    const mail = readMail(build({ text, html: text }).message);
    expect(asShown(mail.text)).toBe(text);
    expect(asShown(mail.html!)).toBe(text);
  });
});

it('brings any text through, whatever is in it', () => {
  const roll = dice(20_261_222);
  const pieces = [
    ...'abc XYZ 019 ., =_?"\\<>()@;:\'~\t',
    'é',
    'ß',
    'Ж',
    'א',
    '漢',
    '😀',
    '👨‍👩‍👧‍👦',
    '🏴󠁧󠁢󠁥󠁮󠁧󠁿',
    '𝒳',
    '\u{10fffd}',
    'e\u0301',
    '\u200b',
    '\u2028',
    '\u0085',
    '\ufeff',
    '=?UTF-8?Q?x?=',
    '?=',
    '=20',
    '  ',
  ];
  const text = (length: number): string =>
    Array.from({ length: 1 + roll(length) }, () => pieces[roll(pieces.length)]).join('');
  for (let i = 0; i < 400; i++) {
    const subject = `s${text(80)}s`;
    const name = `n${text(40)}n`;
    const body = Array.from({ length: 1 + roll(6) }, () => text(130)).join('\n');
    const { message } = build({
      from: `"${name.replace(/["\\]/g, '\\$&')}" <${SENDER}>`,
      subject,
      text: body,
      html: `<p>${body}</p>`,
    });
    const mail = readMail(message);
    // Line breaks in a header are the only thing that doesn't stay.
    expect(mail.header('Subject')).toBe(subject.replace(/\t+/g, ' '));
    const shown = mail.header('From').replace(` <${SENDER}>`, '');
    const plain = /^".*"$/.test(shown) ? shown.slice(1, -1).replace(/\\(.)/g, '$1') : shown;
    expect(plain).toBe(name.replace(/\t+/g, ' '));
    expect(asShown(mail.text)).toBe(body);
    expect(asShown(mail.html!)).toBe(`<p>${body}</p>`);
  }
});

describe('the sender, as an operator writes it', () => {
  it.each([
    ['no-reply@example.com', '', 'no-reply@example.com'],
    ['  no-reply@example.com ', '', 'no-reply@example.com'],
    ['<no-reply@example.com>', '', 'no-reply@example.com'],
    ['Zekktris <no-reply@example.com>', 'Zekktris', 'no-reply@example.com'],
    ['Zekktris<no-reply@example.com>', 'Zekktris', 'no-reply@example.com'],
    ['"Zekktris" <no-reply@example.com>', 'Zekktris', 'no-reply@example.com'],
    ['"" <no-reply@example.com>', '', 'no-reply@example.com'],
    ['Zekktris, Inc. <no-reply@example.com>', 'Zekktris, Inc.', 'no-reply@example.com'],
    [
      '"Zekktris <3, \\"chat\\" \\\\" <no-reply@example.com>',
      'Zekktris <3, "chat" \\',
      'no-reply@example.com',
    ],
    ['ゼクトリス <no-reply@example.com>', 'ゼクトリス', 'no-reply@example.com'],
    ['Zekktris <No-Reply@MÜNCHEN.example>', 'Zekktris', 'No-Reply@xn--mnchen-3ya.example'],
    ['zekktris@localhost', '', 'zekktris@localhost'],
  ])('%s', (written, name, address) => {
    expect(parseMailbox(written)).toEqual({ name, address });
  });

  it.each([
    'Zekktris',
    'Zekktris no-reply@example.com',
    'a@example.com, b@example.com',
    'A <a@example.com>, B <b@example.com>',
    'Zekktris <a@example.com> x',
    'Zekktris <a@example.com',
    'Zekktris <<a@example.com>>',
    'Team: a@example.com;',
    '',
  ])('not %s', (written) => {
    expect(() => parseMailbox(written)).toThrow('not a mail address');
  });

  it('has its name in quotes, or encoded', () => {
    const from = (written: string): string =>
      readMail(build({ from: written }).message).fields[0]![1];
    expect(from('Zekktris, Inc. <a@example.com>')).toBe('"Zekktris, Inc." <a@example.com>');
    expect(from('"Say \\"hi\\"" <a@example.com>')).toBe('"Say \\"hi\\"" <a@example.com>');
    expect(from('Zékktris <a@example.com>')).toBe('=?UTF-8?B?WsOpa2t0cmlz?= <a@example.com>');
    expect(from('<a@example.com>')).toBe('a@example.com');
  });
});

describe('nothing gets out of its place', () => {
  it('a line break in a subject or a name is a space', () => {
    const { message, from } = build({
      from: '"Zekktris\r\nBcc: eve@example.net" <no-reply@example.com>',
      subject: 'Hello\r\nBcc: eve@example.net\r\n\r\nWell\0\n\r\x0b\x7f',
      html: '<p>x</p>',
    });
    const { fields } = readMail(message);
    expect(fields.map(([name]) => name)).toEqual([
      'From',
      'To',
      'Subject',
      'Date',
      'Message-ID',
      'MIME-Version',
      'Content-Type',
    ]);
    expect(fields[0]![1]).toBe('"Zekktris Bcc: eve@example.net" <no-reply@example.com>');
    expect(fields[2]![1]).toBe('Hello Bcc: eve@example.net Well');
    expect(from).toBe('no-reply@example.com');
    // Also where the subject is encoded: some programs decode first and then look for lines.
    expect(
      readMail(build({ subject: 'Ü\r\nBcc: eve@example.net' }).message).header('Subject'),
    ).toBe('Ü Bcc: eve@example.net');
  });

  const refused: Array<[why: string, address: string]> = [
    ['a line break', 'sam@example.org\r\nRCPT TO:<eve@example.net>'],
    ['a line feed', 'sam@example.org\nBcc: eve@example.net'],
    ['a line break at the end', 'sam@example.org\n'],
    ['a line break before the @', 'sam\r\n@example.org'],
    ['a NUL', 'sam@example.org\0'],
    ['another line break of Unicode', 'sam@example\u2028.org'],
    ['the end of the address and more', 'sam@example.org> SIZE=1'],
    ['brackets', '<sam@example.org>'],
    ['a name', 'Sam <sam@example.org>'],
    ['two', 'sam@example.org, eve@example.net'],
    ['two, with a semicolon', 'sam@example.org;eve@example.net'],
    ['a comment', 'sam@example.org (eve@example.net)'],
    ['quotes', '"sam o"@example.org'],
    ['an address in quotes', '"eve@example.net"@example.org'],
    ['two @', 'eve@example.net@example.org'],
    ['spaces around it', ' sam@example.org '],
    ['a route', '@example.net:sam@example.org'],
    ['a percent sign for a dot', 'sam@münchen%2eexample'],
    ['a path', 'sam@münchen.example/x'],
    ['a port', 'sam@münchen.example:25'],
    ['a question mark', 'sam@münchen.example?x'],
    ['an address of a machine', 'sam@[127.0.0.1]'],
    ['a number for a domain', 'sam@127.1'],
    ['numbers in full width', 'sam@１２７.１'],
    ['letters outside ASCII before the @', 'såm@example.org'],
    ['a dot too many', 'sam..o@example.org'],
    ['a dot at the end', 'sam@example.org.'],
    ['a hyphen at the start of a domain', 'sam@-example.org'],
    ['an underscore in a domain', 'sam@ex_ample.org'],
    ['a label over 63', `sam@${'e'.repeat(64)}.org`],
    ['a domain that gets too long', `sam@${'é'.repeat(63)}.org`],
    ['more than 254', `${'s'.repeat(243)}@example.org`],
    ['only an @', '@'],
    ['no domain', 'sam@'],
    ['no name', '@example.org'],
    ['no @', 'sam'],
    ['nothing', ''],
  ];
  it.each(refused)('no address with %s', (_, address) => {
    let error: unknown;
    try {
      build({ to: address });
    } catch (err) {
      error = err;
    }
    expect(error).toMatchObject({ code: 'EENVELOPE', message: 'not a mail address' });
  });

  it('takes the addresses that people have', () => {
    for (const address of [
      'sam@example.org',
      "o'brien@example.org",
      'sam+zekktris@mail.example.co.uk',
      'a@b.io',
      's_a-m.x@xn--mnchen-3ya.example',
      '1@1und1.example',
      `${'s'.repeat(242)}@example.org`,
    ]) {
      expect(build({ to: address }).to).toBe(address);
    }
    expect(build({ to: 'sam@Пример.рф' }).to).toBe('sam@xn--e1afmkfd.xn--p1ai');
  });
});
