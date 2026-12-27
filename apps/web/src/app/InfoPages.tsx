/**
 * Pages about Zekktris that anybody can open, signed in or not:
 *   /about   what it is and what is new
 *   /bots    how bots work and how to make one
 *
 * The guide's example is bot-example.mjs, the very file that
 * test/botGuide.test.ts starts and talks to: what people copy has run.
 */
import { useState, type ReactNode } from 'react';
import { copyText } from '../lib/clipboard';
import { Link } from '../lib/router';
import { useSourceCodeUrl } from '../lib/sourceCode';
import { ZekktrisMark } from '../lib/ZekktrisMark';
import botExample from './bot-example.mjs?raw';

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
          <Link to="/bots" className="hover:text-accent hover:underline">Bots</Link>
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

function List({ children, numbered }: { children: ReactNode; numbered?: boolean }) {
  const Tag = numbered ? 'ol' : 'ul';
  return <Tag className={`${numbered ? 'list-decimal' : 'list-disc'} pl-5 space-y-2`}>{children}</Tag>;
}

function B({ children }: { children: ReactNode }) {
  return <strong className="font-semibold text-ink-1">{children}</strong>;
}

function Word({ children }: { children: ReactNode }) {
  return <code className="rounded bg-bg-2 px-1 py-0.5 font-mono text-[0.85em] text-ink-1 break-words">{children}</code>;
}

function Code({ children }: { children: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    copyText(children).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      },
      () => {},
    );
  return (
    <div className="relative">
      <pre className="zk-select-text overflow-x-auto rounded-lg border border-line bg-bg-2 p-4 pt-10 font-mono text-[0.8rem] leading-relaxed text-ink-1">
        {children}
      </pre>
      <button
        type="button"
        onClick={() => void copy()}
        className="absolute right-2 top-2 rounded-md border border-line bg-bg-1 px-2 py-1 text-xs text-ink-2 hover:text-ink-1"
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

const NEW: Array<[what: string, more: string]> = [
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
        Rust is a language for programs that have to be fast, safe and small. Live connections, messages, calls and
        pictures on Zekktris all run on it now, and the last few parts are moving over. For you that means quick answers,
        and a server that needs little memory even when many people are online.
      </p>

      <H>New in December 2026</H>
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
          <B>Build something:</B> <Link to="/bots" className="text-accent hover:underline">make your own bot</Link>.
        </li>
      </List>

      <H>Run your own</H>
      <p>
        Zekktris is free software (AGPL-3.0). You can run your own server on a Linux machine, at home or in a data
        center, and the apps connect to it.{' '}
        <a href={source} target="_blank" rel="noreferrer" className="text-accent hover:underline">Source code</a>
      </p>
    </InfoLayout>
  );
}

const CAN: Array<[ask: string, does: string]> = [
  ['GET /users/@me', 'Who am I?'],
  ['GET /guilds', 'The servers the bot is in'],
  ['GET /guilds/SERVER/channels', 'The channels it can see'],
  ['GET /guilds/SERVER/members?limit=50', 'The members'],
  ['GET /channels/CHANNEL/messages?limit=50', 'Read the latest messages'],
  ['GET /channels/CHANNEL/messages?after=MESSAGE&limit=100', 'What was written after that message, oldest first'],
  ['POST /channels/CHANNEL/messages', 'Write: {"content": "…", "replyToId": "…"}'],
  ['PATCH /channels/CHANNEL/messages/MESSAGE', 'Change its own message: {"content": "…"}'],
  ['DELETE /channels/CHANNEL/messages/MESSAGE', 'Delete its own, or any with the right to manage messages'],
  ['PUT /channels/CHANNEL/messages/MESSAGE/reactions/👍/@me', 'React'],
  ['POST /channels/CHANNEL/typing', 'Show “is typing”'],
];

const EVENT = `{
  "type": "message.create",
  "message": {
    "id": "395596093350543360",
    "channelId": "393989645670109186",
    "content": "!ping",
    "createdAt": "2026-12-27T15:17:38.474Z",
    "replyToId": null,
    "attachments": [],
    "author": {
      "id": "393989629843341312",
      "username": "ann",
      "displayName": "Ann",
      "isBot": false
    }
  }
}`;

const COMMAND = `{
  "type": "interaction.create",
  "interaction": {
    "command": "ping",
    "argText": "",
    "channelId": "393989645670109186",
    "guildId": "393989643149332480",
    "invokerId": "393989629843341312"
  }
}`;

export function BotGuidePage() {
  const server = window.location.origin;
  return (
    <InfoLayout
      title="How bots work, and how to make one"
      intro="A bot is an account that is run by a program instead of a person. It has its own name, picture and “Bot” tag, and it can do in a server what its roles allow: read, write, reply, react and tidy up."
    >
      <H>How it works</H>
      <List numbered>
        <li>Somebody writes in a channel that your bot can see.</li>
        <li>Zekktris sends that message to your program, at a web address you chose. It is signed, so your program can tell that it is real.</li>
        <li>Your program decides what to do and tells Zekktris, with the bot’s token.</li>
      </List>
      <p>A bot that only posts, a daily reminder for example, needs just the third step.</p>

      <H>What you need</H>
      <List>
        <li>A Zekktris account and a server of your own.</li>
        <li>A computer that your program runs on. Any language works. The example here needs only Node.js 22 or newer.</li>
        <li>For a bot that answers: an <B>https</B> address on the internet that leads to your program. A small hosting plan has one, and a tunnel (such as Cloudflare Tunnel) gives one to a computer at home.</li>
      </List>

      <H>Step 1: create the bot</H>
      <List numbered>
        <li>On the website, open <B>Settings → Security → Bots</B> and press <B>New bot</B>. In the phone apps it is <B>Settings → Bots</B>.</li>
        <li>Choose a username (a–z, 0–9, dot and underscore) and a display name.</li>
        <li>Copy the <B>token</B>. It is shown only once.</li>
        <li>Press <B>Add to server</B> and choose your server.</li>
        <li>If the bot should do more than every member may, give it a role in the server’s settings.</li>
      </List>
      <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3">
        <B>The token is the bot’s password.</B> Whoever has it is your bot. Don’t put it into a message, a screenshot or
        code that others can see. If it got out, press <B>Regenerate token</B>: the old one stops working at once.
      </p>

      <H>Step 2: let it say hello</H>
      <p>
        The bot needs the ID of a channel. If you own the server or are an administrator there, right-click the channel on
        the website, or hold it on a phone’s browser, and choose <B>Copy Channel ID</B>. Everybody else finds it in the
        address of the open channel: <Word>/channels/SERVER/CHANNEL</Word>, the last number. Put it and your token into this
        command and run it in a terminal:
      </p>
      <Code>{`curl ${server}/api/v1/channels/CHANNEL/messages \\
  -H "Authorization: Bot YOUR_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"content": "Hello from my bot!"}'`}</Code>

      <H>Step 3: let it answer</H>
      <p>
        Save this as <Word>bot.mjs</Word>. It answers “Pong!” when somebody writes “!ping” or runs the command /ping.
      </p>
      <Code>{botExample.replace('https://zekktris.com', server).trim()}</Code>
      <List numbered>
        <li>In <B>Settings → Security → Bots</B>, press <B>Events</B> on your bot, enter the https address of your program and save. Copy the <B>signing secret</B> that appears.</li>
        <li>
          Start the program with both:
        </li>
      </List>
      <Code>{'BOT_TOKEN=zkbot_… BOT_SECRET=zkbsec_… node bot.mjs'}</Code>
      <p>Now write <Word>!ping</Word> in your server.</p>

      <H>Step 4: give it commands</H>
      <p>
        Open <B>Slash commands</B> on your bot in <B>Settings → Security → Bots</B> and add <Word>ping</Word> with a short
        description. Whoever types <Word>/</Word> in the server on the website now sees it, with what it does. A command
        goes to your bot and not into the channel. What is written behind it arrives as <Word>argText</Word>:
      </p>
      <Code>{COMMAND}</Code>
      <p>
        A bot can have 50 commands; me, shrug, tableflip, unflip and spoiler are taken by Zekktris itself. The phone apps can’t run them yet: there <Word>/ping</Word> is an ordinary message.
        If your bot should work everywhere, let it listen to a word such as “!ping” as well.
      </p>

      <H>What your program receives</H>
      <p>One request for each new message, shortened here:</p>
      <Code>{EVENT}</Code>
      <p>
        The header <Word>X-Zekktris-Signature</Word> is the HMAC-SHA256 of the whole body in hex, made with your signing
        secret. Always check it, as the example does. Otherwise anybody who finds the address can give your bot orders.
      </p>

      <H>What a bot can do</H>
      <p>
        All addresses begin with <Word>{server}/api/v1</Word> and need the header{' '}
        <Word>Authorization: Bot YOUR_TOKEN</Word>.
      </p>
      <dl className="divide-y divide-line rounded-lg border border-line bg-bg-2/60">
        {CAN.map(([ask, does]) => (
          <div key={ask} className="px-4 py-2.5">
            <dt className="font-mono text-[0.8rem] text-ink-1 break-words">{ask}</dt>
            <dd className="text-sm text-ink-3">{does}</dd>
          </div>
        ))}
      </dl>

      <H>Good to know</H>
      <List>
        <li><B>Be quick.</B> Zekktris waits 4 seconds for your program. Answer first and work afterwards. A message that didn’t get through isn’t sent again.</li>
        <li><B>Don’t flood.</B> A bot may send 8 messages in 10 seconds, counted over all its servers. After more than that it may send only one a minute for the next 10 minutes. (Whoever runs the server can change these numbers.)</li>
        <li><B>No endless loops.</B> Zekktris never sends your program what a bot or a webhook wrote. If your program loads messages itself, it does get them: leave out a message if <Word>author.isBot</Word> is true <B>or</B> <Word>webhookId</Word> isn’t null. A webhook’s message names the person who made the webhook as its author, so <Word>isBot</Word> alone is not enough.</li>
        <li><B>What your program isn’t told:</B> changed and deleted messages, reactions, and who comes or goes. The live connection (WebSocket) of the apps is not open to bots.</li>
        <li><B>Bots live in servers.</B> There are no direct chats with a bot.</li>
        <li>A message can have 4,000 characters.</li>
        <li><B>Only you can add your bot</B> to a server, and only where you have the right to manage the server.</li>
        <li>You can have 25 bots. If your account is closed or banned, they stop.</li>
      </List>

      <H>If something doesn’t work</H>
      <List>
        <li><Word>401</Word> The token is wrong, or it was renewed.</li>
        <li><Word>403</Word> The bot’s roles don’t allow it.</li>
        <li><Word>404</Word> The number is wrong, or the bot isn’t in that server.</li>
        <li>Your program hears nothing: the address must begin with https, be reachable from the internet, lead there without a redirect, and answer with a number from 200 to 299.</li>
      </List>

      <H>Only want to post something?</H>
      <p>
        Then you don’t need a bot. Open a channel’s settings, choose <B>Webhooks</B>, create one and copy its address.
        Anything that can send a web request can post there, at most 10 times in 5 seconds and 60 times a minute, with up
        to 2,000 characters each:
      </p>
      <Code>{`curl WEBHOOK_ADDRESS \\
  -H "Content-Type: application/json" \\
  -d '{"content": "The backup is done."}'`}</Code>

      <H>Connecting another app</H>
      <p>To pass messages between Zekktris and another chat app, use both: a bot to read and a webhook to write.</p>
      <p>
        If the other app asks for a channel’s ID, right-click the channel or hold it and choose <B>Copy Channel ID</B>. The
        server’s owner and its administrators have that. <B>Copy Server ID</B> is in the menu behind the server’s name.
      </p>
      <List>
        <li><B>Read</B> with the bot, as in step 3. After a break, ask for what came <Word>after</Word> the last message you know, until nothing is left.</li>
        <li>
          <B>Write</B> through a webhook. With <Word>username</Word> and <Word>avatar_url</Word> every message shows who
          wrote it over there: <Word>{'{"content": "Hi!", "username": "Sam", "avatar_url": "https://…"}'}</Word>
        </li>
        <li><B>Never pass on</B> what has a <Word>webhookId</Word> or was written by a bot. Otherwise your own messages come back.</li>
        <li><B>Files:</B> each of a message’s <Word>attachments</Word> has a <Word>url</Word> on this server. To send files as a bot, send a form with the fields <Word>payload_json</Word> and <Word>files[0]</Word>, <Word>files[1]</Word> and so on.</li>
      </List>
    </InfoLayout>
  );
}
