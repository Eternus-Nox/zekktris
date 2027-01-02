import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { getApp } from '../src/lib/request';

/** Rust takes and refuses the same: `an_app_says_what_it_is` in rust/crates/zk-app/src/device.rs. */
const app = new Hono().get('/', (c) => c.json(getApp(c)));
const of = async (said?: string) =>
  (await app.request('/', { headers: said === undefined ? {} : { 'X-Zekktris-App': said } })).json();

const LONGEST = `web/${'1'.repeat(80)}`;

it.each(['ios/6.0.18', 'web/20270101.2035', 'android/5.0.8; more=1', 'ab/1', LONGEST])('takes %s', async (said) => {
  expect(await of(said)).toBe(said);
});

it.each([undefined, '', 'ios', 'ios/', '/6.0', 'a/1', 'iOS/6.0', 'ios/ 6', 'ios/-1', 'abcdefghijklmnopq/1', `${LONGEST}1`, 'ios/6\xe9', 'ios/6\t0'])(
  'takes %j for nothing',
  async (said) => {
    expect(await of(said)).toBeNull();
  },
);
