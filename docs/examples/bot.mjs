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
