# Webhooks: post into a channel from anything

A webhook is an address that belongs to one channel. Whatever is sent there appears in the channel as a message. Your backup, your website, your smart home or a script can use it. There is no account, no login and nothing to install.

- [Your first message](#your-first-message)
- [Keep the address secret](#keep-the-address-secret)
- [What a message can have](#what-a-message-can-have), with [cards](#cards)
- [Answers and limits](#answers-and-limits)
- [Examples](#examples): [shell script](#a-script-that-says-when-the-backup-is-done), [Python](#python), [Node.js](#nodejs), [GitHub Action](#a-github-action)
- [Programs that can do it already](#programs-that-can-do-it-already)

Want something that also **reads and answers**? That is a [bot](BOTS.md).

## Your first message

1. On the website, hold the mouse over the channel and press the pencil ("Edit channel"); in a phone's browser, hold the channel. Choose **Webhooks**, then **New webhook**. On the iPhone it is **Edit Channel → Webhooks**. You need the right **Manage Webhooks**, and it has to be a text channel.
2. Give it a name and, if you like, a picture. Messages appear under that name.
3. Copy its address. It looks like `https://zekktris.com/api/webhooks/ID/SECRET`.
4. Put it into this command and run it in a terminal:

```bash
curl WEBHOOK_ADDRESS \
  -H "Content-Type: application/json" \
  -d '{"content": "Hello from my computer!"}'
```

Nothing is printed, and the message is in the channel.

## Keep the address secret

**The address is the password.** Whoever has it can write into your channel. They can't read anything, and can do nothing else.

- Don't write it into code that others can see, a message or a screenshot. Keep it in a setting of its own, as the examples do with `ZEKKTRIS_WEBHOOK`.
- **It got out?** Delete the webhook and make a new one. The old address stops working at once. An address can't be changed.
- Whoever has the right Manage Webhooks can look the address up again at any time.
- A webhook stands for the person who made it. If they are banned from the server or their account is closed, it stops. If they only leave, it goes on: delete it if you don't want that.

## What a message can have

You send JSON with a `POST`. It needs `content` or `embeds`; everything else is up to you.

| Field | | At most |
|---|---|---|
| `content` | The text, with the usual formatting: `**bold**`, `*italic*`, `` `code` ``, links | 2,000 characters |
| `username` | Another name for this one message | 80 characters |
| `avatar_url` | Another picture for this one message: an address with http or https | 1,024 characters |
| `embeds` | [Cards](#cards) | 10 |

```json
{
  "content": "The washing machine is done.",
  "username": "Home",
  "avatar_url": "https://example.com/home.png"
}
```

- `<@PERSON>` mentions a person, with their ID in place of `PERSON`.
- `@everyone` and `@here` are refused in `content` (`403`). In a card they are just words.
- A name can't begin with `@`, and can't be `everyone` or `here`.
- Fields that Zekktris doesn't know are ignored.
- **Files** can't be sent. Put a link into the text, or use a [bot](BOTS.md#write).

### Cards

A card is a box with a coloured edge, for things with a title, a picture or a small table.

```json
{
  "embeds": [
    {
      "title": "Version 2.1",
      "url": "https://example.com/releases/2.1",
      "description": "Faster start, and a **dark** theme.",
      "color": 3066993,
      "author": { "name": "Release robot", "icon_url": "https://example.com/robot.png" },
      "thumbnail": { "url": "https://example.com/small.png" },
      "image": { "url": "https://example.com/large.png" },
      "fields": [
        { "name": "Downloads", "value": "1,204", "inline": true },
        { "name": "Size", "value": "12 MB", "inline": true }
      ],
      "footer": { "text": "example.com" },
      "timestamp": "2027-01-01T12:00:00Z"
    }
  ]
}
```

| Field | | At most |
|---|---|---|
| `title` | | 256 characters |
| `url` | Where the title leads | 2,048 |
| `description` | The text, with formatting | 4,096 |
| `color` | A whole number, not `"#2ecc71"`. In most languages you can write `0x2ecc71` (in JSON it is 3066993) | |
| `author` | `name` and `icon_url` | 256 for the name |
| `fields` | Each with `name` and `value`. With `"inline": true` they stand side by side | 25 fields, 256 and 1,024 characters |
| `image`, `thumbnail` | `url` of a large and of a small picture | 2,048 |
| `footer` | `text` and `icon_url` | 2,048 |
| `timestamp` | A time such as `2027-01-01T12:00:00Z` | |

Every address must begin with http or https, or it is left out. All cards of a message together can hold 50,000 characters; what comes after that is left out.

## Answers and limits

| Answer | What it means |
|---|---|
| `204` | It is in the channel. There is no text in the answer |
| `400` | Something in the message isn't right, or the server's AutoMod doesn't allow it. The answer says what |
| `401` | The address is wrong, or the webhook was deleted |
| `403` | `@everyone` or `@here` is in the text, or the person who made the webhook may not write at the moment |
| `429` | Too fast. The header `Retry-After` says how many seconds to wait |

**A webhook can post 10 times in 5 seconds and 60 times a minute.** Have you more to say? Collect it, and put several lines or cards into one message.

A message that was sent can't be changed or deleted through the webhook, and you don't get its ID. Somebody with the right Manage Messages can delete it in the channel. If you need to change messages later, use a [bot](BOTS.md).

## Examples

They all read the address from `ZEKKTRIS_WEBHOOK`, and wait and try again if they were too fast. The files are in [examples](examples).

### A script that says when the backup is done

[examples/backup-finished.sh](examples/backup-finished.sh), needs `curl`:

```sh
#!/bin/sh
# Makes an archive of a folder and says in Zekktris how it went.
#   ZEKKTRIS_WEBHOOK=… sh backup-finished.sh /folder/to/save /place/for/archives
set -u

say() {
  curl --silent --show-error --fail --retry 3 --output /dev/null \
    --header 'Content-Type: application/json' \
    --data "{\"username\": \"Backup\", \"content\": \"$1\"}" \
    "$ZEKKTRIS_WEBHOOK"
}

archive="$2/backup-$(date +%Y-%m-%d).tar.gz"
if tar -czf "$archive" -C "$1" .; then
  say "The backup is done: $(du -h "$archive" | cut -f1)."
else
  say "**The backup failed.** Please look at the server."
  exit 1
fi
```

If you put your own texts into `say`, mind that `"`, `\` and line breaks need a `\` in JSON. For texts you don't know beforehand use `jq`, as the GitHub Action below does.

### Python

[examples/webhook.py](examples/webhook.py), needs Python 3 and no packages:

```python
#!/usr/bin/env python3
"""Writes into a Zekktris channel: ZEKKTRIS_WEBHOOK=… python3 webhook.py "Hello" """
import json
import os
import sys
import time
import urllib.error
import urllib.request


def say(content, **more):
    """`more`: username, avatar_url, embeds."""
    request = urllib.request.Request(
        os.environ["ZEKKTRIS_WEBHOOK"],
        data=json.dumps({"content": content, **more}).encode(),
        # Without a name of its own, Python is turned away by some servers.
        headers={"Content-Type": "application/json", "User-Agent": "my-script/1.0"},
    )
    for attempt in range(3):
        try:
            urllib.request.urlopen(request, timeout=20).close()
            return
        except urllib.error.HTTPError as error:
            if error.code != 429 or attempt == 2:
                sys.exit(f"Not sent: {error.code} {error.read().decode()}")
            time.sleep(int(error.headers.get("Retry-After", 5)))


if __name__ == "__main__":
    say(" ".join(sys.argv[1:]), username="Python")
```

### Node.js

[examples/webhook.mjs](examples/webhook.mjs), with a card. Needs Node.js 18 or newer and no packages:

```js
// Writes into a Zekktris channel: ZEKKTRIS_WEBHOOK=… node webhook.mjs "Version 2.1"
const { ZEKKTRIS_WEBHOOK } = process.env;

async function say(message) {
  for (let attempt = 1; ; attempt++) {
    const answer = await fetch(ZEKKTRIS_WEBHOOK, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(message),
    });
    if (answer.ok) return;
    if (answer.status !== 429 || attempt === 3) {
      throw new Error(`Not sent: ${answer.status} ${await answer.text()}`);
    }
    const seconds = Number(answer.headers.get('retry-after') ?? 5);
    await new Promise((next) => setTimeout(next, seconds * 1000));
  }
}

await say({
  username: 'Releases',
  embeds: [
    {
      title: process.argv[2],
      description: 'A new version is out.',
      url: 'https://example.com/releases',
      color: 0x2ecc71,
      fields: [{ name: 'Where', value: 'On the website and in the app stores' }],
      timestamp: new Date().toISOString(),
    },
  ],
});
```

### A GitHub Action

[examples/github-action.yml](examples/github-action.yml). In your repository on GitHub, open **Settings → Secrets and variables → Actions**, make a secret with the name `ZEKKTRIS_WEBHOOK` and paste the address. Then save this as `.github/workflows/zekktris.yml`:

```yaml
# .github/workflows/zekktris.yml: says in Zekktris what was pushed.
name: Tell Zekktris
on:
  push:
    branches: [main]

jobs:
  tell:
    runs-on: ubuntu-latest
    steps:
      - name: Post to the channel
        env:
          ZEKKTRIS_WEBHOOK: ${{ secrets.ZEKKTRIS_WEBHOOK }}
          WHO: ${{ github.actor }}
          WHAT: ${{ github.event.head_commit.message }}
          LINK: ${{ github.event.head_commit.url }}
        # The texts come in as variables and through jq: a commit message can
        # hold quotes and line breaks, and even commands.
        run: |
          jq --null-input --arg who "$WHO" --arg what "$WHAT" --arg link "$LINK" \
            '{username: "GitHub", embeds: [{title: ($who + " pushed"), description: $what[:4000], url: $link}]}' |
            curl --silent --show-error --fail --retry 3 --output /dev/null \
              --header 'Content-Type: application/json' --data @- "$ZEKKTRIS_WEBHOOK"
```

## Programs that can do it already

The fields are the same as Discord's. Many programs that can post to a Discord webhook can post to Zekktris: paste the Zekktris address there. Some insist on an address at discord.com; those don't work.

- **Uptime Kuma:** choose the kind "Webhook" with the body "application/json". Zekktris understands what it sends.
- **Programs that send `{"text": "…"}`**, as for Slack: `text` is taken when there is no `content`. `title` goes above it in bold.
- The special Discord addresses that end in `/github` or `/slack` don't exist here, and neither does changing a message afterwards.
