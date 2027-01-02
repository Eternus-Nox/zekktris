import { useEffect, useState } from 'react';
import { Download, X } from '../lib/icons';
import { askInAWeek, findNewMacApp } from '../lib/newMacApp';

/** For people with the old Mac app: where the new one is, and what the change costs them. */
export function NewMacAppBanner() {
  const [address, setAddress] = useState<string | null>(null);
  useEffect(() => void findNewMacApp().then(setAddress), []);
  if (!address) return null;
  const close = () => {
    askInAWeek();
    setAddress(null);
  };
  return (
    <div className="flex items-center gap-3 bg-bg-2 border-b border-line px-3 py-2">
      <Download size={16} className="text-accent shrink-0" />
      <div className="flex-1 min-w-0">
        <p className="text-sm text-ink-1 font-medium">There's a new Zekktris app for your Mac</p>
        <p className="text-xs text-ink-3 leading-relaxed">
          Put it into Applications in place of this one. You sign in once more, and each encrypted chat asks for its
          password again. It needs macOS 14.6 or newer.
        </p>
      </div>
      <a
        href={address}
        target="_blank"
        rel="noreferrer"
        className="px-3 py-1.5 rounded-md bg-accent hover:bg-accent/90 text-white text-xs font-medium shrink-0"
      >
        Download
      </a>
      <button
        type="button"
        onClick={close}
        className="w-7 h-7 flex items-center justify-center text-ink-3 hover:text-ink-1 rounded-md shrink-0"
        aria-label="Not now"
      >
        <X size={14} />
      </button>
    </div>
  );
}
