// Keeps an accepted faucet claim whose outcome is unknown, so the next run repeats the same signed request instead of
// signing a new one. The file goes into the Actions cache of a public repository: it is encrypted with a key derived
// from the wallet's keystore and password.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** How long an unanswered claim is repeated before a new one is signed. One user's claim was paid after 26.7 hours. */
export const MAX_AGE_MS = 48 * 3_600_000;

export function claimStore(file, secret, now = Date.now) {
  const key = Buffer.from(hkdfSync('sha256', secret, 'flop-faucet-claim', 'v1', 32));
  const write = (value) => {
    const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([c.update(JSON.stringify(value)), c.final()]);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.concat([iv, c.getAuthTag(), data]).toString('base64'));
  };
  return {
    /** The saved { request, receipt, at }, or null when there is none, it is unreadable or too old. */
    load() {
      try {
        const b = Buffer.from(readFileSync(file, 'utf8'), 'base64');
        const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28));
        const v = JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString());
        return v?.request?.nonce && now() - v.at < MAX_AGE_MS ? v : null;
      } catch { return null; }
    },
    save: write,
    clear: () => write({}),
  };
}
