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
