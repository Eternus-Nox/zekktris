import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Channel, FamilySummary } from '@zekktris/client';
import { clearLocalKey, computeVerifier, decryptForDm, fittingKey, hasLocalKey, saveLocalKey } from '../src/lib/e2ee';
import { sealFor, sealOf } from '../src/lib/sealedSend';
import type { SendInput } from '../src/lib/sendPayload';

// What goes into a one-to-one chat is sealed by what the chat is at that
// moment: a Retry minutes later can meet another one than the first try did.
const CHAT = '123456789012345678';
const KEY = 'YimdlwXN5XtC7BY6H+EsKc8JTSMycfv9Cl2dBSNg2wo=';
const OTHER_KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';

const chat = (over: Partial<Channel> = {}) =>
  ({ id: CHAT, type: 'dm', e2eeEnabled: false, recipients: [{ id: '2' }], ...over }) as unknown as Channel;
const encrypted = async (key = KEY) => chat({ e2eeEnabled: true, e2eeVerifier: await computeVerifier(key) });
const supervisedBy = (...ids: string[]) => ({ supervisedBy: ids.map((id) => ({ id })) }) as unknown as FamilySummary;
const photo = () => new File([new Uint8Array(3)], 'a.jpg', { type: 'image/jpeg' });

/** Sealed input, or the test fails with the refusal. */
async function sealed(channel: Channel, input: SendInput, supervision: FamilySummary | null = null): Promise<SendInput> {
  const r = await sealFor(channel, supervision, input);
  if ('refusal' in r) throw new Error(r.refusal);
  return r.input;
}
const refusal = async (channel: Channel, input: SendInput) => {
  const r = await sealFor(channel, null, input);
  return 'refusal' in r ? r.refusal : null;
};

describe('sealing what goes into a chat', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { isSecureContext: true });
    saveLocalKey(CHAT, KEY);
  });
  afterEach(() => {
    clearLocalKey(CHAT);
    vi.unstubAllGlobals();
  });

  it('leaves everything as typed where the chat is not encrypted', async () => {
    const files = [photo()];
    expect(await sealed(chat(), { content: 'hi', files, replyToId: '7' })).toEqual({
      content: 'hi',
      files,
      replyToId: '7',
      seal: { words: 'hi', key: null },
      encryptAttachmentsForDm: undefined,
    });
    // Nor in a server, whatever its fields say.
    expect((await sealed(chat({ type: 'guild_text', e2eeEnabled: true }), { content: 'hi' })).content).toBe('hi');
  });

  it('encrypts words and files where it is', async () => {
    const channel = await encrypted();
    const out = await sealed(channel, { content: 'secret', files: [photo()] });
    expect(out.content).toMatch(/^zkE2EE\/3:/);
    expect(await decryptForDm(out.content, CHAT)).toBe('secret');
    expect(out.encryptAttachmentsForDm).toBe(CHAT);
    expect(out.seal).toEqual({ words: 'secret', key: channel.e2eeVerifier });
    // Files alone: no text is made up for them.
    expect(await sealed(channel, { content: '', files: [photo()] })).toMatchObject({
      content: '',
      encryptAttachmentsForDm: CHAT,
    });
  });

  it('does it anew, from the words as typed, when the chat has changed', async () => {
    const files = [photo()];
    const open = await sealed(chat(), { content: 'hello', files });
    // Encrypted since: nothing of it goes readable any more.
    const channel = await encrypted();
    expect(sealOf(channel, null)).not.toBe(open.seal!.key);
    const closed = await sealed(channel, open);
    expect(await decryptForDm(closed.content, CHAT)).toBe('hello');
    expect(closed.encryptAttachmentsForDm).toBe(CHAT);
    // A new password since.
    saveLocalKey(CHAT, OTHER_KEY);
    const rekeyed = await encrypted(OTHER_KEY);
    expect(sealOf(rekeyed, null)).not.toBe(closed.seal!.key);
    const again = await sealed(rekeyed, closed);
    expect(await decryptForDm(again.content, CHAT)).toBe('hello');
    // And off again: readable, files and all.
    expect(await sealed(chat(), again)).toEqual({ ...open, seal: { words: 'hello', key: null } });
  });

  it('sends nothing without the password, or with one that is not the chat\'s any more', async () => {
    const channel = await encrypted(OTHER_KEY);
    const ask = 'Enter the conversation password to send encrypted messages.';
    // The one kept here is an old one: dropped, also for files without words.
    expect(await refusal(channel, { content: '', files: [photo()] })).toBe(ask);
    expect(hasLocalKey(CHAT)).toBe(false);
    expect(await refusal(channel, { content: 'secret' })).toBe(ask);
  });

  it('drops a password only if it is the old one', async () => {
    const [verifier, other] = [await computeVerifier(KEY), await computeVerifier(OTHER_KEY)];
    expect(await fittingKey(CHAT, verifier)).not.toBeNull();
    // Nothing said of the chat's.
    expect(await fittingKey(CHAT)).not.toBeNull();
    // The present one is typed while the old one is being looked at.
    const looking = fittingKey(CHAT, other);
    saveLocalKey(CHAT, OTHER_KEY);
    expect(await looking).toBeNull();
    expect(await fittingKey(CHAT, other)).not.toBeNull();
    expect(await fittingKey(CHAT, verifier)).toBeNull();
    expect(hasLocalKey(CHAT)).toBe(false);
  });

  it('refuses what an encrypted chat can not take', async () => {
    const channel = await encrypted();
    const poll = { question: 'Lunch?', options: ['Yes', 'No'], durationHours: 24 };
    expect(await refusal(channel, { content: '', poll })).toBe("Polls can't be sent in an encrypted chat.");
    expect(await refusal(channel, { content: 'x'.repeat(2963) })).toBeNull();
    expect(await refusal(channel, { content: 'x'.repeat(2964) })).toBe(
      'This message is too long for an encrypted chat. Shorten it and try again.',
    );
    vi.stubGlobal('window', { isSecureContext: false });
    expect(await refusal(channel, { content: 'secret' })).toMatch(/https/);
  });

  it('needs no password for a sticker', async () => {
    clearLocalKey(CHAT);
    expect((await sealed(await encrypted(), { content: '', stickerId: '9' })).content).toBe('');
  });

  it('keeps a supervised child\'s chats readable, except with a guardian', async () => {
    const channel = await encrypted();
    expect((await sealed(channel, { content: 'hi' }, supervisedBy('9'))).content).toBe('hi');
    expect((await sealed(channel, { content: 'hi' }, supervisedBy('2'))).content).toMatch(/^zkE2EE/);
  });
});
