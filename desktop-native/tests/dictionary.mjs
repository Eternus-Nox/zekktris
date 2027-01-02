// For now: does a program that has a spell checker already hear of a word that another program adds?
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const given = (what, ...more) => ['-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('dictionary.ps1', import.meta.url)), what, ...more];
const PLACE = `${process.env.APPDATA}\\Microsoft\\Spelling`;
const files = () => {
  try { return readdirSync(PLACE, { recursive: true }).map((name) => `${PLACE}\\${name}`).filter((file) => file.endsWith('default.dic')); } catch { return []; }
};
const add = (word) => execFileSync('powershell', given('add', word));

async function listener() {
  const program = spawn('powershell', given('listen'), { stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = [];
  createInterface({ input: program.stdout }).on('line', (line) => waiting.shift()?.(line));
  program.on('exit', () => waiting.splice(0).forEach((done) => done('GONE')));
  await new Promise((done) => waiting.push(done));
  return {
    is: (word) => new Promise((done) => (waiting.push(done), program.stdin.write(`${word}\n`))),
    end: () => program.kill(),
  };
}
/** How long it takes until the word is right, or nothing. */
async function heard(who, word, within) {
  for (const began = Date.now(); Date.now() - began < within; await wait(50)) if ((await who.is(word)) === 'right') return Date.now() - began;
  return null;
}

const count = { heard: 0, never: 0 };
for (let round = 1; round <= 24; round++) {
  // Each second time there is no word of theirs yet, as with everybody at first.
  const first = round % 2 === 1;
  if (first) for (const file of files()) rmSync(file, { force: true });
  const who = await listener();
  const word = `wrongg${String.fromCharCode(97 + round % 26)}q`;
  const before = await who.is(word);
  add(word);
  const inFile = files().filter((file) => readFileSync(file, 'utf16le').includes(word)).map((file) => `${file.slice(PLACE.length)} ${statSync(file).size}`);
  let says = `${round}${first ? ' the first word' : ''}: ${before}, in ${inFile}; `;
  const time = await heard(who, word, 5_000);
  if (time !== null) says += `heard after ${time} ms`, count.heard++;
  else {
    count.never++;
    says += 'NEVER in 5 s';
    const tries = {
      'the same word again': () => add(word),
      'only its time set anew': () => { for (const file of files()) utimesSync(file, new Date(), new Date()); },
      'the file written again': () => { for (const file of files()) writeFileSync(file, readFileSync(file)); },
      'another word': () => add(`${word}z`),
    };
    for (const [what, trial] of Object.entries(tries)) {
      trial();
      const is = await heard(who, word, 3_000);
      says += `; ${what}: ${is === null ? 'no' : `heard after ${is} ms`}`;
      if (is !== null) break;
    }
    const fresh = await listener();
    says += `; somebody new says ${await fresh.is(word)}`;
    fresh.end();
  }
  console.log(says);
  who.end();
}
console.log(`HEARD ${count.heard}, NEVER ${count.never}`);
process.exit(0);
