/** Asks before something that can't be taken back, or that leads out of the app. */
import { useEffect, useState, type ReactNode } from 'react';
import { Portal } from '../lib/Portal';

export function ConfirmDialog({
  title,
  children,
  action,
  destructive = false,
  onConfirm,
  onClose,
}: {
  title: string;
  children: ReactNode;
  /** What the button says. */
  action: string;
  destructive?: boolean;
  /** The dialog closes when this is done. */
  onConfirm: () => void | Promise<unknown>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      // Not also what the question came from.
      e.stopPropagation();
      onClose();
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  async function confirm() {
    setBusy(true);
    await onConfirm();
    onClose();
  }

  return (
    <Portal>
      <div
        className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
        onClick={onClose}
      >
        <div
          role="alertdialog"
          aria-label={title}
          className="bg-bg-2 border border-line rounded-lg shadow-2xl max-w-sm w-full p-5"
          onClick={(e) => e.stopPropagation()}
        >
          <h2 className="text-base font-semibold text-ink-1 mb-1 break-words">{title}</h2>
          <div className="text-sm text-ink-2 mb-4">{children}</div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded text-sm text-ink-2 hover:text-ink-1 hover:bg-bg-3"
            >
              {/* What has begun goes on. */}
              {busy ? 'Close' : 'Cancel'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void confirm()}
              className={`px-3 py-1.5 rounded text-sm font-medium text-white disabled:opacity-50 ${
                destructive ? 'bg-red-600 hover:bg-red-700' : 'bg-accent hover:opacity-90'
              }`}
            >
              {action}
            </button>
          </div>
        </div>
      </div>
    </Portal>
  );
}
