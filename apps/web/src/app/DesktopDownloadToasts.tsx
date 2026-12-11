/**
 * DesktopDownloadToasts
 * ---------------------
 * In the desktop app, a file this page downloads is saved by the shell,
 * which used to show nothing until it simply appeared in the Downloads
 * folder. The shell now puts a progress bar on the taskbar / dock and
 * reports each download's progress here (preload onDownloadProgress); this
 * turns that into one toast per download, updated in place — "report.pdf —
 * Downloading 42% · 3.1 of 7.4 MB", then "Downloaded report.pdf"
 * (lib/transferProgress desktopDownloadToast).
 *
 * Renders nothing. Outside the desktop app, and in desktop builds from
 * before the bridge had onDownloadProgress, there's nothing to listen to.
 */

import { useEffect } from 'react';
import { desktopDownloadToast, type DesktopDownloadEvent } from '../lib/transferProgress';
import { useToasts } from '../state/Toasts';

type DownloadBridge = {
  onDownloadProgress?: (cb: (e: DesktopDownloadEvent) => void) => () => void;
};

export function DesktopDownloadToasts() {
  const toasts = useToasts();
  useEffect(() => {
    const bridge = (window as unknown as { zekktris?: DownloadBridge }).zekktris;
    if (typeof bridge?.onDownloadProgress !== 'function') return;
    return bridge.onDownloadProgress((e) => {
      const t = desktopDownloadToast(e);
      toasts.push(t.message, t.kind, t.ttlMs, { key: `download:${e.id}` });
    });
  }, [toasts]);
  return null;
}
