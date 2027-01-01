/**
 * What Zekktris is and what is new (/about), for anybody, signed in or not.
 * The guides for people who run a server or write programs are on GitHub.
 */
import { useEffect, type ReactNode } from 'react';
import { Link } from '../lib/router';
import { GUIDES, useSourceCodeUrl } from '../lib/sourceCode';
import { ZekktrisMark } from '../lib/ZekktrisMark';

function InfoLayout({ title, intro, children }: { title: string; intro: string; children: ReactNode }) {
  return (
    <div className="zk-screen overflow-y-auto bg-bg-1 text-ink-1 relative">
      <div className="abyss" aria-hidden />
      {/* Two boxes: safe-area-padded sets the padding itself, and would take these margins away. */}
      <div className="relative z-10 safe-area-padded">
      <div className="mx-auto w-full max-w-2xl px-5 py-10">
        <nav className="flex items-center gap-4 mb-8 text-sm text-ink-3">
          <Link to="/" className="flex items-center gap-2 text-ink-1">
            <ZekktrisMark size={28} className="w-7 h-7 shrink-0" />
            <span className="text-lg font-bold tracking-tight">Zekktris</span>
          </Link>
          <span className="flex-1" />
          <Link to="/about" className="hover:text-accent hover:underline">What’s new</Link>
        </nav>
        <h1 className="text-3xl font-bold tracking-tight">{title}</h1>
        <p className="mt-3 mb-8 text-base leading-relaxed text-ink-2">{intro}</p>
        <div className="zk-select-text space-y-5 text-[0.95rem] leading-relaxed text-ink-2">{children}</div>
      </div>
      </div>
    </div>
  );
}

function H({ children }: { children: ReactNode }) {
  return <h2 className="text-lg font-semibold text-ink-1 pt-4">{children}</h2>;
}

function List({ children }: { children: ReactNode }) {
  return <ul className="list-disc pl-5 space-y-2">{children}</ul>;
}

function B({ children }: { children: ReactNode }) {
  return <strong className="font-semibold text-ink-1">{children}</strong>;
}

/** A link to GitHub. The desktop app opens it in the browser. */
function Outside({ to, children }: { to: string; children: ReactNode }) {
  return (
    <a href={to} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">
      {children}
    </a>
  );
}

const NEW: Array<[what: string, more: string]> = [
  ['All of the server in Rust', 'Every request is answered by it now, and it does the work in the background too.'],
  ['Your pet lives in the chat', 'The Zekk Pet that two of you raise floats over your messages and is always up to something. Drag it wherever you like.'],
  ['Pokes rise like balloons', 'Somebody poked you? Open the chat, and the emoji goes up through it, many times over. The settings can switch that off.'],
  ['Online means that somebody is there', 'With the app closed or the phone locked you are offline, and no longer idle.'],
  ['Guardians decide together', 'A second guardian needs the first one’s yes. What one of them blocks for a child stays blocked until a guardian lifts it.'],
  ['Commands of bots', 'Type “/” in a server on the website and you see what its bots can do.'],
  ['Your photos show at once', 'Pick up to ten and they are above the text box immediately. You can press Send without waiting for them.'],
  ['Servers in folders, the same everywhere', 'Drag servers into folders. Their order is the same on all your devices.'],
  ['Channels move by dragging', 'Hold a channel and move it, also into another category, with the mouse or with a finger.'],
  ['The chat stays where you stopped', 'Reading back is no longer interrupted when somebody writes.'],
  ['Rights count at once', 'Whoever loses the right to speak or to see a channel is out right away, in calls too.'],
  ['Encrypted voice notes', 'In end-to-end encrypted chats, photos and voice notes are locked on your device before they are sent.'],
];

export function AboutPage() {
  const source = useSourceCodeUrl();
  return (
    <InfoLayout
      title="Built in Rust"
      intro="Zekktris is a place to write, call and share with your friends and communities. It is free, open source, and its server is built in Rust."
    >
      <H>Why Rust</H>
      <p>
        Rust is a language for programs that have to be fast, safe and small. Live connections, messages, calls,
        pictures, bots: everything the server of Zekktris does is written in it now. For you that means quick answers,
        and a server that needs little memory even when many people are online.
      </p>

      <H>New since December 2026</H>
      <List>
        {NEW.map(([what, more]) => (
          <li key={what}>
            <B>{what}.</B> {more}
          </li>
        ))}
      </List>

      <H>What you can do here</H>
      <List>
        <li><B>Write:</B> channels, threads, forums, polls, stickers, reactions, scheduled messages and search.</li>
        <li><B>Talk:</B> voice and video calls, stages and screen sharing.</li>
        <li><B>Stay private:</B> one-to-one chats and calls can be end-to-end encrypted.</li>
        <li><B>Keep order:</B> roles, rights for each channel, AutoMod, reports and an audit log.</li>
        <li><B>Look after your family:</B> guardians decide with whom and where a child can talk.</li>
        <li>
          <B>Build something:</B> <Outside to={GUIDES.bots}>make your own bot</Outside>, or{' '}
          <Outside to={GUIDES.webhooks}>let a program post</Outside> into a channel.
        </li>
      </List>

      <H>Run your own</H>
      <p>
        Zekktris is free software (AGPL-3.0). You can run your own server on a Linux machine, at home or in a data
        center, and the apps connect to it. The guide on GitHub takes you through it step by step.
      </p>
      <p className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <a
          href={GUIDES.selfHosting}
          target="_blank"
          rel="noopener noreferrer"
          className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-bg-0 hover:bg-accent/90"
        >
          Run your own server
        </a>
        <Outside to={source}>Source code</Outside>
      </p>
    </InfoLayout>
  );
}

/** The guide used to be here. Old links lead on to it. */
export function BotGuideMoved() {
  useEffect(() => window.location.replace(GUIDES.bots), []);
  return (
    <InfoLayout title="Bots" intro="How to make a bot is explained on GitHub now, with an example that you can copy.">
      <p>
        <Outside to={GUIDES.bots}>Open the guide</Outside>
      </p>
    </InfoLayout>
  );
}
