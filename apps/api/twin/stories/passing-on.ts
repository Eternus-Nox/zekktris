/**
 * What can go wrong between a client and the server when another program stands
 * in between: B with zk-server in front of it.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import type { Upload } from '../side';
import type { Story } from '../twin';

const MB = 1024 * 1024;
/** Node takes none that is shorter than 27 characters. */
const BOUNDARY = '-- the end of a part of the twin run --'.replaceAll(' ', '-');

/** A file in a form, `rate` MB a second. */
function file(size: number, { rate = 200, chunked = false, stopAt = Infinity, field = 'file' } = {}): {
  headers: Record<string, string>;
  upload: Upload;
} {
  const head = Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${field}"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    upload: {
      length: chunked ? null : head.length + size + tail.length,
      givesUp: stopAt < size,
      async *parts() {
        yield head;
        const part = Buffer.alloc(MB / 4, 'twin');
        for (let sent = 0; sent < Math.min(size, stopAt); sent += part.length) {
          yield part.subarray(0, Math.min(size, stopAt) - sent);
          await sleep(1000 / rate / 4);
        }
        yield tail;
      },
    },
  };
}

const refused: Story = {
  name: 'passing on: an upload refused while it still comes',
  async tell({ post, town }) {
    const messages = `/channels/${town.channels.general}/messages`;
    const icon = `/guilds/${town.garden}/icon`;
    // Two seconds of it.
    const big = file(60 * MB, { rate: 30 });
    for (const to of ['/users/@me/avatar', icon, messages, '/nowhere']) await post(null, to, undefined, big);
    for (const to of [icon, `/channels/${town.channels.gone}/messages`, '/nowhere']) await post(town.nick, to, undefined, big);
    for (const chunked of [false, true]) await post(town.nick, '/users/@me/avatar', undefined, file(100 * MB, { rate: 300, chunked }));
    await post(town.nick, messages, undefined, file(3000 * MB, { rate: 30 }));
    for (let i = 0; i < 12; i++) await post(town.nick, '/users/@me/banner', undefined, file(1000));
    await post(town.nick, '/users/@me/banner', undefined, big);
  },
};

const arrives: Story = {
  name: 'passing on: an upload that arrives',
  async tell({ post, get, town }) {
    const to = `/channels/${town.channels.general}/messages`;
    for (const chunked of [false, true]) await post(town.nick, to, undefined, file(40 * MB, { chunked, field: 'files[0]' }));
    await get(town.nick, `${to}?limit=2`);
  },
};

const givenUp: Story = {
  name: 'passing on: someone gives up',
  async tell({ post, get, town }) {
    const to = `/channels/${town.channels.general}/messages`;
    for (const chunked of [false, true]) {
      await post(town.nick, to, undefined, file(40 * MB, { chunked, stopAt: 5 * MB, field: 'files[0]' }));
    }
    await get(town.nick, `${to}?limit=2`);
  },
};

export default [refused, arrives, givenUp];
