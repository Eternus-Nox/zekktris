/*
 * Runs before the website's own scripts, in every page that opens in the main window (bridge.rs puts it together).
 * It gives the website `window.zekktris`: the ten names of the Electron app, in the same shapes
 * (desktop/src/preload.ts). The website asks for nothing else, whichever of the two apps it runs in.
 *
 * `app` holds what stays the same while the app runs, `send` hands one text to the program.
 */
(app, send) => {
  'use strict';
  // A frame, or a page of another address, gets nothing.
  if (window.top !== window || location.origin !== app.origin) return;

  // What this engine offers although it can't work in an app. The website hides its buttons when a name is missing.
  for (const name of app.missing) delete window[name];

  // Chromium says here that it could make an app of the website, and the website would offer that to people. They have one.
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
  });

  const tell = (ask, more) => send(JSON.stringify({ ask, ...more }));

  // The program answers through an event of the window: a script is the only way from it into the page. The page
  // could make one up, and would fool nobody but itself.
  const words = new EventTarget();
  window.addEventListener('zekktris-desktop', (e) => {
    words.dispatchEvent(new CustomEvent(e.detail.word, { detail: e.detail.value }));
  });
  const on = (word) => (listener) => {
    const own = (e) => listener(e.detail);
    words.addEventListener(word, own);
    return () => words.removeEventListener(word, own);
  };
  const ask = (word) => () =>
    new Promise((resolve) => {
      words.addEventListener(`${word} now`, (e) => resolve(e.detail), { once: true });
      tell(word);
    });

  // A link leads to another place in the website. Its router hears `popstate`; loading the page anew would end a call.
  on('go')((route) => {
    history.pushState(null, '', route);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });

  // Notifications come from the program, and not from the engine. This is as much of them as the website uses.
  const notes = new Map();
  let count = 0;
  window.Notification = class Notification {
    static permission = 'granted';
    static requestPermission = () => Promise.resolve('granted');
    #key;
    onclick = null;

    constructor(title, { body = '', tag = '', requireInteraction = false } = {}) {
      // One with the same tag takes the place of the one before, also of one from before the page was loaded again.
      this.#key = tag ? `tag ${tag}` : `${Date.now()} ${++count}`;
      notes.set(this.#key, this);
      tell('notify', { key: this.#key, title: String(title), body: String(body), stays: requireInteraction === true });
    }

    close() {
      if (notes.get(this.#key) !== this) return;
      notes.delete(this.#key);
      tell('takeBack', { key: this.#key });
    }
  };
  on('clicked')((key) => notes.get(key)?.onclick?.(new Event('click')));

  // What the website leaves open when it wants the sound as well: whoever shares can choose it with a screen and with a
  // window, and the sound of this app stays out of it. Otherwise everybody in the call would hear themselves.
  const withSound = (wishes) => {
    if (!app.sharesSound || !wishes?.audio) return wishes;
    const { systemAudio = 'include', windowAudio = 'window' } = wishes;
    return { ...wishes, systemAudio, windowAudio, audio: { restrictOwnAudio: true, ...wishes.audio } };
  };

  // Who closes the picker for the screen has changed their mind, and the website says nothing then. It says nothing
  // either where the computer doesn't let the app share at all: that refusal comes before anybody has seen a picker.
  const media = navigator.mediaDevices;
  const share = media?.getDisplayMedia?.bind(media);
  if (share) {
    media.getDisplayMedia = async (wishes) => {
      const asked = performance.now();
      tell('picks', { on: true });
      try {
        return await share(withSound(wishes));
      } catch (error) {
        if (error.name === 'NotAllowedError' && performance.now() - asked < 500) {
          alert("This computer doesn't let Zekktris share the screen. Its privacy settings have a place for that, under screen recording.");
        }
        throw error;
      } finally {
        tell('picks', { on: false });
      }
    };
  }

  // A colour of the website's as three numbers. Its style sheet may write it in any way, and a canvas knows them all.
  const colour = (name) => {
    const written = getComputedStyle(document.documentElement).getPropertyValue(name);
    if (!written) return null;
    const brush = document.createElement('canvas').getContext('2d');
    brush.fillStyle = written;
    brush.fillRect(0, 0, 1, 1);
    const [red, green, blue] = brush.getImageData(0, 0, 1, 1).data;
    return '#' + [red, green, blue].map((part) => part.toString(16).padStart(2, '0')).join('');
  };

  Object.defineProperty(window, 'zekktris', {
    value: Object.freeze({
      isDesktop: true,
      // The website calls this whenever its theme changes, so the bar of the window gets its colours along with it.
      setAppIcon: (icons) =>
        tell('look', {
          ...(typeof icons === 'string' ? { window: icons } : { window: icons?.window, tray: icons?.tray }),
          bar: document.querySelector('meta[name="theme-color"]')?.content,
          accents: ['--accent', '--accent-2'].map(colour),
        }),
      setCallActive: (active) => tell('call', { on: active === true }),
      getOnScreen: ask('onScreen'),
      onOnScreenChange: on('onScreen'),
      getIdleState: ask('idle'),
      onIdleStateChange: on('idle'),
      onDownloadProgress: on('download'),
      getServer: () => Promise.resolve({ ...app.server }),
      openServerPicker: () => tell('servers'),
    }),
  });
}
