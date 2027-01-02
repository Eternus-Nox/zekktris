// What the start script gives the website, without a browser:  node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = (name) => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');
const SCRIPT = source('page.js');
const SERVER = { url: 'https://chat.example.com', host: 'chat.example.com', isDefault: false };
const APP = { origin: SERVER.url, server: SERVER, missing: ['PublicKeyCredential'], sharesSound: false };

class PopStateEvent extends Event {}

/** The dot that a canvas has after it was filled. Only the way `#rrggbb` is known here. */
const canvas = () => {
  const brush = { fillRect() {}, getImageData: () => ({ data: [1, 3, 5].map((at) => parseInt(brush.fillStyle.slice(at, at + 2), 16)) }) };
  return { getContext: () => brush };
};

/** A page with the start script in it, and everything it sends to the program. `colours`: what its style sheet says. */
function open({ origin = SERVER.url, frame = false, colour, colours = {}, share, app } = {}) {
  const window = Object.assign(new EventTarget(), { PublicKeyCredential: class {}, PushManager: class {} });
  window.top = frame ? {} : window;
  const visited = [];
  const history = { pushState: (_state, _title, to) => visited.push(to) };
  const sent = [];
  const document = {
    querySelector: (what) => (colour && what === 'meta[name="theme-color"]' ? { content: colour } : null),
    createElement: canvas,
  };
  const getComputedStyle = () => ({ getPropertyValue: (name) => colours[name] ?? '' });
  const said = [];
  const navigator = { mediaDevices: share && { getDisplayMedia: share } };
  const names = ['window', 'document', 'location', 'history', 'PopStateEvent', 'navigator', 'alert', 'getComputedStyle'];
  const script = Function(...names, `return (${SCRIPT})`)(
    window, document, { origin }, history, PopStateEvent, navigator, (text) => said.push(text), getComputedStyle,
  );
  script({ ...APP, ...app }, (text) => sent.push(JSON.parse(text)));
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
  const accents = [null, null];
  assert.deepEqual(sent, [
    { ask: 'call', on: true },
    { ask: 'call', on: false },
    { ask: 'call', on: false },
    { ask: 'servers' },
    { ask: 'look', window: 'data:1', tray: 'data:2', accents },
    { ask: 'look', window: 'data:3', accents },
    { ask: 'look', accents },
  ]);
});

test('the bar gets its colours together with the icons', () => {
  const { zekktris, sent } = open({ colour: '#0a0f1c', colours: { '--accent': '#3dd7ec', '--accent-2': '#00ff0a' } });
  zekktris.setAppIcon({ window: 'data:1', tray: 'data:2' });
  assert.deepEqual(sent, [
    { ask: 'look', window: 'data:1', tray: 'data:2', bar: '#0a0f1c', accents: ['#3dd7ec', '#00ff0a'] },
  ]);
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

test('the program knows for how long somebody chooses what to share', async () => {
  const picks = (page) => page.sent.filter((it) => it.ask === 'picks').map((it) => it.on);
  let choose;
  const page = open({ share: () => new Promise((resolve, reject) => { choose = { resolve, reject }; }) });
  for (const done of ['resolve', 'reject']) {
    page.sent.length = 0;
    const shares = page.media.getDisplayMedia({ video: true });
    assert.deepEqual(picks(page), [true]);
    choose[done](Object.assign(new Error('no'), { name: 'AbortError' }));
    await shares.catch(() => {});
    assert.deepEqual(picks(page), [true, false]);
  }
});

test('the sound of a shared screen can be chosen, and the sound of the call stays out of it', async () => {
  const wished = async (wishes, app = { sharesSound: true }) => {
    let got;
    await open({ app, share: async (wishes) => { got = wishes; } }).media.getDisplayMedia(wishes);
    return got;
  };
  const sound = { systemAudio: 'include', windowAudio: 'window', audio: { restrictOwnAudio: true } };
  // As the website asks: what it leaves open is there, without a value.
  assert.deepEqual(await wished({ audio: true, video: { frameRate: 30 }, systemAudio: undefined }), { video: { frameRate: 30 }, ...sound });
  // What it says itself counts.
  const own = { audio: { restrictOwnAudio: false, channelCount: 1 }, systemAudio: 'exclude', windowAudio: 'system' };
  assert.deepEqual(await wished(own), own);
  // Nothing is added where nobody wants sound, or where the engine has none to share.
  for (const silent of [{ video: true }, { video: true, audio: false }, undefined]) assert.equal(await wished(silent), silent);
  const loud = { audio: true, video: true };
  assert.equal(await wished(loud, { sharesSound: false }), loud);
});

test('what the engine cannot do is gone', () => {
  const { window } = open();
  assert.equal('PublicKeyCredential' in window, false);
  assert.equal('PushManager' in window, true);
});

/** Something in a page. `is`: the selectors it answers to, `inside`: those of what it lies in. */
class Element {
  constructor({ is = [], inside = [], isContentEditable = false } = {}) {
    Object.assign(this, { is, inside, isContentEditable });
  }
  matches(selector) { return this.is.some((one) => selector.startsWith(one)); }
  closest(selector) { return this.inside.some((one) => selector.includes(one)) ? this : null; }
}

test('the website offers nobody to make an app of it', () => {
  const { window } = open();
  const offers = [];
  window.addEventListener('beforeinstallprompt', () => offers.push('an app'));
  const asks = new Event('beforeinstallprompt', { cancelable: true });
  window.dispatchEvent(asks);
  assert.deepEqual([offers, asks.defaultPrevented], [[], true]);
});

test("Apple's menu for the right mouse button is for text only", () => {
  const menu = (at, selected = '') => {
    const window = new EventTarget();
    Function('window', 'getSelection', 'Element', source('right_click.js'))(window, () => selected, Element);
    const event = new Event('contextmenu', { cancelable: true });
    Object.defineProperty(event, 'target', { value: at });
    window.dispatchEvent(event);
    return !event.defaultPrevented;
  };
  assert.equal(menu(new Element({ is: ['textarea'] })), true);
  assert.equal(menu(new Element({ isContentEditable: true })), true);
  assert.equal(menu(new Element(), 'some words'), true);
  assert.equal(menu(new Element()), false);
  assert.equal(menu(new Element({ inside: ['a[href]'] }), 'a link'), false);
  assert.equal(menu({}, 'some words'), false);
});

// ── Linux: what a page may share (share.js) ──

/** A page with that script in it. `asked`: what the page has asked Chromium for. `choose`: the program says what was chosen. */
function sharing({ frame = false, clicked = true } = {}) {
  class Navigator {
    getUserMedia() {}
    webkitGetUserMedia() {}
  }
  const asked = [];
  class MediaDevices {
    async getUserMedia(wishes) { return asked.push(wishes), 'a stream'; }
    async getDisplayMedia() { return 'whatever Chromium likes'; }
  }
  const navigator = Object.assign(new Navigator(), { mediaDevices: new MediaDevices(), userActivation: { isActive: clicked } });
  const window = {};
  window.top = frame ? {} : window;
  const said = [];
  // So early there is no `MediaDevices` in the window yet.
  const script = Function('window', 'navigator', 'Navigator', `return (${source('engine/cef/share.js')})`)(window, navigator, Navigator);
  return { asked, said, navigator, MediaDevices, media: navigator.mediaDevices, choose: script(() => said.push('wants to share')) };
}

const isRefused = { name: 'NotAllowedError' }, comesTooEarly = { name: 'InvalidStateError' };

test('a page shares what was chosen in our list, in the size it has asked for', async () => {
  const { media, asked, said, choose } = sharing();
  const stream = media.getDisplayMedia({ video: { width: { ideal: 1920, max: 2560 }, height: { ideal: 1080 }, frameRate: 30 }, audio: true });
  assert.deepEqual([said, asked], [['wants to share'], []]);
  choose('window:7:0');
  assert.equal(await stream, 'a stream');
  const plain = JSON.parse(JSON.stringify(asked));
  const limits = { maxWidth: 2560, maxHeight: 1080, maxFrameRate: 30 };
  assert.deepEqual(plain, [{
    video: { mandatory: { ...limits, chromeMediaSource: 'desktop', chromeMediaSourceId: 'window:7:0' } },
    audio: { mandatory: { chromeMediaSource: 'desktop' } },
  }]);
  // Once: nobody has chosen anything for the next one.
  choose('screen:1:0');
  assert.equal(asked.length, 1);
});

test('without a choice, without a click, in a frame and beside another wish nothing is shared', async () => {
  const closed = sharing();
  const stream = closed.media.getDisplayMedia();
  closed.choose('');
  await assert.rejects(stream, isRefused);

  const alone = sharing({ clicked: false });
  await assert.rejects(alone.media.getDisplayMedia(), comesTooEarly);
  const frame = sharing({ frame: true });
  await assert.rejects(frame.media.getDisplayMedia(), isRefused);
  assert.deepEqual([alone.said, frame.said, frame.choose], [[], [], undefined]);

  const twice = sharing();
  const first = twice.media.getDisplayMedia();
  await assert.rejects(twice.media.getDisplayMedia(), comesTooEarly);
  twice.choose('screen:1:0');
  assert.equal(await first, 'a stream');
});

test('no page can name a screen or a window itself', async () => {
  const { media, asked, navigator, MediaDevices } = sharing();
  const screen = { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: 'screen:1:0' }, optional: [{ chromeMediaSource: 'desktop' }] };
  await media.getUserMedia({ audio: screen, video: { ...screen, deviceId: 'the camera' } });
  await MediaDevices.prototype.getUserMedia.call(media, { video: Object.create(screen) });
  Object.prototype.mandatory = screen.mandatory;
  try {
    await media.getUserMedia({ audio: true, video: {} });
    for (const { audio, video } of asked) for (const wish of [audio, video]) assert.equal(wish?.mandatory ?? wish?.optional, wish === true ? screen.mandatory : undefined);
  } finally {
    delete Object.prototype.mandatory;
  }
  assert.deepEqual(asked.map(({ video }) => ({ ...video })), [{ deviceId: 'the camera' }, {}, {}]);
  assert.deepEqual([navigator.getUserMedia, navigator.webkitGetUserMedia], [undefined, undefined]);
});

test('a microphone and a camera are asked for as before', async () => {
  const { media, asked } = sharing();
  await media.getUserMedia({ audio: { echoCancellation: true, deviceId: { exact: 'one' } }, video: false });
  await media.getUserMedia({ audio: true });
  assert.deepEqual(JSON.parse(JSON.stringify(asked)), [{ audio: { echoCancellation: true, deviceId: { exact: 'one' } }, video: false }, { audio: true }]);
});
