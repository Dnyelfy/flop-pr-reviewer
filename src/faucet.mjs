// The faucet's claim protocol, as the official SDK follows it: a claim that gets in answers HTTP 202 with a
// `receipt`, which is the bearer token for <claim path>/status. While an outcome is unknown, only the ORIGINAL
// request (same nonce and signature) may be repeated; a new nonce would start a second claim.
const RECEIPT = /^0x[0-9a-f]{32}$/;
// Refusals that reserved nothing, so the next attempt may sign a new nonce.
const NOTHING_RESERVED = new Set(['faucet_busy', 'signing_held', 'transfer_failed', 'transfer_preparation_failed']);

// Gateway errors in a row after which the status route is given up on for the original request.
const STUCK_READS = 4;

export const redact = (body) => JSON.stringify(body, (k, v) =>
  (/token|ticket|bearer|signature|receipt/i.test(k) && typeof v === 'string' ? '<hidden>' : v));

/**
 * Claims until granted, refused, or out of time. `sign(nonce)` returns the hex signature.
 * `store` carries a claim of unknown outcome from one run to the next (see claimstore.mjs).
 * An accepted claim is followed for up to `graceMs` past the deadline rather than dropped.
 * @returns {Promise<{outcome: 'granted'|'refused'|'pending'|'busy', status: number, body: object}>}
 */
export async function claim({ url, address, sign, deadline, graceMs = 0, store, log = () => {},
  fetch = globalThis.fetch, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const ask = async (target, init) => {
    try {
      const res = await fetch(target, { redirect: 'error', ...init, signal: AbortSignal.timeout(30_000) });
      const body = await res.json().catch(() => ({}));
      return { status: res.status, body: body ?? {}, retry: Number(res.headers.get('retry-after') || body?.retryAfterSeconds) };
    } catch (e) {
      return { status: 0, body: { error: String(e?.message ?? e) }, retry: NaN };
    }
  };
  const saved = store?.load();
  let request = saved?.request;  // the signed request being tried
  let held = !!request;          // its outcome is unknown: do not replace it
  let since = saved?.at;         // when it became so
  const hold = (receipt) => { held = true; since ??= now(); store?.save({ request, receipt, at: since }); };
  const release = () => { held = false; since = undefined; store?.clear(); };
  let receipt = saved?.receipt;
  if (held) log(`repeating the claim accepted at ${new Date(since).toISOString()}`);
  for (let attempt = 1; ; attempt++) {
    if (!held) { const nonce = now().toString(); request = { address, nonce, signature: await sign(nonce), async: true }; }
    let a; let fromStatus = false;
    if (attempt === 1 && receipt) a = { status: 202, body: { receipt }, retry: 1 }; // ask about the saved claim first
    else {
      a = await ask(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
      log(`attempt ${attempt}: HTTP ${a.status} ${redact(a.body).slice(0, 600)}`);
    }

    if (a.status === 202 && RECEIPT.test(a.body.receipt)) {
      receipt = a.body.receipt; hold(receipt); fromStatus = true;
      const headers = { Authorization: `Bearer ${receipt}` };
      let gatewayErrors = 0;
      for (let polls = 1; ; polls++) {
        const wait = Math.min(a.retry > 0 ? a.retry : 5, 30) * 1000;
        if (now() + wait > deadline + graceMs) return { outcome: 'pending', status: a.status, body: a.body };
        await sleep(wait);
        a = await ask(`${url}/status`, { headers, cache: 'no-store' });
        if (polls <= 3 || polls % 10 === 0 || a.status !== 202) log(`status ${polls}: HTTP ${a.status} ${redact(a.body).slice(0, 400)}`);
        // Only a paid answer, a failed transfer or a 4xx ends the reading. Anything else (still pending, a busy edge,
        // a gateway error, a lost read) says nothing about the claim, which stands.
        const failed = a.status === 502 && a.body.reason === 'transfer_failed';
        // A status route that keeps failing is stuck: repeat the original request, which cannot pay twice.
        gatewayErrors = a.status >= 500 ? gatewayErrors + 1 : 0;
        if (gatewayErrors >= STUCK_READS || a.status === 200 || failed || (a.status >= 400 && a.status < 500 && a.status !== 408 && a.status !== 429)) break;
      }
      if (a.status === 502 && a.body.reason === 'transfer_failed') release();
    }

    if (a.status === 200 && a.body.success === true) { release(); return { outcome: 'granted', status: a.status, body: a.body }; }
    const unknown = a.status === 0 || a.status === 408 || a.status === 202 || a.status === 200
      || (a.status >= 500 && !NOTHING_RESERVED.has(a.body.reason));
    if (unknown) hold(receipt);
    // A final refusal of the repeated request itself settles it. (A refused status read does not.)
    else if (held && !fromStatus && a.status >= 400 && a.status < 500 && a.status !== 429 && a.body.retryable !== true) release();
    if (!held && a.status !== 429 && a.status < 500 && a.body.retryable !== true) return { outcome: 'refused', status: a.status, body: a.body };
    const wait = ((a.retry > 0 ? a.retry : 30) + 3) * 1000;
    // An unknown outcome gets the grace time too: only this run can repeat the original request.
    if (now() + wait > deadline + (held ? graceMs : 0)) return { outcome: held ? 'pending' : 'busy', status: a.status, body: a.body };
    await sleep(wait);
  }
}
