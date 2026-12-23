/**
 * Print a new key pair for browser notifications (VAPID).
 * -------------------------------------------------------
 * install.sh makes one by itself. For a server set up without it:
 *
 *   docker compose exec api zekktris vapid-keys
 *
 * Output: the two lines for .env. `docker compose up -d` then hands them to
 * the api. Never replace a pair people have turned notifications on with:
 * each browser's subscription belongs to the public key it was made with.
 */

import { generateVapidKeys } from '../src/lib/webPush';

const { publicKey, privateKey } = generateVapidKeys();
// eslint-disable-next-line no-console
console.log(`VAPID_PUBLIC_KEY=${publicKey}\nVAPID_PRIVATE_KEY=${privateKey}`);
