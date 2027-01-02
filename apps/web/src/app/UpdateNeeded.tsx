/**
 * The server says that this page is too old for it (the code UPDATE_REQUIRED),
 * in a sentence of its own. Asked once: a tab in which somebody is writing may
 * stay as it is for now.
 */
import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { ConfirmDialog } from './ConfirmDialog';

export function UpdateNeeded() {
  const { rest } = useAuth();
  const [why, setWhy] = useState<string | null>(null);
  const asked = useRef(false);
  useEffect(
    () =>
      rest.onRefusal((refusal) => {
        if (refusal.code !== 'UPDATE_REQUIRED' || asked.current) return;
        asked.current = true;
        setWhy(refusal.message);
      }),
    [rest],
  );
  if (why === null) return null;
  return (
    <ConfirmDialog
      title="This page is out of date"
      action="Reload"
      onConfirm={() => window.location.reload()}
      onClose={() => setWhy(null)}
    >
      {why}
    </ConfirmDialog>
  );
}
