/** Rows that the lists of Parental Controls are made of. */
import { useState, type ReactNode } from 'react';
import type { FamilyChild, FamilyGuardian, FamilySummary, FamilyUser } from '@zekktris/client';
import { avatarColor, avatarInitials } from '../lib/avatar';
import { AvatarImage } from '../lib/AvatarImage';
import { guardiansAsking, mayUnblock, personName, REQUESTS_RUN_OUT, whatAGuardianMayDo } from '../lib/guardians';
import { ConfirmDialog } from './ConfirmDialog';

/** iOS `sectionTitle`: uppercase, tracked, muted — the shared section label. */
export const SECTION_LABEL = 'text-[11px] font-bold uppercase tracking-wider text-ink-3';

/** iOS decline control on request rows: a plain xmark button. */
export function XMark({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden>
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

export function PersonRow({
  user,
  children,
  onClick,
  hideHandle,
  note,
}: {
  user: FamilyUser;
  children?: React.ReactNode;
  onClick?: () => void;
  /** No @handle line: a guardian invite shows only the address the child
      typed (the server never names the account before it accepts). */
  hideHandle?: boolean;
  /** A line of its own under the name; it wraps, the name doesn't. */
  note?: string | null;
}) {
  const name = personName(user);
  return (
    <li
      className={`flex items-center gap-3 px-3 py-2 bg-bg-2 border border-line rounded-md ${
        onClick ? 'cursor-pointer hover:bg-bg-3' : ''
      }`}
      onClick={onClick}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={
        onClick
          ? (e) => {
              // Not what a button in the row is pressed with.
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onClick();
              }
            }
          : undefined
      }
    >
      <span
        className="relative overflow-hidden shrink-0 w-9 h-9 rounded-full grid place-items-center text-xs font-semibold text-white"
        style={{ background: avatarColor(user.id) }}
      >
        <span className="zk-avatar-initials">{avatarInitials(name)}</span>
        <AvatarImage src={user.avatarUrl} alt={name} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-ink-1">{name}</span>
        {!hideHandle && <span className="block truncate text-xs text-ink-3">@{user.username}</span>}
        {note && <span className="block break-words text-xs text-ink-3">{note}</span>}
      </span>
      {children}
    </li>
  );
}

/** Beside a server or a person of the child's. */
export function BlockButton({
  blocked,
  disabled,
  onClick,
}: {
  blocked: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={`shrink-0 text-xs px-2.5 py-1 rounded border disabled:opacity-40 ${
        blocked
          ? 'border-line text-ink-2 hover:bg-bg-3'
          : 'border-red-500/30 bg-red-500/10 text-red-300 hover:bg-red-500/20'
      }`}
    >
      {blocked ? 'Unblock' : 'Block'}
    </button>
  );
}

/** Adults a child has agreed to, who need the yes of a guardian the child already has. */
export function AskingGuardians({
  supervised,
  disabled,
  onAllow,
  onDecline,
}: {
  supervised: FamilyChild[];
  disabled: boolean;
  onAllow: (child: FamilyChild, asking: FamilyGuardian) => Promise<void>;
  onDecline: (child: FamilyChild, asking: FamilyGuardian) => void;
}) {
  const [allowing, setAllowing] = useState<{ child: FamilyChild; asking: FamilyGuardian } | null>(null);
  const waiting = guardiansAsking(supervised);
  // Taken back or answered elsewhere: the question goes, and doesn't come up
  // again by itself.
  if (
    allowing &&
    !waiting.some((w) => w.child.id === allowing.child.id && w.asking.id === allowing.asking.id)
  ) {
    setAllowing(null);
  }
  if (waiting.length === 0) return null;
  return (
    <section className="space-y-2">
      <h4 className={SECTION_LABEL}>Asking to be another guardian</h4>
      <ul className="space-y-1.5">
        {waiting.map(({ child, asking }) => (
          <li
            key={`${child.id}-${asking.id}`}
            className="px-3 py-2 bg-bg-2 border border-line rounded-md text-sm"
          >
            <p className="text-ink-1 break-words">
              <span className="font-medium">{personName(asking)}</span>
              <span className="text-ink-3"> @{asking.username}</span>
              <span className="text-ink-2"> wants to supervise </span>
              <span className="font-medium">{personName(child)}</span>
              <span className="text-ink-2"> too</span>
            </p>
            <p className="text-xs text-ink-3 mt-0.5 break-words">
              {personName(child)} agreed. {whatAGuardianMayDo(personName(child))}
            </p>
            <div className="flex gap-1.5 mt-1.5">
              <button
                type="button"
                disabled={disabled}
                onClick={() => setAllowing({ child, asking })}
                className="text-xs px-2.5 py-1 rounded border border-accent/40 bg-accent/15 text-ink-1 hover:bg-accent/25 disabled:opacity-40"
              >
                Allow
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onDecline(child, asking)}
                className="text-xs px-2.5 py-1 rounded border border-line text-ink-2 hover:bg-bg-3 disabled:opacity-40"
              >
                Decline
              </button>
            </div>
          </li>
        ))}
      </ul>
      <p className="text-xs text-ink-3">{REQUESTS_RUN_OUT}</p>
      {allowing && (
        <ConfirmDialog
          title={`Let ${personName(allowing.asking)} supervise ${personName(allowing.child)}?`}
          action="Allow"
          onConfirm={() => onAllow(allowing.child, allowing.asking)}
          onClose={() => setAllowing(null)}
        >
          They can do everything you can as a guardian, and you can&apos;t remove them afterwards.
        </ConfirmDialog>
      )}
    </section>
  );
}

/** A button that takes a block back, or why there is none. */
export function UnlessGuarded({ supervision, children }: { supervision: FamilySummary | null; children: ReactNode }) {
  return mayUnblock(supervision) ? children : <span className="text-xs text-ink-3">Only your guardian can unblock</span>;
}
