/** A setting that is on or off: its name, what it does, and a switch. */
export function ToggleRow({
  title,
  help,
  checked,
  onChange,
}: {
  title: string;
  help: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  // The control is the same pill switch every other boolean on this page
  // uses (iOS/Android use one Toggle style throughout — a raw checkbox
  // among eight pills read as a different app). The real <input> stays
  // for keyboard + screen-reader semantics; it's visually hidden and the
  // pill is painted next to it, with the focus ring driven off `peer`.
  return (
    <label className="flex items-center justify-between gap-3 px-3 py-2 rounded-md bg-bg-1 border border-line cursor-pointer hover:bg-bg-3/40 transition-colors">
      <div className="min-w-0 flex-1">
        <div className="text-sm text-ink-1 font-medium">{title}</div>
        <div className="text-xs text-ink-3 mt-0.5 leading-snug">{help}</div>
      </div>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="sr-only peer"
      />
      <span
        className={`relative shrink-0 w-10 h-6 rounded-full transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-accent ${
          checked ? 'bg-accent/70' : 'bg-bg-3'
        }`}
        aria-hidden
      >
        <span
          className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all ${
            checked ? 'left-[1.125rem]' : 'left-0.5'
          }`}
        />
      </span>
    </label>
  );
}
