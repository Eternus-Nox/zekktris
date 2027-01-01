/**
 * Known answers about passkeys: from the standards, and from Chrome with its
 * virtual devices, with the row that was stored for it when a package did this
 * work.
 */
import type { Cbor } from '../../src/lib/cbor';
import { hex, map, unb64, type Labels } from './passkeyDevice';

// ── CBOR ────────────────────────────────────────────────────────────────────

// RFC 8949, appendix A, as far as passkeys go.
// prettier-ignore
export const CBOR_EXAMPLES: Array<[string, Cbor]> = [
  ['00', 0], ['0a', 10], ['17', 23], ['1818', 24], ['1864', 100], ['1903e8', 1000],
  ['1a000f4240', 1000000], ['1b000000e8d4a51000', 1000000000000],
  ['20', -1], ['29', -10], ['3863', -100], ['3903e7', -1000],
  ['f4', false], ['f5', true],
  ['40', hex('')], ['4401020304', hex('01020304')],
  ['60', ''], ['6449455446', 'IETF'], ['62225c', '"\\'], ['63e6b0b4', '水'], ['64f0908591', '\u{10151}'],
  ['80', []], ['8301820203820405', [1, [2, 3], [4, 5]]],
  ['98190102030405060708090a0b0c0d0e0f101112131415161718181819', Array.from({ length: 25 }, (_, i) => i + 1)],
  ['a0', map()], ['a201020304', map([1, 2], [3, 4])], ['a26161016162820203', map(['a', 1], ['b', [2, 3]])],
  ['826161a161626163', ['a', map(['b', 'c'])]],
  // The largest number that JavaScript holds exactly.
  ['1b001fffffffffffff', Number.MAX_SAFE_INTEGER],
  // 1 and "1" are two keys.
  ['a20102613103', map([1, 2], ['1', 3])],
  // A byte order mark is part of the text.
  ['64efbbbf61', '\ufeffa'],
];

/** What isn't for passkeys, each list with its reason. */
// prettier-ignore
export const CBOR_REFUSED: Record<string, string> = {
  // Null, undefined, floating point, other simple values and tags.
  'f6 f7 f90000 f93c00 fa47c35000 fb3ff199999999999a e0 f0 f8ff c11a514b67b0 c249010000000000000000 d818456449455446':
    'CBOR: kind of item no passkey has',
  // Above 2^53 - 1, as a number or as a length.
  '1b0020000000000000 1bffffffffffffffff 3bffffffffffffffff 5b7fffffffffffffff':
    'CBOR: number too large',
  // The length to be found out on the way, or one that means nothing.
  '5f42010243030405ff 7f657374726561646d696e67ff 9fff 9f018202039f0405ffff bf61610161629f0203ffff 1c 1d 1e 3f 5c 7d 9e bc':
    'CBOR: no length',
  '1800 1817 190018 1900ff 1a0000ffff 1b00000000ffffffff 3817 5800 580100 780161 980101 b8010203':
    'CBOR: longer than needed',
  // Most of these are in RFC 8949, appendix F.
  '18 19 1a 1b 1901 1a0102 1b01020304050607 38 58 78 98 9a01ff00 b8 41 61 4401 5affffffff00 7affffffff00 81 818181 8200 a1 a20102 a100':
    'CBOR: cut short',
  'a201020103 a2616101616102 a3010203040102': 'CBOR: key twice',
  // Bytes, true, an array and a map as keys.
  'a1410102 a1f501 a18001 a1a001': 'CBOR: odd key',
  '818181818100 8181818180 a101a101a101a101a10102 81a101818180': 'CBOR: too deep',
  // More than a hundred.
  '9865 b865 9affffffff bb001fffffffffffff': 'CBOR: too many items',
};

// ── Signatures ──────────────────────────────────────────────────────────────

const claims =
  'eyJpc3MiOiJqb2UiLA0KICJleHAiOjEzMDA4MTkzODAsDQogImh0dHA6Ly9leGFtcGxlLmNvbS9pc19yb290Ijp0cnVlfQ';
/** Key, data, signature. */
// prettier-ignore
export const SIGNATURES: Array<[Labels, Buffer, Buffer]> = [
  // RFC 7515, appendix A.2.
  [
    map([1, 3], [3, -257], [-1, unb64('ofgWCuLjybRlzo0tZWJjNiuSfb4p4fAkd_wWJcyQoTbji9k0l8W26mPddxHmfHQp-Vaw-4qPCJrcS2mJPMEzP1Pt0Bm4d4QlL-yRT-SFd2lZS-pCgNMsD1W_YpRPEwOWvG6b32690r2jZ47soMZo9wGzjb_7OMg0LOL-bSf63kpaSHSXndS5z5rexMdbBYUsLA9e-KXBdQOS-UTo7WTBEMa2R2CapHg665xsmtdVMTBQY4uDZlxvb3qCo5ZwKh9kG4LT6_I5IhlJH7aGhyxXFvUK-DWNmoudF8NAco9_h9iaGNj8q2ethFkMLs91kzk2PAcDTW9gb54h4FRWyuXpoQ')], [-2, unb64('AQAB')]),
    Buffer.from(`eyJhbGciOiJSUzI1NiJ9.${claims}`),
    unb64('cC4hiUPoj9Eetdgtv3hF80EGrhuB__dzERat0XF9g2VtQgr9PJbu3XOiZj5RZmh7AAuHIm4Bh-0Qc_lF5YKt_O8W2Fp5jujGbds9uJdbF9CUAr7t1dnZcAcQjbKBYNX4BAynRFdiuB--f_nZLgrnbyTyWzO75vRK5h6xBArLIARNPvkSjtQBMHlb1L07Qe7K0GarZRmB_eSN9383LcOLn6_dO--xi12jzDwusC-eOkHWEsqtFZESc6BfI7noOPqvhJ1phCnvWh6IeYI2w9QOYEUipUTI8np6LbgGY9Fs98rqVt5AXLIhWkWywlVmtVrBp0igcN_IoypGlUPQGe77Rw'),
  ],
  // RFC 7515, appendix A.3, its signature put into DER.
  [
    map([1, 2], [3, -7], [-1, 1], [-2, unb64('f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU')], [-3, unb64('x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0')]),
    Buffer.from(`eyJhbGciOiJFUzI1NiJ9.${claims}`),
    hex('304502200ed1215379636c483c2f7f155807d402a3b228033af97c7e17819ac3169ea665022100c50a07d38c3c70e5d8f12daf084a5480a66590c5f293509a8f3f7f8a83a354d5'),
  ],
  // RFC 8032, section 7.1, test 3.
  [
    map([1, 1], [3, -8], [-1, 6], [-2, hex('fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025')]),
    hex('af82'),
    hex('6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a'),
  ],
];

// ── Whole messages ──────────────────────────────────────────────────────────

/** Test vectors of Web Authentication Level 3 (section 16): an ES256 passkey
    without attestation, signing in with it, and one that signed for itself. */
// prettier-ignore
export const W3C = {
  none: {
    challenge: '00c30fb78531c464d2b6771dab8d7b603c01162f2fa486bea70f283ae556e130',
    id: 'f91f391db4c9b2fde0ea70189cba3fb63f579ba6122b33ad94ff3ec330084be4',
    clientDataJSON: '7b2274797065223a22776562617574686e2e637265617465222c226368616c6c656e6765223a22414d4d507434557878475453746e63647134313759447742466938767049612d7077386f4f755657345441222c226f726967696e223a2268747470733a2f2f6578616d706c652e6f7267222c2263726f73734f726967696e223a66616c73652c22657874726144617461223a22636c69656e74446174614a534f4e206d617920626520657874656e6465642077697468206164646974696f6e616c206669656c647320696e20746865206675747572652c207375636820617320746869733a20426b5165446a646354427258426941774a544c4535513d3d227d',
    attestationObject: 'a363666d74646e6f6e656761747453746d74a068617574684461746158a4bfabc37432958b063360d3ad6461c9c4735ae7f8edd46592a5e0f01452b2e4b559000000008446ccb9ab1db374750b2367ff6f3a1f0020f91f391db4c9b2fde0ea70189cba3fb63f579ba6122b33ad94ff3ec330084be4a5010203262001215820afefa16f97ca9b2d23eb86ccb64098d20db90856062eb249c33a9b672f26df61225820930a56b87a2fca66334b03458abf879717c12cc68ed73290af2e2664796b9220',
  },
  used: {
    challenge: '39c0e7521417ba54d43e8dc95174f423dee9bf3cd804ff6d65c857c9abf4d408',
    clientDataJSON: '7b2274797065223a22776562617574686e2e676574222c226368616c6c656e6765223a224f63446e55685158756c5455506f334a5558543049393770767a7a59425039745a63685879617630314167222c226f726967696e223a2268747470733a2f2f6578616d706c652e6f7267222c2263726f73734f726967696e223a66616c73657d',
    authenticatorData: 'bfabc37432958b063360d3ad6461c9c4735ae7f8edd46592a5e0f01452b2e4b51900000000',
    signature: '3046022100f50a4e2e4409249c4a853ba361282f09841df4dd4547a13a87780218deffcd380221008480ac0f0b93538174f575bf11a1dd5d78c6e486013f937295ea13653e331e87',
  },
  self: {
    challenge: '7869c2b772d4b58eba9378cf8f29e26cf935aa77df0da89fa99c0bdc0a76f7e5',
    id: '455ef34e2043a87db3d4afeb39bbcb6cc32df9347c789a865ecdca129cbef58c',
    clientDataJSON: '7b2274797065223a22776562617574686e2e637265617465222c226368616c6c656e6765223a2265476e4374334c55745936366b336a506a796e6962506b31716e666644616966715a774c33417032392d55222c226f726967696e223a2268747470733a2f2f6578616d706c652e6f7267222c2263726f73734f726967696e223a66616c73652c22657874726144617461223a22636c69656e74446174614a534f4e206d617920626520657874656e6465642077697468206164646974696f6e616c206669656c647320696e20746865206675747572652c207375636820617320746869733a205539685458764b453255526b4d6e625f3078594856673d3d227d',
    attestationObject: 'a363666d74667061636b65646761747453746d74a263616c67266373696758483046022100ae045923ded832b844cae4d5fc864277c0dc114ad713e271af0f0d371bd3ac540221009077a088ed51a673951ad3ba2673d5029bab65b64f4ea67b234321f86fcfac5d68617574684461746158a4bfabc37432958b063360d3ad6461c9c4735ae7f8edd46592a5e0f01452b2e4b55d00000000df850e09db6afbdfab51697791506cfc0020455ef34e2043a87db3d4afeb39bbcb6cc32df9347c789a865ecdca129cbef58ca5010203262001215820eb151c8176b225cc651559fecf07af450fd85802046656b34c18f6cf193843c5225820927b8aa427a2be1b8834d233a2d34f61f13bfd44119c325d5896e183fee484f2',
  },
};

interface FromChrome {
  /** What was stored for it before this module. */
  row: {
    credentialId: string;
    publicKey: string;
    counter: number;
    transports: string[] | null;
    backedUp: boolean;
  };
  made?: Record<string, string>;
  /** Signing in with it. */
  used?: Record<string, string>;
}
/** Chrome 159 with its virtual devices, on http://localhost:41973. */
// prettier-ignore
export const CHROME: Record<string, FromChrome> = {
  'one that is synced': {
    row: { credentialId: 'FdFaBrYyCH_IPVfyMnkm8JZDQcmvhsnwCsyB5HKEoHQ', publicKey: 'pAEBAycgBiFYIHTXtXmdyGv72bMOHD6Lg_GRXlHc6vN8qPkHXT4GasO-', counter: 1, transports: ['internal'], backedUp: true },
    made: {
      challenge: 'XqeKdHi-Xm7uz7tUOnBWVMFu8bfZwzUp1ImcEAtO3mQ',
      clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIiwiY2hhbGxlbmdlIjoiWHFlS2RIaS1YbTd1ejd0VU9uQldWTUZ1OGJmWnd6VXAxSW1jRUF0TzNtUSIsIm9yaWdpbiI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDE5NzMiLCJjcm9zc09yaWdpbiI6ZmFsc2V9',
      attestationObject: 'o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YViBSZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2NdAAAAAQECAwQFBgcIAQIDBAUGBwgAIBXRWga2Mgh_yD1X8jJ5JvCWQ0HJr4bJ8ArMgeRyhKB0pAEBAycgBiFYIHTXtXmdyGv72bMOHD6Lg_GRXlHc6vN8qPkHXT4GasO-',
    },
    used: {
      challenge: 'VJ4audyRpXtcyaKwq3NZPPNvnXplv-xzWx4-ctG_Wso',
      clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uZ2V0IiwiY2hhbGxlbmdlIjoiVko0YXVkeVJwWHRjeWFLd3EzTlpQUE52blhwbHYteHpXeDQtY3RHX1dzbyIsIm9yaWdpbiI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDE5NzMiLCJjcm9zc09yaWdpbiI6ZmFsc2V9',
      authenticatorData: 'SZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2MdAAAAAg',
      signature: 'R2oOSdCO0BvaiQUwuGxHIf0tdG6TpLbBlFvKNpzVaz7PLvKThXrm4EFPSU7fye0brlSX_xm04jdbc4Xsit7dAw',
      userHandle: 'MTIzNDU2Nzg5MDEyMzQ1Njc4OQ',
    },
  },
  // With extension data: credProtect.
  'a security key': {
    row: { credentialId: 'mtWDEUNlEYQ1zqdi1xdNtAH_3JfVPFXSsPLzzz0hhmU', publicKey: 'pAEBAycgBiFYICeQmXZF3I2UyiN20ggSgj4oShuE1R0ha9ifKRYAMqmC', counter: 1, transports: ['usb'], backedUp: false },
    made: {
      challenge: 'kZX1T_LXKLgjg1qh5URUqUzvNzbU8Ew89u5KtfQ6jLc',
      clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIiwiY2hhbGxlbmdlIjoia1pYMVRfTFhLTGdqZzFxaDVVUlVxVXp2TnpiVThFdzg5dTVLdGZRNmpMYyIsIm9yaWdpbiI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDE5NzMiLCJjcm9zc09yaWdpbiI6ZmFsc2V9',
      attestationObject: 'o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YViPSZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2PFAAAAAQAAAAAAAAAAAAAAAAAAAAAAIJrVgxFDZRGENc6nYtcXTbQB_9yX1TxV0rDy8889IYZlpAEBAycgBiFYICeQmXZF3I2UyiN20ggSgj4oShuE1R0ha9ifKRYAMqmCoWtjcmVkUHJvdGVjdAI',
    },
    used: {
      challenge: 'glKZqBWdgB2XREo9-8agPSa-BvQER5j6Q5hA-_5ZZ4w',
      clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uZ2V0IiwiY2hhbGxlbmdlIjoiZ2xLWnFCV2RnQjJYUkVvOS04YWdQU2EtQnZRRVI1ajZRNWhBLV81Wlo0dyIsIm9yaWdpbiI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDE5NzMiLCJjcm9zc09yaWdpbiI6ZmFsc2V9',
      authenticatorData: 'SZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2MFAAAAAg',
      signature: '5VZNEMsAulWL2qL_xHkySvMU-zPci653rmSxpZjvDhZjRNgfwEJ1v1EbszltuPoQ0GNfqnUNwmEJbTlJh2VmDA',
      userHandle: 'MTIzNDU2Nzg5MDEyMzQ1Njc4OQ',
    },
  },
  // ES256. It can't check who holds it.
  'an old security key': {
    row: { credentialId: 'gN7vQ6-ZTqvTCos2rjxlk8kSRorXohQKsSaKaWeCYws', publicKey: 'pQECAyYgASFYIPm2zZ0dOGP71iTyLoE23I0P2Sn78NepxRRPCCr-XoN3IlgguVx19P_IkjzSrVsChS7YD4-CLRVJTz_2iLoP6xvOSqE', counter: 0, transports: ['usb'], backedUp: false },
    made: {
      challenge: 'JIb8YvArnqbPjg1j6U-MkBz3OgaqE7dcvFezCYw_tw4',
      clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIiwiY2hhbGxlbmdlIjoiSkliOFl2QXJucWJQamcxajZVLU1rQnozT2dhcUU3ZGN2RmV6Q1l3X3R3NCIsIm9yaWdpbiI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDE5NzMiLCJjcm9zc09yaWdpbiI6ZmFsc2V9',
      attestationObject: 'o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YVikSZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2NBAAAAAAAAAAAAAAAAAAAAAAAAAAAAIIDe70OvmU6r0wqLNq48ZZPJEkaK16IUCrEmimlngmMLpQECAyYgASFYIPm2zZ0dOGP71iTyLoE23I0P2Sn78NepxRRPCCr-XoN3IlgguVx19P_IkjzSrVsChS7YD4-CLRVJTz_2iLoP6xvOSqE',
    },
  },
  // RS256, as Windows Hello has it. Now and then Chrome adds a member to the
  // client data, so that nobody comes to rely on what is in there.
  'one with RSA': {
    row: { credentialId: 'a2V5IC0yNTcgMDEyMzQ1Njc4OQ', publicKey: 'pAEDAzkBACBZAQC6RXqfIcmVlRQ3FzBrnWUMUhKNIZNTgP-s-e_SJLhts8OOQZPipXedMOvlC1x9kCcdx991uIdC0fTmV1-hwvVRm68bCXXSkexh5oYd8K6SXqPvOjhbtH1SVYIfVbGQnFCmNUAPbctRiRyNFnmQYkjB1DE8NJws2KzjJEMmgnUviYobwKd-pqVJvuTVTiqVmBq1oZ__qJvyfBAPQnvv6NjqaaQFz2T21VCSInOgPBxm8nbYEzZRwX83hT3NoxhVvONJMsuVekk5nzuFo1RC3fERsiDhQRbjnkrrhDCI_UW60I3mWY_mCImufcQVQtoW1fMgEw44ltuDOZ83H6PI2PrtIUMBAAE', counter: 3, transports: null, backedUp: false },
    used: {
      challenge: 'L49mpTwdR0RR2AFRIcJZPkaXf54ZwumyC7PU9mw5Ad8',
      clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uZ2V0IiwiY2hhbGxlbmdlIjoiTDQ5bXBUd2RSMFJSMkFGUkljSlpQa2FYZjU0Wnd1bXlDN1BVOW13NUFkOCIsIm9yaWdpbiI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDE5NzMiLCJjcm9zc09yaWdpbiI6ZmFsc2UsIm90aGVyX2tleXNfY2FuX2JlX2FkZGVkX2hlcmUiOiJkbyBub3QgY29tcGFyZSBjbGllbnREYXRhSlNPTiBhZ2FpbnN0IGEgdGVtcGxhdGUuIFNlZSBodHRwczovL2dvby5nbC95YWJQZXgifQ',
      authenticatorData: 'SZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2MFAAAABA',
      signature: 'GxRN2UiIjgueNG9Ff3UE1eYURhjpfWZSVG3TkR4xJcmMkRFYV1R68agu7mqICnJA8YRgnCT4Cborm2Mu1WNKn4wJ912PJF3iKJ2ob-Ahp5HWmtbztujn0ObUIYT90r5Kl79jx3jZ_ymXU-0boEMdwXbNYPv-rProBJq7-SPK1yF9E02gsFkbROjZ4ehPHXTSFiLUQC1FdrQqPfCeEUeIWlpxjnEsd8w2fPD9g6HTu01_LE-VdZqYSvzQQg64U95zCDqPKFJTkrF2Ngigo-fbiKnhYNPpolBN1WM6wnV7qQnjZGOTH-a9R-PAzCfXvAnvi2e0HCLqIQ2ET3xt5lrR5w',
      userHandle: 'MTIzNDU2Nzg5MDEyMzQ1Njc4OQ',
    },
  },
};
