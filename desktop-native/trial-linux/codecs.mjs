// What the bare window says it can play and send, next to what Chrome says on the same computer, and whether it is true: a
// film with H.264 and AAC, a connection of a page with itself over H.264, and the computer's own loudspeaker and microphone.
//   bash trial-linux/desk.sh x11 node --test trial-linux/codecs.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chrome } from '../tests/chrome.mjs';
import { open, run, until, wait } from './desktop.mjs';

const SAYS = `(async () => {
  const names = (all) => [...new Set(all.codecs.map(({ mimeType, sdpFmtpLine }) => mimeType.replace(/^(audio|video)[/]/, '') + (/profile-level-id=(.{6})/.exec(sdpFmtpLine ?? '')?.[1] ?? '').replace(/^(.)/, ' $1')))].sort().join(', ');
  const supported = async (kind, settings) => (await kind.isConfigSupported(settings)).supported;
  const size = { width: 1280, height: 720 }, sound = { sampleRate: 48000, numberOfChannels: 2 };
  return {
    browser: navigator.userAgent,
    'sends pictures in a call as': names(RTCRtpSender.getCapabilities('video')),
    'gets pictures in a call as': names(RTCRtpReceiver.getCapabilities('video')),
    'sends sound in a call as': names(RTCRtpSender.getCapabilities('audio')),
    'plays an mp4 with H.264 and AAC': document.createElement('video').canPlayType('video/mp4; codecs="avc1.42E01E, mp4a.40.2"'),
    'plays it in pieces': MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028, mp4a.40.2"'),
    'plays H.265': MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"'),
    'encodes H.264': await supported(VideoEncoder, { codec: 'avc1.42E01F', ...size }),
    'decodes H.264': await supported(VideoDecoder, { codec: 'avc1.42E01F' }),
    'encodes AAC': await supported(AudioEncoder, { codec: 'mp4a.40.2', bitrate: 128000, ...sound }),
    'decodes AAC': await supported(AudioDecoder, { codec: 'mp4a.40.2', ...sound }),
  };
})()`;

/** Plays the film for three seconds: how large it is, how many pictures were seen, how loud it was. */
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
  return { size: film.videoWidth + 'x' + film.videoHeight, pictures: film.getVideoPlaybackQuality().totalVideoFrames, loud: +loud.toFixed(2) };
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
  const about = [...(await one.getStats()).values(), ...(await two.getStats()).values()];
  const [out, back] = ['outbound-rtp', 'inbound-rtp'].map((type) => about.find((it) => it.type === type));
  return { encoded: out?.framesEncoded, by: out?.encoderImplementation, decoded: back?.framesDecoded, with: back?.decoderImplementation, size: back?.frameWidth + 'x' + back?.frameHeight };
})()`;

/** The microphone that the computer gives the page, and the loudest tone in it, in Hz. */
const HEARS = `(async () => {
  const sound = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  const context = new AudioContext(), ear = new AnalyserNode(context, { fftSize: 8192 }), tones = new Uint8Array(4096);
  context.createMediaStreamSource(sound).connect(ear);
  await new Promise((done) => setTimeout(done, 2000));
  ear.getByteFrequencyData(tones);
  const loudest = Math.max(...tones);
  return { microphone: sound.getAudioTracks()[0].label, loud: loudest / 255, tone: loudest && Math.round((tones.indexOf(loudest) * context.sampleRate) / 8192) };
})()`;

/** The tone that comes out of the computer's loudspeaker, in Hz: how often the wave goes up through the middle in a second. */
function played() {
  const sound = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'pulse', '-i', 'ears.monitor', '-t', '1', '-f', 's16le', '-ac', '1', '-ar', '48000', '-'], { maxBuffer: 1 << 24 });
  let times = 0;
  for (let at = 2; at < sound.length; at += 2) if (sound.readInt16LE(at - 2) < 0 && sound.readInt16LE(at) >= 0) times++;
  return Math.round(times / (sound.length / 2 / 48000));
}

const folder = mkdtempSync(join(tmpdir(), 'zk-codecs-'));
let server, address, window, browser, tab;
before(async () => {
  const film = join(folder, 'film.mp4');
  const pictures = 'testsrc2=size=1280x720:rate=30:duration=5', sound = 'sine=frequency=440:duration=5';
  run('ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', pictures, '-f', 'lavfi', '-i', sound, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', 'faststart', film);
  server = createServer(({ url }, answer) => {
    const isFilm = url === '/film.mp4';
    answer.writeHead(200, { 'content-type': isFilm ? 'video/mp4' : 'text/html' }).end(isFilm ? readFileSync(film) : '<!doctype html><title>Codecs</title>');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  address = `http://localhost:${server.address().port}`;
  window = await open(address, join(folder, 'window'));
  browser = await chrome(['--autoplay-policy=no-user-gesture-required']);
  tab = await browser.tab(address);
});
after(async () => {
  await window?.close?.();
  await browser?.close();
  server.close();
  server.closeAllConnections();
});

test('it says it can do what calls and films need', async (t) => {
  const [here, there] = [await until('the page', () => window.eval(SAYS)), await until('the page in Chrome', () => tab.eval(SAYS))];
  for (const [what, says] of Object.entries(here)) t.diagnostic(`${what}: ${says}${says === there[what] ? '   (as Chrome)' : `   (Chrome: ${there[what]})`}`);
  assert.match(here['sends pictures in a call as'], /H264/);
  assert.match(here['gets pictures in a call as'], /H264/);
  assert.ok(here['plays it in pieces'] && here['plays an mp4 with H.264 and AAC'] && here['decodes AAC']);
});

test('a film with H.264 and AAC plays', { timeout: 30_000 }, async (t) => {
  const film = await window.eval(PLAYS);
  t.diagnostic(JSON.stringify(film));
  assert.ok(film.pictures > 30 && film.loud > 0.05);
});

test('pictures are sent over H.264', { timeout: 30_000 }, async (t) => {
  const way = await window.eval(SENDS);
  t.diagnostic(JSON.stringify(way));
  assert.ok(way.encoded > 30 && way.decoded > 30);
});

test('the computer\'s own loudspeaker and microphone', { timeout: 30_000 }, async (t) => {
  await window.eval(`void (() => { const context = new AudioContext(), tone = new OscillatorNode(context, { frequency: 1000 }); tone.connect(context.destination); tone.start(); })()`);
  await wait(1_500);
  const out = played();
  t.diagnostic(`the page plays 1000 Hz, the loudspeaker ${out} Hz`);
  const somebody = spawn('ffmpeg', ['-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'sine=frequency=700', '-f', 'pulse', '-device', 'mouth', 'somebody'], { stdio: 'inherit' });
  await wait(1_500);
  const heard = await window.eval(HEARS).finally(() => somebody.kill());
  t.diagnostic(`700 Hz are in front of the microphone, the page hears ${JSON.stringify(heard)}`);
  assert.ok(Math.abs(out - 1000) < 20 && Math.abs(heard.tone - 700) < 20);
});
