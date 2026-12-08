/**
 * Push payload size budgets
 * -------------------------
 * Both native transports refuse an oversized notification outright, with no
 * partial delivery:
 *
 *   - APNs answers 413 PayloadTooLarge for an alert payload over 4096 bytes
 *     (the whole JSON body, `aps` included) — the notification is simply lost.
 *   - FCM answers 400 INVALID_ARGUMENT for a message whose data payload is
 *     over 4096 bytes. Worse, fcm.ts used to treat every INVALID_ARGUMENT as a
 *     dead token and delete the device registration, so one oversized message
 *     could silently unregister an Android phone.
 *
 * A message push carries optional extras on top of what it must say: image
 * addresses for the notification extension, the sender's avatar and the group
 * name for iOS communication styling, and an E2EE caption's ciphertext for
 * on-device decryption. When a payload is over budget the transports drop
 * those extras, least important first, until it fits — the notification
 * still arrives, just plainer. Pure: no I/O.
 */

/** APNs: maximum alert-push payload (the JSON body), in bytes. */
export const APNS_MAX_PAYLOAD_BYTES = 4096;

/** FCM: maximum data payload, in bytes. Measured on the JSON of the `data`
 *  object, which over-counts FCM's own keys-plus-values tally slightly, so it
 *  errs on the safe side. */
export const FCM_MAX_DATA_BYTES = 4096;

/**
 * Optional `data` keys, in the order they are dropped from an over-budget
 * payload; keys in one group go together. Image addresses first (the
 * notification still says "📷 Photo" or the caption), then the sender's avatar
 * and the group name (iOS falls back to the plain notification look), and the
 * E2EE ciphertext last (without it the extension shows "Encrypted message"
 * instead of the decrypted caption).
 */
export const OPTIONAL_DATA_KEYS_IN_DROP_ORDER: ReadonlyArray<ReadonlyArray<string>> = [
  ['imageUrl', 'e2eeImageUrl', 'imageCount'],
  ['senderAvatar'],
  ['groupName'],
  ['e2ee'],
];

export function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

/**
 * Render `data` with `render`; while the result is over `maxBytes` (as
 * measured by `measure`, default: the rendered string's UTF-8 length), drop
 * the next optional key group and render again. Returns the last rendering —
 * still over budget only if what's left is all required.
 */
export function fitPushData<R>(
  data: Record<string, unknown>,
  render: (data: Record<string, unknown>) => R,
  maxBytes: number,
  measure: (rendered: R) => number,
): R {
  let current = data;
  let rendered = render(current);
  for (const group of OPTIONAL_DATA_KEYS_IN_DROP_ORDER) {
    if (measure(rendered) <= maxBytes) break;
    // A group with nothing to drop costs nothing to skip.
    if (!group.some((k) => k in current)) continue;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(current)) if (!group.includes(k)) next[k] = v;
    current = next;
    rendered = render(current);
  }
  return rendered;
}
