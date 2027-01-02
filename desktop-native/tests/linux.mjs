// What only Linux has: notifications, the icon beside the clock and the menu of all programs as its desktops have them, their
// dialogs for files, and the app's own list of what can be shared. Build the app first: cargo build --features stand-in
//   bash tests/desk.sh x11 node --test tests/linux.mjs        or with gnome
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PROGRAM, WAYLAND, hand, linux, screen, until, wait } from './app.mjs';
import { app, at, home, processOf, question, scratch } from './made-up.mjs';

const { HANDS, find, gnome, run, shares, shown, touch } = linux;
const nothing = () => {};
const onGnome = WAYLAND ? app : nothing;
/** The app as one file, as people get it. */
const onePacked = PROGRAM.endsWith('.AppImage') ? app : nothing;
const ID = 'test.zekktris.desktop';
const data = (path) => join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), path);
const config = (path) => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), path);

/** What goes over the desktop's bus. */
function listen(rule) {
  const line = spawn('dbus-monitor', ['--session', rule], { stdio: ['ignore', 'pipe', 'ignore'] });
  let all = '';
  line.stdout.on('data', (data) => (all += data));
  return { said: () => all, end: () => line.kill() };
}

// ── Around the window ──

app('the page is locked into a process of its own', async (app) => {
  const page = await processOf(app);
  const state = readFileSync(`/proc/${page}/status`, 'utf8');
  assert.match(state, /^Seccomp:\s*2$/m);
  assert.ok(/^NSpid:\s*(.+)$/m.exec(state)[1].split('\t').length > 1, 'it sees no other processes');
});

app('a question lies in the window, and nothing under it hears the mouse or the keys', async (app) => {
  const asks = async () => {
    await app.js(`void (window.said = 'nothing', setTimeout(() => (window.said = confirm('Leave this server?')), 50))`);
    assert.deepEqual(await question(app), [['Leave this server?'], ['Cancel', 'OK']]);
    await wait(500);
  };
  const isInTheMiddle = async () => {
    const { small: [left, top, width, height], size } = await app.look();
    return Math.abs(left - (size[0] - width) / 2) < 1 && Math.abs(top - (size[1] - height) / 2) < 1;
  };
  const says = (what) => until(`the answer ${what}`, () => app.js(`window.said === ${what}`));
  await app.js(`void (window.heard = [], ['mousedown', 'mouseup', 'keydown', 'wheel'].forEach((what) => window.addEventListener(what, () => heard.push(what))))`);

  await asks();
  screen('a question');
  assert.ok(await isInTheMiddle());
  // As before, for the program too: otherwise the icon would ask for a look at what somebody is looking at.
  assert.ok((await app.look())['in front']);
  // Beside it, and on the button that closes the window.
  await app.click(60, 300);
  await app.click((await app.look()).size[0] - 23, 16);
  await app.key('a');
  // The window can still be moved and made larger, and the question stays in the middle.
  const [left, top] = linux.where(app.program.pid);
  await hand('press', left + 300, top + 16, 'twice');
  await until('a large window', async () => (await app.look()).maximized);
  await until('the question in the middle of it', isInTheMiddle);
  await wait(500);
  screen('a question in a large window');
  await hand('press', 300, linux.LARGE[1] + 16, 'twice');
  await until('the window as before', async () => !(await app.look()).maximized);
  await app.key('Enter');
  await says(true);

  await asks();
  await app.key('Esc');
  await says(false);
  // Another button than the one that Enter presses.
  await asks();
  await app.key('Tab');
  await app.key('Tab');
  await app.key('Tab');
  await app.key('a');
  await app.press('Cancel');
  await says(false);
  // Somebody who closes the window means the question.
  await asks();
  HANDS.close(linux.windowOf(app.program.pid));
  await says(false);
  assert.ok((await app.look()).visible);
  assert.deepEqual(await app.js('heard'), []);
  await app.key('b');
  await until('the page has the keyboard again', () => app.js(`String(heard) === 'keydown'`));
});

app('the desktop shows a notification, and a click on it brings the window', async (app) => {
  if (WAYLAND) run('gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'true');
  await app.js(`void (() => {
    const note = new Notification('Sam & <b>Kim</b>', { body: 'Good morning <i>to</i> all', tag: '7' });
    note.onclick = () => { note.close(); window.clicked = true; };
  })()`);
  const { x, y } = await shown(/Good morning/);
  screen('a notification');
  await hand('press', x, y);
  await until('the page hears it', () => app.js('window.clicked === true'));
  await until('the window', async () => (await app.look()).visible);
  await until('the window in front', () => HANDS.front() === app.program.pid);
  await until('it is gone', () => !find(/Good morning/).length);
}, { given: ['--hidden'] });

app('the desktop hears how much is unread, and how far a file is', async (app) => {
  const line = listen(`type='signal',interface='com.canonical.Unity.LauncherEntry'`);
  const says = (what) => until(`${what}`, () => what.test(line.said().replace(/\s+/g, ' ')));
  try {
    await wait(500);
    await app.js(`void (document.title = '(3) #general · Zekktris')`);
    await says(new RegExp(`string "application://${ID}.desktop" .*string "count" variant int64 3 .*string "count-visible" variant boolean true`));
    await app.js(`void (document.title = '#general · Zekktris')`);
    await says(/count-visible" variant boolean false/);
  } finally {
    line.end();
  }
});

/** The icon beside the clock, asked for over the bus as a desktop does. */
function trayOf(app) {
  const name = run('busctl', '--user', 'list', '--no-legend', '--no-pager').match(new RegExp(`org\\.kde\\.StatusNotifierItem-${app.program.pid}-\\d+`))[0];
  const ask = (...given) => JSON.parse(run('busctl', '--user', '--json=short', ...given)).data;
  const menu = () => ask('call', name, '/MenuBar', 'com.canonical.dbusmenu', 'GetLayout', 'iias', 0, -1, 0)[1][2].map(({ data: [id, about] }) => ({
    id, label: about.label?.data, line: about.type?.data === 'separator', ticked: about['toggle-state']?.data === 1,
  }));
  return {
    about: (what) => ask('get-property', name, '/StatusNotifierItem', 'org.kde.StatusNotifierItem', what),
    lines: () => menu().map(({ label, line, ticked }) => (line ? '-' : `${ticked ? '✓ ' : ''}${label}`)),
    choose: (label) => run('busctl', '--user', 'call', name, '/MenuBar', 'com.canonical.dbusmenu', 'Event', 'isvu', menu().find((it) => it.label === label).id, 'clicked', 's', '', 0),
  };
}

app('the icon beside the clock says everything a desktop asks for', async (app) => {
  const tray = await until('the icon', () => trayOf(app));
  assert.deepEqual([tray.about('Id'), tray.about('Title'), tray.about('Category')], [ID, 'Zekktris', 'Communications']);
  assert.deepEqual(tray.about('IconPixmap').map(([wide]) => wide), [16, 22, 24, 32, 48, 64]);
  assert.deepEqual(tray.lines(), await app.do('tray'));
  await app.js(`void (document.title = '(2) #general · Zekktris')`);
  await until('the number', () => JSON.stringify(tray.about('ToolTip')).includes('Zekktris — 2 unread'));

  const before = home.wanted('/');
  tray.choose('Reload');
  await until('the page again', () => home.wanted('/') === before + 1);
  await at(app, '/');
  tray.choose('Close to tray');
  await until('the tick is gone', () => tray.lines().includes('Close to tray'));
});

onGnome('on Ubuntu the icon is in the bar, and its menu opens there', async (app) => {
  const icon = () => gnome(`const it = Object.entries(Main.panel.statusArea).find(([name]) => name.startsWith('appindicator'))?.[1];
    if (!it) return null; const [x, y] = it.get_transformed_position(), [wide, high] = it.get_transformed_size(); return [x + wide / 2, y + high / 2];`);
  const place = await until('the icon', icon);
  await wait(1_000);
  screen('the icon beside the clock');
  await hand('press', ...place);
  await shown(/Change server/);
  screen('the menu of the icon');
  const before = home.wanted('/');
  await touch(/^Reload/);
  await until('the page again', () => home.wanted('/') === before + 1);
});

app('a wrong word gets a red line: the right mouse button knows better ones, or learns it', async (app) => {
  const write = async (text) => {
    await app.js(`void (document.body.innerHTML = '<textarea spellcheck="true" style="position:fixed;inset:32px 0 0;width:100%;font-size:40px;color:#000;background:#fff"></textarea>', document.querySelector('textarea').focus())`);
    for (const key of text) await app.key(key);
  };
  const offered = async () => {
    await app.key('Esc');
    app.orders.length = 0;
    await app.rightClick(120, 62);
    await until('a menu', () => app.saw(/^Offers/));
    await wait(500);
    return app.orders.find((order) => /^Offers/.test(order));
  };
  // Chromium looks words up behind everything else, and is slow at first.
  const wrong = () => until('a menu with better words', async () => (await wait(1_000), await offered()).match(/spellcheck/g)?.length);
  await write('a wrongg word ');
  await wrong();
  screen('the menu for a wrong word');
  for (const key of ['Down', 'Enter']) await app.key(key);
  await until('the right word', () => app.js(`document.querySelector('textarea').value === 'a wrong word '`));

  await write('a wrongg word ');
  // Behind the better ones.
  for (let count = await wrong(); count; count--) await app.key('Down');
  await app.key('Enter');
  const dictionary = data(`${ID}/Chromium/Default/Custom Dictionary.txt`);
  await until('Chromium knows it', () => existsSync(dictionary) && /^wrongg$/m.test(readFileSync(dictionary, 'utf8')));
  await write('a wrongg word ');
  await wait(3_000);
  assert.doesNotMatch(await offered(), /spellcheck/);
});

app('"Start on login" is a file that starts exactly this program', async (app) => {
  const file = config(`autostart/${ID}.desktop`);
  await app.choose('Start on login');
  await until('the file', () => existsSync(file));
  run('desktop-file-validate', file);
  const text = readFileSync(file, 'utf8');
  if (PROGRAM.endsWith('.AppImage')) assert.ok(text.includes(`\nExec="${PROGRAM}" --hidden\n`), text);
  else assert.match(text, /\nExec=".+\/zekktris-desktop" --hidden\n/);
  await app.choose('Start on login');
  await until('it is gone', () => !existsSync(file));
});

onePacked('the menu of all programs has it, and the desktop hands its links to it', async (app) => {
  const file = data(`applications/${ID}.desktop`);
  await until('the entry', () => existsSync(file));
  run('desktop-file-validate', file);
  assert.ok(readFileSync(file, 'utf8').includes(`\nExec="${PROGRAM}" %u\n`));
  assert.ok(existsSync(data(`icons/hicolor/256x256/apps/${ID}.png`)));
  await until('the desktop knows it', () => run('xdg-mime', 'query', 'default', 'x-scheme-handler/zekktris').trim() === `${ID}.desktop`);
  run('xdg-open', 'zekktris://channel/9');
  await until('the place', () => app.js(`location.pathname === '/channel/9'`));
});

// ── Files ──

const SAVE = `void Object.assign(document.createElement('a'), { href: '/file' }).click()`;
const HEARS = `void zekktris.onDownloadProgress((p) => p.state !== 'progressing' && (window.ends ??= []).push(p.state))`;

app('the desktop asks where a file goes, and again before it replaces one', async (app) => {
  home.pages['/file'] = (_, answer) =>
    answer.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.bin"' }).end('new');
  await app.js(HEARS);
  const ends = (how) => until(`it is ${how}`, () => app.js(`window.ends?.at(-1) === '${how}'`));
  const place = join(scratch, 'chosen.bin');

  await app.js(SAVE);
  await wait(2_500);
  screen('save as');
  HANDS.type(place);
  await wait(500);
  screen('save as, with another place');
  await hand('keys', 'Enter');
  await ends('completed');
  assert.equal(readFileSync(place, 'utf8'), 'new');

  writeFileSync(place, 'old');
  await app.js(SAVE);
  await wait(2_500);
  HANDS.type(place);
  await wait(500);
  await hand('keys', 'Enter');
  await wait(1_500);
  screen('save as, where there is one already');
  assert.equal(readFileSync(place, 'utf8'), 'old');
  for (let n = 0; n < 4 && !(await app.js(`window.ends.length === 2`)); n++) await hand('keys', 'Esc').then(() => wait(700));
  await ends('cancelled');
  assert.equal(readFileSync(place, 'utf8'), 'old');
});

// ── Sharing ──

/** The page asks for it, and somebody chooses. Gives what came of it. */
async function share(app, choose) {
  await app.js(`void (window.got = null, navigator.mediaDevices.getDisplayMedia({ video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } }, audio: true })
    .then((stream) => {
      window.shared = stream;
      const film = Object.assign(document.createElement('video'), { srcObject: stream, muted: true });
      film.onresize = () => (window.got = { kinds: stream.getTracks().map((track) => track.kind).sort(), size: [film.videoWidth, film.videoHeight] });
      film.play();
    }, (error) => (window.got = error.name)))`);
  await choose();
  return until('an end of it', () => app.js('window.got'), 30_000);
}

/** The loudest tone in what the page gets to hear, in Hz. */
const TONE = `(async () => {
  const context = new AudioContext(), ear = new AnalyserNode(context, { fftSize: 8192 }), tones = new Uint8Array(4096);
  context.createMediaStreamSource(new MediaStream(shared.getAudioTracks())).connect(ear);
  await new Promise((done) => setTimeout(done, 2000));
  ear.getByteFrequencyData(tones);
  const loudest = Math.max(...tones);
  await context.close();
  return loudest && Math.round((tones.indexOf(loudest) * context.sampleRate) / 8192);
})()`;

app('somebody chooses what the page may see, and it hears what the computer plays', async (app) => {
  const plays = spawn('ffmpeg', ['-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'sine=frequency=700', '-f', 'pulse', '-device', 'ears', 'somebody'], { stdio: 'ignore' });
  const other = await linux.another(), over = () => app.js(`shared.getTracks().forEach((track) => track.stop())`);
  try {
    const window = await share(app, async () => {
      await shown(/^Entire screen/);
      await wait(500);
      screen('what to share');
      await shares('window');
    });
    screen('sharing a window');
    assert.deepEqual(window, { kinds: ['audio', 'video'], size: [400, 400] });
    const tone = await app.js(TONE);
    assert.ok(Math.abs(tone - 700) < 20, `it hears ${tone} Hz`);
    await over();
    assert.deepEqual((await share(app, () => shares('screen'))).size, linux.SCREEN);
    await over();
  } finally {
    other.kill();
    plays.kill();
  }
});

/** The button on the bottom right of the list. */
async function cancel(app) {
  const { small: [, , width, height] } = await app.look();
  await app.click(width - 51, height - 38, true);
}

app('the list has room in the smallest window', async (app) => {
  const got = await share(app, async () => {
    await shown(/^Entire screen/);
    await wait(500);
    screen('what to share in the smallest window');
    const { small: [left, top, width, height], size } = await app.look();
    assert.ok(left >= 0 && top >= 0 && left + width <= size[0] && top + height <= size[1], `${[left, top, width, height]} in ${size}`);
    await cancel(app);
  });
  assert.equal(got, 'NotAllowedError');
}, { of: { windowBounds: { x: 200, y: 100, width: 480, height: 560 } } });

app('whoever chooses nothing shares nothing, and a page asks only after a click', async (app) => {
  for (const no of [() => hand('keys', 'Esc'), () => cancel(app)]) {
    const got = await share(app, async () => {
      await shown(/^Entire screen/);
      await wait(500);
      await no();
    });
    assert.equal(got, 'NotAllowedError');
  }
  // What a test says to the page counts as a click for some seconds.
  await app.js(`void setTimeout(() => navigator.mediaDevices.getDisplayMedia({ video: true }).then(() => (window.late = 'shared'), (error) => (window.late = error.name)), 7000)`);
  await wait(7_500);
  assert.equal(await until('the answer', () => app.js('window.late')), 'InvalidStateError');
});

app('no script gets to see a screen that nobody has chosen', async (app) => {
  const named = `{ video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: 'screen:0:0' } } }`;
  const label = (of) => app.js(`${of}.getUserMedia(${named}).then((stream) => stream.getVideoTracks()[0].label, (error) => error.name)`);
  // What is left of this wish is one for a camera.
  assert.match(await label('navigator.mediaDevices'), /^fake_device/);
  await app.js(`new Promise((done) => { window.frame = Object.assign(document.createElement('iframe'), { srcdoc: 'x', onload: done }); document.body.append(frame); }).then(() => true)`);
  assert.match(await label('frame.contentWindow.navigator.mediaDevices'), /^(fake_device|NotAllowedError)/);
  assert.deepEqual(await app.js(`[typeof navigator.webkitGetUserMedia, typeof navigator.getUserMedia]`), ['undefined', 'undefined']);
  const inFrame = await app.js(`frame.contentWindow.navigator.mediaDevices.getDisplayMedia({ video: true }).then(() => 'shared', (error) => error.name)`);
  assert.equal(inFrame, 'NotAllowedError');
});

// ── What Chromium can do ──

/** Plays a film for three seconds: how many pictures were seen, and how loud it was. */
const PLAYS = `(async () => {
  const film = Object.assign(document.createElement('video'), { src: '/film.mp4', loop: true });
  document.body.append(film);
  await film.play();
  const context = new AudioContext(), ear = context.createAnalyser(), wave = new Float32Array(2048);
  context.createMediaElementSource(film).connect(ear);
  let loud = 0;
  for (let n = 0; n < 30; n++) {
    await new Promise((done) => setTimeout(done, 100));
    ear.getFloatTimeDomainData(wave);
    for (const x of wave) loud = Math.max(loud, Math.abs(x));
  }
  return { size: [film.videoWidth, film.videoHeight], pictures: film.getVideoPlaybackQuality().totalVideoFrames, loud };
})()`;

/** Sends a drawn picture from the page to itself over H.264 and nothing else, for five seconds. */
const SENDS = `(async () => {
  const paper = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }), pen = paper.getContext('2d');
  setInterval(() => { pen.fillStyle = 'hsl(' + Math.random() * 360 + ' 90% 50%)'; pen.fillRect(Math.random() * 500, Math.random() * 300, 140, 60); }, 30);
  const [one, two] = [new RTCPeerConnection(), new RTCPeerConnection()];
  one.onicecandidate = ({ candidate }) => two.addIceCandidate(candidate);
  two.onicecandidate = ({ candidate }) => one.addIceCandidate(candidate);
  const way = one.addTransceiver(paper.captureStream(30).getVideoTracks()[0], { direction: 'sendonly' });
  way.setCodecPreferences(RTCRtpSender.getCapabilities('video').codecs.filter(({ mimeType }) => mimeType === 'video/H264'));
  await one.setLocalDescription();
  await two.setRemoteDescription(one.localDescription);
  await two.setLocalDescription();
  await one.setRemoteDescription(two.localDescription);
  await new Promise((done) => setTimeout(done, 5000));
  const count = async (way, type, what) => [...(await way.getStats()).values()].find((it) => it.type === type)?.[what];
  return [await count(one, 'outbound-rtp', 'framesEncoded'), await count(two, 'inbound-rtp', 'framesDecoded')];
})()`;

app('films and calls come in the formats that everybody uses (H.264 and AAC)', async (app) => {
  const film = join(scratch, 'film.mp4');
  const pictures = 'testsrc2=size=1280x720:rate=30:duration=5', sound = 'sine=frequency=440:duration=5';
  run('ffmpeg', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', pictures, '-f', 'lavfi', '-i', sound, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', 'faststart', film);
  home.pages['/film.mp4'] = (_, answer) => answer.writeHead(200, { 'content-type': 'video/mp4' }).end(readFileSync(film));
  const played = await app.js(PLAYS);
  assert.deepEqual(played.size, [1280, 720]);
  assert.ok(played.pictures > 30 && played.loud > 0.05, JSON.stringify(played));
  const sent = await app.js(SENDS);
  assert.ok(sent.every((count) => count > 30), `${sent}`);
});
