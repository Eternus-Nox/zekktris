/** What the suite runs against, and the values both sides have to know. */

const asked = process.env.ZK_CONFORM_TARGET || 'node';
if (asked !== 'node' && asked !== 'rust') {
  throw new Error(`ZK_CONFORM_TARGET is node or rust, not ${asked}`);
}
export const TARGET: 'node' | 'rust' = asked;

export const BUS_CHANNEL = 'zekktris:gateway';

export const JWT_SECRET = 'conformance-access-secret-of-more-than-32-characters';
export const JWT_REFRESH_SECRET = 'conformance-refresh-secret-of-more-than-32-characters';
export const LIVEKIT_API_KEY = 'conformance-livekit-key';
export const LIVEKIT_API_SECRET = 'conformance-livekit-secret-of-more-than-32-characters';

/** Ids carry the number of the process that made them, so no two processes of
 *  one world can make the same id. */
export const WORKER_ID = { harness: 900, api: 901, gateway: 902 };
