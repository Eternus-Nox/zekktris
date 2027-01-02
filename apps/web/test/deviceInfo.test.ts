import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DeviceIcon, deviceLabel } from '../src/lib/deviceInfo';

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';

describe('what a signed-in device is called', () => {
  it.each([
    // The desktop app, in Electron and in Rust.
    [`${WINDOWS} AppleWebKit/537.36 (KHTML, like Gecko) zekktris-desktop/1.0.6 Chrome/126.0.0.0 Electron/31.7.7 Safari/537.36`, 'Zekktris on Windows'],
    [`${MAC} AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2 Safari/605.1.15 zekktris-desktop/2.0.0`, 'Zekktris on macOS'],
    ['zekktris-desktop/2.0.0', 'Zekktris (desktop app)'],
    // The phone app, and browsers.
    ['Zekktris/17 CFNetwork/1568.100.1 Darwin/24.0.0', 'Zekktris (app)'],
    [`${WINDOWS} AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0`, 'Edge on Windows'],
    [`${MAC} AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2 Safari/605.1.15`, 'Safari on macOS'],
    [null, 'Unknown device'],
  ])('%s', (agent, name) => expect(deviceLabel(agent)).toBe(name));

  it.each([
    ['iphone/6.0.18', 'iPhone app 6.0'],
    ['ipad/6.1.20; more=1', 'iPad app 6.1'],
    ['android/5.0.8', 'Android app 5.0'],
    ['android/12', 'Android app 12'],
    ['android/beta', 'Android app'],
    // The website says it of every browser, and of the desktop app around it.
    ['web/20270102.0135', 'Edge on Windows'],
    ['constructor/1.0', 'Edge on Windows'],
    ['', 'Edge on Windows'],
    [null, 'Edge on Windows'],
  ])('by what it says itself: %s', (app, name) => expect(deviceLabel(`${WINDOWS} Chrome/130.0.0.0 Edg/130.0.0.0`, app)).toBe(name));

  it('shows a computer for the desktop app', () => {
    const icon = (ua: string) => renderToStaticMarkup(createElement(DeviceIcon, { ua }));
    const computer = icon(`${WINDOWS} Chrome/130.0.0.0 Safari/537.36`);
    expect(icon(`${MAC} zekktris-desktop/2.0.0`)).toBe(computer);
    expect(icon('Zekktris/17 CFNetwork/1568.100.1')).not.toBe(computer);
    const phone = renderToStaticMarkup(createElement(DeviceIcon, { ua: 'ktor-client', app: 'android/5.0.8' }));
    expect(phone).toBe(icon('Zekktris/17 CFNetwork/1568.100.1'));
  });
});
