// The mails that Node sends, for the tests of crates/zk-app/src/mail. In apps/api, with DATABASE_URL,
// JWT_SECRET, JWT_REFRESH_SECRET and PUBLIC_URL=https://chat.example.com:
//   node --import @zekktris/tsconfig/run ../../rust/tools/mail-vectors.mjs ../../rust/crates/zk-app/tests/vectors/mails.json
import { writeFileSync } from 'node:fs';

const api = (file) => import(new URL(`../../apps/api/${file}`, import.meta.url).href);
const { startMailServer } = await api('test/helpers/mailServer.ts');
const { readMail } = await api('test/helpers/readMail.ts');
const server = await startMailServer();
Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(server.port), SMTP_FROM: 'no-reply@example.com' });
const { buildMail } = await api('src/lib/mime.ts');
const email = await api('src/services/email.ts');

const label = 'a'.repeat(63);
const written = [
  'sam@example.com', 'Sam.O\'Neil+x@Example.COM', '!#$%&\'*+/=?^_`{|}~-@example.com', 'sam@example', 'sam@localhost', 'sam@a-b.c-d.example', 'sam@1.2.example', 'sam@example.c0m', 'sam@xn--bcher-kva.example',
  'sam@bücher.example', 'sam@BÜCHER.example', 'sam@例え.テスト', 'sam@ß.example', 'sam@faß.example', 'sam@\u{212a}elvin.example', 'sam@İ.example', 'sam@ΑΣ.example', 'sam@☃.example', 'sam@😀.example', 'sam@ａ.example', 'sam@a。example', 'sam@a\u00ad.example', 'sam@1２.example', 'sam@example.１',
  `sam@${label}.example`, `sam@${label}a.example`, `sam@${`${label}.`.repeat(3)}${'a'.repeat(58)}`, `sam@${`${label}.`.repeat(3)}${'a'.repeat(59)}`, `${'a'.repeat(240)}@example.com`, `${'a'.repeat(242)}@example.com`, `${'a'.repeat(243)}@example.com`, `sam@${'ü'.repeat(56)}.example`, `sam@${'ü'.repeat(60)}.example`,
  '', '@', 'sam', 'sam@', '@example.com', 'sam@@example.com', 'sam@a@example.com', '.sam@example.com', 'sam.@example.com', 'sam..o@example.com', 'jörg@example.com', '"sam"@example.com', '"a b"@example.com', 'sam o@example.com', 'sam,o@example.com', 'sam:o@example.com', 'sam;o@example.com', 'sam<o@example.com', 'sam>@example.com', 'sam(x)@example.com', 'sam[x]@example.com', 'sam\\o@example.com',
  ' sam@example.com', 'sam@example.com ', 'sam@example.com\n', 'sam@example.com\r\nRCPT TO:<x@example.com>', 'sam\r\n@example.com', 'sam@exa\tmple.com', 'sam@exa\u0000mple.com', 'sam@example.com.', 'sam@.example.com', 'sam@a..example', 'sam@-a.example', 'sam@a-.example', 'sam@a_b.example', 'sam@example.-com', 'sam@example.com-',
  'sam@127.0.0.1', 'sam@127.1', 'sam@[127.0.0.1]', 'sam@[::1]', 'sam@2130706433', 'sam@0x7f.1', 'sam@example.1', 'sam@example.1a', 'sam@bücher.1', 'sam@example.com/x', 'sam@bücher.example/x', 'sam@bücher.example:25', 'sam@bücher.example?x', 'sam@bücher%2eexample', 'sam@bü cher.example', 'sam@xn--a.example', 'sam@bü.xn--a', 'sam@\u200d.example', 'sam@ü\u200d.example', 'sam@ü..example', 'sam@ü.example.', 'sam@１２７.０.０.１',
];
const addresses = written.map((to) => {
  try {
    return [to, buildMail({ from: 'no-reply@example.com', to, subject: 'x', text: 'x' }).to];
  } catch {
    return [to, null];
  }
});

const texts = [
  '', 'x', ' ', '\t', 'x ', 'x\t', ' x', 'a = b', '=', '.', '..\n.', 'a\r\nb\nc\rd\r\r\ne\n', 'ä', '\u{1f511}', '\u007f', '\u0000', '\u00a0', '\u2028', 'x\u2028y',
  'x'.repeat(75), 'x'.repeat(76), 'x'.repeat(77), 'x'.repeat(151), `${'x'.repeat(75)} `, `${'x'.repeat(74)} `, `${'x'.repeat(74)}=`, `${'x'.repeat(73)}ä`, `${'x'.repeat(70)}\u{1f511}`, '\u{1f511}'.repeat(30), `${' '.repeat(200)}`, 'the quick brown fox '.repeat(20),
].map((text) => [text, buildMail({ from: 'a@example.com', to: 'b@example.com', subject: 'x', text }).message.replace(/^[^]*?(?=Content-Type)/, '')]);

const to = 'sam@example.org';
const link = 'https://chat.example.com/x?token=a-b_c&next="<\'>';
const none = { passkeys: 0, twoFactor: false, botTokens: 0, pendingFamilyInvites: 0 };
const confirm = { verifyUrl: link, expiresInMinutes: 60 };
const names = ['Kim', '', '\u200b', 'a\nb  c', '<b>"Kim" & \'co\'</b>', '\u202ekim', `${'x'.repeat(63)}😀y`, '😀'.repeat(80)];
const sent = [
  ['reset', 'sendPasswordResetEmail', { resetUrl: link, expiresInMinutes: 30 }],
  ...[none, { ...none, passkeys: 1 }, { ...none, passkeys: 2, twoFactor: true }, { ...none, botTokens: 1, pendingFamilyInvites: 1 }, { passkeys: 3, twoFactor: true, botTokens: 2, pendingFamilyInvites: 4 }].map((removed) => ['removed', 'sendResetRemovalsNotice', { removed }]),
  ['verify', 'sendEmailVerification', { verifyUrl: link, expiresInMinutes: 1440 }],
  ['verify', 'sendEmailVerification', { verifyUrl: link, expiresInMinutes: 60, alreadyVerified: true }],
  ...names.flatMap((childName) => [['supervise', 'sendParentLinkInvitationEmail', { childName }], ['supervise', 'sendParentLinkInvitationEmail', { childName, confirm }]]),
  ['change', 'sendEmailChangeVerification', { confirmUrl: link, expiresInMinutes: 60 }],
  ...['jordan@example.com', '😀x@example.com', '@example.com', 'nobody', 'a&b@example.com'].flatMap((newEmail) => [['changed_by_staff', 'sendEmailChangedByStaffNotice', { newEmail }], ['changed', 'sendEmailChangedNotice', { newEmail }]]),
];
const mails = [];
for (const [what, send, args] of sent) {
  await email[send]({ to, ...args });
  const mail = server.mails.splice(0)[0];
  const read = mail && readMail(mail.message);
  mails.push({ what, args, mail: read ? { subject: read.header('Subject'), text: read.text, html: read.html } : null });
}
writeFileSync(process.argv[2], JSON.stringify({ public_url: process.env.PUBLIC_URL, addresses, texts, mails }, null, 1) + '\n');
process.exit(0);
