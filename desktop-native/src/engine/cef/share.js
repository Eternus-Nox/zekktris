/*
 * Runs before every script of a page, and of each frame in it. Chromium shares whatever screen or window a script names,
 * as soon as the program has said yes. So no script of a page may name one. That is left to this one, and it has the name
 * from the program: the person has just chosen it in the app's own list (system/linux/sources.rs).
 *
 * `ask` tells the program that the page wants to share something. The function that comes back is for the program alone. It
 * gets the name of what was chosen, or an empty text.
 */
(ask) => {
  'use strict';
  // As on any page without https.
  if (!navigator.mediaDevices) return undefined;
  for (const old of ['getUserMedia', 'webkitGetUserMedia']) delete Navigator.prototype[old];

  // Taken now: later the page may have put something else in their places.
  const { mediaDevices } = navigator;
  // By this way: its name is put into the window only after this script.
  const prototype = Object.getPrototypeOf(mediaDevices);
  const { getUserMedia } = prototype;
  const { apply } = Reflect;

  // Microphone and camera go on as they were. The copy inherits nothing, because what a page gives to every object would
  // be read as well.
  const namesNoScreen = (wish) => {
    if (typeof wish !== 'object' || wish === null) return wish;
    const copy = { __proto__: null, ...wish };
    delete copy.mandatory;
    delete copy.optional;
    return copy;
  };
  prototype.getUserMedia = function (wishes) {
    const { audio, video } = wishes ?? {};
    return apply(getUserMedia, this, [{ __proto__: null, ...wishes, audio: namesNoScreen(audio), video: namesNoScreen(video) }]);
  };

  const refused = () => new DOMException('Nothing was chosen.', 'NotAllowedError');
  if (window.top !== window) {
    prototype.getDisplayMedia = async () => { throw refused(); };
    return undefined;
  }

  // One at a time, and only after a click: as with Chromium's own list, and in its words. They mean that nobody was asked.
  const tooEarly = () => new DOMException('Somebody has to click first, and one list is open at most.', 'InvalidStateError');
  let waiting = null;
  prototype.getDisplayMedia = (wishes) =>
    new Promise((resolve, reject) => {
      if (waiting || !navigator.userActivation.isActive) return reject(tooEarly());
      waiting = { wishes, resolve, reject };
      ask();
    });

  // "1920 pixels, if possible" is the most that is worth sending, as far as Chromium's older words for it go.
  const most = (wish) => {
    const number = wish?.exact ?? wish?.max ?? wish?.ideal ?? wish;
    return typeof number === 'number' && number > 0 ? number : null;
  };
  const named = (source, wishes) => {
    const { width, height, frameRate } = wishes?.video ?? {};
    const limits = { __proto__: null, maxWidth: most(width), maxHeight: most(height), maxFrameRate: most(frameRate) };
    for (const name in limits) if (limits[name] === null) delete limits[name];
    const video = { __proto__: null, mandatory: { __proto__: null, ...limits, chromeMediaSource: 'desktop', chromeMediaSourceId: source } };
    // What the computer plays. The name of a source says nothing about that.
    const audio = { __proto__: null, mandatory: { __proto__: null, chromeMediaSource: 'desktop' } };
    return { __proto__: null, video, audio: wishes?.audio ? audio : false };
  };

  return (source) => {
    if (!waiting) return;
    const { wishes, resolve, reject } = waiting;
    waiting = null;
    if (source) resolve(apply(getUserMedia, mediaDevices, [named(source, wishes)]));
    else reject(refused());
  };
}
