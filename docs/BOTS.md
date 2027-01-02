# Bots: how they work, and how to make one

A bot is an account that is run by a program instead of a person. It has its own name, picture and "Bot" tag. In a server it can do what its roles allow: read, write, reply, react, tidy up.

**Only want to post something**, such as "the backup is done"? Then you don't need a bot. A [webhook](WEBHOOKS.md) is one address and one request.

- [How it works](#how-it-works)
- [Make your first bot](#make-your-first-bot): create it, say hello, answer, commands
- [Where the program can run](#where-the-program-can-run)
- [What your program receives](#what-your-program-receives), and how to check that it is real
- [What a bot can ask for](#what-a-bot-can-ask-for)
- [Limits](#limits)
- [No endless loops](#no-endless-loops)
- [Connect another chat app](#connect-another-chat-app)
- [If something doesn't work](#if-something-doesnt-work)

The addresses here use `https://zekktris.com`. If you [run your own server](SELF-HOSTING.md), put its address there instead.

## How it works

1. Somebody writes in a channel that your bot can see.
2. Zekktris sends that message to your program, at a web address you chose. It is signed, so your program can tell that it is real.
3. Your program decides what to do and tells Zekktris, with the bot's token.

A bot that only posts, a daily reminder for example, needs just the third step.

## Make your first bot

You need:

- a Zekktris account and a server of your own there,
- a computer that your program runs on. Any language works. The example needs only Node.js 22 or newer.
- for a bot that answers: an **https** address on the internet that leads to your program. See [where the program can run](#where-the-program-can-run).

### Step 1: create it

1. On the website, open **Settings → Security → Bots** and press **New bot**. In the phone apps it is **Settings → Bots**.
2. Choose a username (2 to 32 characters: a–z, 0–9, dot and underscore) and a display name.
3. Copy the **token**. It is shown only once.
4. Press **Add to server** and choose your server.
5. Should the bot do more than every member may? Give it a role in the server's settings.
6. Should it have a face? Press the round picture in front of its name and choose one: PNG, JPEG, GIF or WebP.

> **The token is the bot's password.** Whoever has it is your bot. Don't put it into a message, a screenshot or code that others can see. If it got out, press **Regenerate token**: the old one stops working at once.

### Step 2: let it say hello

The bot needs the ID of a channel. The server's owner and its administrators right-click the channel on the website (or hold it in a phone's browser) and choose **Copy Channel ID**. Everybody else finds it in the address of the open channel: `/channels/SERVER/CHANNEL`, the last number.

Put the ID and your token into this command and run it in a terminal:

```bash
curl https://zekktris.com/api/v1/channels/CHANNEL/messages \
  -H "Authorization: Bot YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content": "Hello from my bot!"}'
```

The answer is the message as JSON. The first `id` in it is the ID of the message.

### Step 3: let it answer

Save this as `bot.mjs` (it is [examples/bot.mjs](examples/bot.mjs)). It answers "Pong!" when somebody writes `!ping` or runs the command `/ping`.

```js
// bot.mjs: answers "Pong!" when somebody writes "!ping" or runs the command /ping.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const { ZEKKTRIS = 'https://zekktris.com', BOT_TOKEN, BOT_SECRET, PORT = 8080 } = process.env;

// Writes into a channel, as an answer to a message.
async function say(channelId, content, replyToId) {
  const answer = await fetch(`${ZEKKTRIS}/api/v1/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bot ${BOT_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ content, replyToId }),
  });
  if (!answer.ok) console.error('Not sent:', answer.status, await answer.text());
}

// Only Zekktris and you know the secret, so nobody else can sign with it.
function isFromZekktris(body, signature) {
  const expected = Buffer.from(createHmac('sha256', BOT_SECRET).update(body).digest('hex'));
  const given = Buffer.from(String(signature));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function receive(request, response) {
  let body = '';
  for await (const part of request.setEncoding('utf8')) {
    body += part;
    if (body.length > 1_000_000) return request.destroy();
  }
  if (!isFromZekktris(body, request.headers['x-zekktris-signature'])) {
    return response.writeHead(401).end();
  }
  response.writeHead(204).end(); // Say "got it" at once, then do the work.

  const { type, message, interaction } = JSON.parse(body);
  if (message?.author.isBot) return; // Two bots that answer each other never stop.
  if (type === 'message.create' && message.content === '!ping') {
    await say(message.channelId, 'Pong!', message.id);
  }
  if (type === 'interaction.create' && interaction.command === 'ping') {
    await say(interaction.channelId, 'Pong!');
  }
}

createServer((request, response) => {
  receive(request, response).catch((error) => console.error(error));
}).listen(PORT, () => console.log('The bot listens on port', PORT));
```

1. In **Settings → Security → Bots**, press **Events** on your bot, enter the https address of your program and save. Copy the **signing secret** that appears.
2. Start the program with both. On your own server, add `ZEKKTRIS=https://chat.example.com` in front.

```bash
BOT_TOKEN=zkbot_… BOT_SECRET=zkbsec_… node bot.mjs
```

Now write `!ping` in your server.

**To try it without an address on the internet**, play Zekktris yourself. Until you have a signing secret, make one up: it only has to be the same in both places. In a second terminal, with the real ID of a channel and of a message in it:

```bash
BOT_SECRET=zkbsec_…
BODY='{"type":"message.create","message":{"id":"MESSAGE","channelId":"CHANNEL","content":"!ping","author":{"isBot":false}}}'
SIGNATURE=$(printf %s "$BODY" | openssl dgst -sha256 -hmac "$BOT_SECRET" | sed 's/.* //')
curl -i http://localhost:8080 -H "X-Zekktris-Signature: $SIGNATURE" -d "$BODY"
```

### Step 4: give it commands

Open **Slash commands** on your bot in **Settings → Security → Bots** and add `ping` with a short description. Whoever types `/` in the server on the website now sees it. A command goes to your bot and not into the channel.

- A name has 1 to 32 characters: a–z, 0–9, `-` and `_`. A bot can have 50 commands.
- `me`, `shrug`, `tableflip`, `unflip` and `spoiler` are taken by Zekktris itself.
- **The phone apps can't run them yet.** There, `/ping` is an ordinary message. If your bot should work everywhere, let it listen to a word such as `!ping` as well.

## Where the program can run

Zekktris must reach it over https, at a public address. Three ways that work:

| | How |
|---|---|
| **A small Linux server** with a domain | Put a web server in front that takes care of https. With [Caddy](https://caddyserver.com) that is one command: `caddy reverse-proxy --from bot.example.com --to localhost:8080` |
| **A computer at home** | A tunnel gives it an address. To try it out: `cloudflared tunnel --url http://localhost:8080` prints one. It is a new one after every start, so use a named tunnel later |
| **A "function" at a hosting company** | Works if it can read the body exactly as it came. You need that for the signature |

An address in your home network (`192.168.…`) or `localhost` doesn't work, also not if you run Zekktris yourself on the same machine.

On a Linux server, let the system start the program, so that it is still there after a restart. As `/etc/systemd/system/mybot.service`:

```ini
[Unit]
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/bin/node /opt/mybot/bot.mjs
EnvironmentFile=/opt/mybot/secrets
DynamicUser=yes
Restart=always

[Install]
WantedBy=multi-user.target
```

`/opt/mybot/secrets` holds the lines `BOT_TOKEN=…` and `BOT_SECRET=…`. Let only root read it (`chmod 600`), then `systemctl enable --now mybot`.

**A bot that only posts** needs no address at all. It can run anywhere, also from a schedule (cron).

## What your program receives

One `POST` for each event, with these headers:

| Header | |
|---|---|
| `X-Zekktris-Event` | `message.create` or `interaction.create` |
| `X-Zekktris-Signature` | the HMAC-SHA256 of the whole body, made with your signing secret, in hex |
| `User-Agent` | `Zekktris-BotEvents/1.0` |

### message.create

A person wrote in a channel that the bot can see. Shortened:

```json
{
  "type": "message.create",
  "message": {
    "id": "395596093350543360",
    "channelId": "393989645670109186",
    "content": "!ping",
    "createdAt": "2026-12-27T15:17:38.474Z",
    "replyToId": null,
    "mentionedUserIds": [],
    "attachments": [],
    "author": {
      "id": "393989629843341312",
      "username": "ann",
      "displayName": "Ann",
      "isBot": false
    }
  }
}
```

### interaction.create

Somebody ran one of your commands. What they wrote behind it is `argText`:

```json
{
  "type": "interaction.create",
  "interaction": {
    "command": "ping",
    "argText": "",
    "channelId": "393989645670109186",
    "guildId": "393989643149332480",
    "invokerId": "393989629843341312"
  }
}
```

Nobody sees that it was run. Answer with an ordinary message into `channelId`.

### Check the signature, always

Otherwise anybody who finds the address can give your bot orders. Take the body **exactly as it came**, before you read it as JSON. In Python:

```python
import hashlib, hmac

def is_from_zekktris(body: bytes, signature: str, secret: str) -> bool:
    expected = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected.encode(), signature.encode())
```

The secret stays the same when you change the address. If you remove the address and enter one again, you get a new secret.

### Good to know

- **Be quick.** Zekktris waits 4 seconds. Answer first and work afterwards. What didn't get through isn't sent again.
- A redirect isn't followed.
- **What your program isn't told:** changed and deleted messages, reactions, and who comes or goes. The live connection (WebSocket) of the apps is not open to bots.
- All IDs are strings. Keep them as strings: as numbers they lose digits in JavaScript.

## What a bot can ask for

All addresses begin with `https://zekktris.com/api/v1` and need the header `Authorization: Bot YOUR_TOKEN`. What you send is JSON, with `Content-Type: application/json`. In the tables, words in capitals stand for an ID.

### Read

| Request | What you get |
|---|---|
| `GET /users/@me` | Who am I? |
| `GET /guilds` | The servers the bot is in ("guild" means server) |
| `GET /guilds/SERVER/channels` | The channels it can see |
| `GET /guilds/SERVER/members?limit=50` | The members |
| `GET /guilds/SERVER/members/PERSON` | One member, with their roles |
| `GET /guilds/SERVER/roles` | The roles |
| `GET /channels/CHANNEL/messages?limit=50` | The latest messages, newest first (at most 100) |
| `GET /channels/CHANNEL/messages?before=MESSAGE` | Older ones, newest first |
| `GET /channels/CHANNEL/messages?after=MESSAGE` | What was written after that message, oldest first |
| `GET /channels/CHANNEL/messages/MESSAGE` | One message |
| `GET /channels/CHANNEL/messages/search?q=WORDS` | Search in a channel |

### Write

| Request | What it does | Body |
|---|---|---|
| `POST /channels/CHANNEL/messages` | Write | `{"content": "…"}`, see below |
| `PATCH /channels/CHANNEL/messages/MESSAGE` | Change its own message | `{"content": "…"}` |
| `DELETE /channels/CHANNEL/messages/MESSAGE` | Delete its own message | |
| `PUT /channels/CHANNEL/messages/MESSAGE/reactions/👍/@me` | React. `DELETE` takes it back | |
| `POST /channels/CHANNEL/typing` | Show "is typing" | |
| `POST /channels/CHANNEL/messages/MESSAGE/threads` | Begin a thread | `{"name": "…"}` |
| `POST /channels/CHANNEL/posts` | A post in a forum | `{"title": "…", "content": "…"}` |
| `PATCH /users/@me` | Change its own profile | `{"displayName": "…"}` |

A message can have:

| Field | |
|---|---|
| `content` | up to 4,000 characters, with the usual formatting (`**bold**`, `` `code` ``) |
| `replyToId` | the message it answers |
| `poll` | `{"question": "Tea?", "options": ["Yes", "No"], "durationHours": 24}`, 2 to 10 options, 1 to 168 hours |

`<@PERSON>` mentions a person, `<@&ROLE>` a role, and `<#CHANNEL>` links a channel. `@everyone` needs a right of its own. Cards (`embeds`) are for [webhooks](WEBHOOKS.md#cards) only: here they are left out without a word.

**Files** go as a form, up to 10 files with 100 MB each:

```bash
curl https://zekktris.com/api/v1/channels/CHANNEL/messages \
  -H "Authorization: Bot YOUR_TOKEN" \
  -F 'payload_json={"content": "Here it is"}' \
  -F 'files[0]=@report.pdf'
```

The `url` of a received file begins with `/cdn/`. Put the server's address in front.

### Keep order

These need a right. Give the bot a role that has it, and put that role above the people it concerns. Nobody can act on the server's owner.

| Request | Right | Body |
|---|---|---|
| `DELETE /channels/CHANNEL/messages/MESSAGE` of others | Manage Messages | |
| `PUT` or `DELETE /channels/CHANNEL/pins/MESSAGE` | Manage Messages | |
| `PATCH /guilds/SERVER/members/PERSON` | Time Out Members | `{"communicationDisabledUntil": "2027-01-02T12:00:00Z"}`, or `null` to end it |
| `PATCH /guilds/SERVER/members/PERSON` | Manage Roles | `{"roleIds": ["…"]}`, **all** the roles they shall have then |
| `DELETE /guilds/SERVER/members/PERSON` | Kick Members | |
| `PUT /guilds/SERVER/bans/PERSON` | Ban Members | `{"reason": "…"}`. `DELETE` lifts the ban |
| `POST /guilds/SERVER/channels` | Manage Channels | `{"name": "…", "type": "guild_text"}` |
| `PATCH` or `DELETE /channels/CHANNEL` | Manage Channels | `{"name": "…", "topic": "…"}` |
| `POST /channels/CHANNEL/webhooks` | Manage Webhooks | `{"name": "…"}` |
| `GET /guilds/SERVER/audit-log` | View Audit Log | |

**What a bot can't do:** direct chats, calls through this interface, joining with an invite, and managing bots. Only you can add your bot to a server, and only where you have the right to manage the server.

## Limits

- **8 messages in 10 seconds**, counted over all its servers. After more than that it may send only one a minute for the next 10 minutes. (Whoever runs the server can change these numbers.)
- Slow mode of a channel counts for the bot too, unless it has the right Manage Messages.
- You can have 25 bots. If your account is closed or banned, they stop. If it is muted, they can't write.

| Too fast with | The answer | What to do |
|---|---|---|
| messages | `400`, "You're sending messages too fast — you can send again in 41s." | Wait as many seconds as it says |
| everything else, and slow mode | `429` with the header `Retry-After` (seconds) | Wait that long, then try again |

If your bot has much to say, collect it and send one message. If it asks for new messages by itself, every 10 seconds is enough.

## No endless loops

Two programs that answer each other never stop. So:

- **Leave out every message whose `author.isBot` is true**, as the example does. That also covers your bot's own messages.
- **Leave out every message whose `webhookId` isn't null.** A webhook's message names the person who made the webhook as its author, so `isBot` alone is not enough.

This matters most when your program loads messages itself: there it gets all of them.

## Connect another chat app

To pass messages between Zekktris and another app, use both: a bot to read and a [webhook](WEBHOOKS.md) to write.

- **Read** with the bot, as in step 3. After a break, ask for what came `after` the last message you know, until nothing is left.
- **Write** through the webhook. With `username` and `avatar_url` every message shows who wrote it over there.
- **Never pass on** what has a `webhookId` or was written by a bot. Otherwise your own messages come back.

If the other app asks for the ID of a server: **Copy Server ID** is in the menu behind the server's name, for the owner and the administrators.

## If something doesn't work

Every refusal looks like this. `message` says what is wrong, `details` sometimes more:

```json
{"error": {"code": "MISSING_PERMISSIONS", "message": "Missing required permissions", "details": {"required": ["MANAGE_MESSAGES"]}}}
```

| Answer | Usually |
|---|---|
| `400` | The body isn't right, or the bot writes too fast |
| `401` | The token is wrong, or it was renewed. It is `Bot` and a space in front, not `Bearer` |
| `403` | The bot's roles don't allow it, it is timed out, or only people may do this |
| `404` | The ID is wrong, or the bot isn't in that server |
| `429` | Too fast |

**Your program hears nothing?** Check in this order:

1. Is the bot in the server, and may it see the channel?
2. Does the address begin with https, and can you open it from outside your network, without a redirect?
3. Does your program turn the event away? Then the signing secret is wrong, or the body was changed before the check.

**Something in this guide is wrong or missing?** [Open an issue](https://github.com/Eternus-Nox/zekktris/issues).
