/**
 * TLS certificates for tests, made on the spot (X.509, RFC 5280), so that
 * there can be wrong ones too: for another host, run out, from nobody.
 */
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

const der = (tag: number, ...content: Buffer[]): Buffer => {
  const body = Buffer.concat(content);
  const { length } = body;
  // As short as it can be written: some take no other form.
  const size = length < 0x80 ? [length] : length < 0x100 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const sequence = (...content: Buffer[]): Buffer => der(0x30, ...content);
const oid = (hex: string): Buffer => der(0x06, Buffer.from(hex, 'hex'));
const ECDSA_SHA256 = sequence(oid('2a8648ce3d040302'));

/** One common name. */
const named = (name: string): Buffer =>
  sequence(der(0x31, sequence(oid('550403'), der(0x0c, Buffer.from(name)))));
/** Two digits for the year, up to 2049. */
const time = (at: Date): Buffer =>
  der(0x17, Buffer.from(`${at.toISOString().slice(2).replace(/[-:T]|\..*/g, '')}Z`));

export interface Authority {
  name: string;
  key: KeyObject;
  cert: string;
}

function certificate(
  subject: { name: string; key: KeyObject },
  issuer: { name: string; key: KeyObject },
  extensions: Buffer[],
  daysLeft: number,
): string {
  const day = 24 * 3_600_000;
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(8)])),
    ECDSA_SHA256,
    named(issuer.name),
    sequence(time(new Date(Date.now() - 10 * day)), time(new Date(Date.now() + daysLeft * day))),
    named(subject.name),
    subject.key.export({ type: 'spki', format: 'der' }),
    der(0xa3, sequence(...extensions)),
  );
  const signature = der(0x03, Buffer.from([0]), sign('sha256', body, issuer.key));
  const lines = sequence(body, ECDSA_SHA256, signature).toString('base64').replace(/.{1,64}/g, '$&\n');
  return `-----BEGIN CERTIFICATE-----\n${lines}-----END CERTIFICATE-----\n`;
}

const keys = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });

export function makeAuthority(name: string): Authority {
  const { publicKey, privateKey } = keys();
  const yes = der(0x01, Buffer.from([0xff]));
  // Basic constraints, critical: it may vouch for others.
  const isAuthority = sequence(oid('551d13'), yes, der(0x04, sequence(yes)));
  const by = { name, key: privateKey };
  return { ...by, cert: certificate({ name, key: publicKey }, by, [isAuthority], 1) };
}

/** For a server, by its name or its IPv4 address. */
export function makeCertificate(
  by: Authority,
  host: { dns?: string; ip?: string },
  daysLeft = 1,
): { key: string; cert: string } {
  const { publicKey, privateKey } = keys();
  const names = [
    ...(host.dns ? [der(0x82, Buffer.from(host.dns))] : []),
    ...(host.ip ? [der(0x87, Buffer.from(host.ip.split('.').map(Number)))] : []),
  ];
  const alternatives = sequence(oid('551d11'), der(0x04, sequence(...names)));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: certificate({ name: 'server', key: publicKey }, by, [alternatives], daysLeft),
  };
}
