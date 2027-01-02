// What the start script gives the website, without a browser:  node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SCRIPT = readFileSync(new URL('../src/page.js', import.meta.url), 'utf8');
const SERVER = { url: 'https://chat.example.com', host: 'chat.example.com', isDefault: false };
const APP = { origin: SERVER.url, server: SERVER, missing: ['PublicKeyCredential'], menuForTextOnly: true };

class PopStateEvent extends Event {}

/** Something in the page. `is`: the selectors it answers to, `inside`: those of what it lies in. */
class Element {
  constructor({ is = [], inside = [], isContentEditable = false } = {}) {
    Object.assign(this, { is, inside, isContentEditable });
  }
  matches(selector) { return this.is.some((one) => selector.startsWith(one)); }
  closest(selector) { return this.inside.some((one) => selector.includes(one)) ? this : null; }
}

/** A page with the start script in it, and everything it sends to the program. */
function open({ origin = SERVER.url, frame = false, selected = '', app = APP, colour, share } = {}) {
  const window = Object.assign(new EventTarget(), { PublicKeyCredential: class {}, PushManager: class {} });
  window.top = frame ? {} : window;
  const visited = [];
  const history = { pushState: (_state, _title, to) => visited.push(to) };
  const sent = [];
  const document = { querySelector: (what) => (colour && what === 'meta[name="theme-color"]' ? { content: colour } : null) };
  const said = [];
  const navigator = { mediaDevices: share && { getDisplayMedia: share } };
  const names = ['window', 'document', 'location', 'history', 'getSelection', 'Element', 'PopStateEvent', 'navigator', 'alert'];
  const script = Function(...names, `return (${SCRIPT})`)(
    window, document, { origin }, history, () => selected, Element, PopStateEvent, navigator, (text) => said.push(text),
  );
  script(app, (text) => sent.push(JSON.parse(text)));
  // As bridge.rs writes it.
  const hear = (word, value) =>
    window.dispatchEvent(new CustomEvent('zekktris-desktop', { detail: { word, value } }));
  return { window, sent, visited, said, hear, zekktris: window.zekktris, media: navigator.mediaDevices };
}

test('a frame and a page of another address get nothing', () => {
  for (const where of [{ frame: true }, { origin: 'https://evil.test' }, { origin: 'null' }, { origin: 'http://chat.example.com' }]) {
    const page = open(where);
    assert.equal('zekktris' in page.window || 'Notification' in page.window, false);
    page.hear('go', '/channel/1');
    assert.deepEqual([page.sent, page.visited], [[], []]);
  }
});

test('the website finds the ten names it knows, and can change none of them', () => {
  const { window, zekktris } = open();
  assert.deepEqual(Object.keys(zekktris).sort(), [
    'getIdleState', 'getOnScreen', 'getServer', 'isDesktop', 'onDownloadProgress', 'onIdleStateChange',
    'onOnScreenChange', 'openServerPicker', 'setAppIcon', 'setCallActive',
  ]);
  assert.equal(zekktris.isDesktop, true);
  assert.throws(() => { 'use strict'; window.zekktris = {}; }, TypeError);
  assert.throws(() => { 'use strict'; zekktris.isDesktop = false; }, TypeError);
});

test('what the website asks for reaches the program', () => {
  const { zekktris, sent } = open();
  zekktris.setCallActive(true);
  zekktris.setCallActive(false);
  zekktris.setCallActive('yes');
  zekktris.openServerPicker();
  zekktris.setAppIcon({ window: 'data:1', tray: 'data:2', more: 3 });
  zekktris.setAppIcon('data:3');
  zekktris.setAppIcon(undefined);
  assert.deepEqual(sent, [
    { ask: 'call', on: true },
    { ask: 'call', on: false },
    { ask: 'call', on: false },
    { ask: 'servers' },
    { ask: 'look', window: 'data:1', tray: 'data:2' },
    { ask: 'look', window: 'data:3' },
    { ask: 'look' },
  ]);
});

test('the bar gets its colour together with the icons', () => {
  const { zekktris, sent } = open({ colour: '#0a0f1c' });
  zekktris.setAppIcon({ window: 'data:1', tray: 'data:2' });
  assert.deepEqual(sent, [{ ask: 'look', window: 'data:1', tray: 'data:2', bar: '#0a0f1c' }]);
});

test('a notification goes through the program, and a click on it comes back', async () => {
  const { window, sent, hear } = open();
  const { Notification } = window;
  // The website asks for this before every one.
  assert.equal(Notification.permission, 'granted');
  assert.equal(await Notification.requestPermission(), 'granted');

  const clicks = [];
  const note = new Notification('Sam', { body: 'hello', tag: '7', icon: 'data:1', silent: true });
  note.onclick = () => clicks.push('first');
  const call = new Notification('Incoming call', { requireInteraction: true });
  call.onclick = () => clicks.push('call');
  assert.deepEqual(sent[0], { ask: 'notify', key: 'tag 7', title: 'Sam', body: 'hello', stays: false });
  assert.deepEqual({ ...sent[1], key: '' }, { ask: 'notify', key: '', title: 'Incoming call', body: '', stays: true });

  hear('clicked', 'tag 7');
  hear('clicked', sent[1].key);
  hear('clicked', 'one from before the page was loaded');
  assert.deepEqual(clicks, ['first', 'call']);
});

test('a notification with the same tag takes the place of the one before', () => {
  const { window, sent, hear } = open();
  const clicks = [];
  const [first, second] = ['first', 'second'].map((name) => {
    const note = new window.Notification(name, { tag: '7' });
    note.onclick = () => clicks.push(name);
    return note;
  });
  hear('clicked', 'tag 7');
  assert.deepEqual(clicks, ['second']);
  sent.length = 0;
  // The first one is gone already, and closing it must not take the second one away.
  first.close();
  assert.deepEqual(sent, []);
  second.close();
  second.close();
  assert.deepEqual(sent, [{ ask: 'takeBack', key: 'tag 7' }]);
  hear('clicked', 'tag 7');
  assert.deepEqual(clicks, ['second']);
});

test('the website is told which server it is', async () => {
  const { zekktris } = open();
  const server = await zekktris.getServer();
  assert.deepEqual(server, SERVER);
  server.url = 'changed';
  assert.deepEqual(await zekktris.getServer(), SERVER);
});

for (const [get, on, word] of [
  ['getOnScreen', 'onOnScreenChange', 'onScreen'],
  ['getIdleState', 'onIdleStateChange', 'idle'],
]) {
  test(`${get} waits for the answer, ${on} hears every change`, async () => {
    const { zekktris, sent, hear } = open();
    const changes = [];
    const leave = zekktris[on]((value) => changes.push(value));
    const answers = Promise.all([zekktris[get](), zekktris[get]()]);
    assert.deepEqual(sent, [{ ask: word }, { ask: word }]);
    hear(word, false);
    hear(`${word} now`, true);
    hear(`${word} now`, false);
    assert.deepEqual(await answers, [true, true]);
    assert.deepEqual(changes, [false]);
    leave();
    hear(word, true);
    assert.deepEqual(changes, [false]);
  });
}

test('the progress of a download comes as it is, to everybody who listens', () => {
  const { zekktris, hear } = open();
  const [a, b] = [[], []];
  zekktris.onDownloadProgress((p) => a.push(p));
  const leave = zekktris.onDownloadProgress((p) => b.push(p));
  const progress = { id: 'dl-1', filename: 'a.pdf', received: 1, total: 0, state: 'progressing' };
  hear('download', progress);
  leave();
  hear('download', { ...progress, state: 'completed' });
  assert.deepEqual(a, [progress, { ...progress, state: 'completed' }]);
  assert.deepEqual(b, [progress]);
});

test('a link changes the place in the website and loads nothing', () => {
  const { window, visited, hear } = open();
  const heard = [];
  window.addEventListener('popstate', () => heard.push([...visited]));
  hear('go', '/channel/123');
  assert.deepEqual(visited, ['/channel/123']);
  assert.deepEqual(heard, [['/channel/123']]);
});

test('a computer that lets nobody share says so, and a change of mind says nothing', async () => {
  const refuses = (name, after) => () =>
    new Promise((_, no) => setTimeout(() => no(Object.assign(new Error(), { name })), after));
  const told = async (share) => {
    const { media, said } = open({ share });
    await assert.rejects(media.getDisplayMedia({ video: true }));
    return said.length;
  };
  assert.equal(await told(refuses('NotAllowedError', 5)), 1);
  assert.equal(await told(refuses('NotAllowedError', 600)), 0);
  // The website has words of its own for everything else.
  assert.equal(await told(refuses('NotReadableError', 5)), 0);

  const { media, said } = open({ share: async (wishes) => ({ stream: wishes }) });
  assert.deepEqual([await media.getDisplayMedia({ video: true }), said], [{ stream: { video: true } }, []]);
  assert.equal(open().media, undefined);
});

test('what the engine cannot do is gone', () => {
  const { window } = open();
  assert.equal('PublicKeyCredential' in window, false);
  assert.equal('PushManager' in window, true);
});

test("the engine's own menu is for text only", () => {
  const menu = (at, more) => {
    const { window } = open(more);
    const event = new Event('contextmenu', { cancelable: true });
    Object.defineProperty(event, 'target', { value: at });
    window.dispatchEvent(event);
    return !event.defaultPrevented;
  };
  assert.equal(menu(new Element({ is: ['textarea'] })), true);
  assert.equal(menu(new Element({ isContentEditable: true })), true);
  assert.equal(menu(new Element(), { selected: 'some words' }), true);
  assert.equal(menu(new Element()), false);
  assert.equal(menu(new Element({ inside: ['a[href]'] }), { selected: 'a link' }), false);
  assert.equal(menu({}, { selected: 'some words' }), false);
  assert.equal(menu(new Element(), { app: { ...APP, menuForTextOnly: false } }), true);
});
