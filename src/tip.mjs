// Adds a tip to channel opens. On a busy Testnet every block fills with opens that tip 0.06-0.15 FLOP, and an
// untipped one waits until it is dropped.

const isGetter = (object, key) => {
  for (let o = object; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (d) return typeof d.get === 'function';
  }
  return false;
};

/** `api` with every computeChannel.open* extrinsic signed with `tip` (raw FLOP); everything else is unchanged. */
export function withOpenTip(api, tip) {
  if (!(tip > 0n)) return api;
  const pallet = () => new Proxy(api.tx.computeChannel, {
    get(target, method) {
      const make = target[method];
      if (typeof make !== 'function' || !String(method).startsWith('open')) return make;
      return (...args) => {
        const tx = make(...args);
        const sign = tx.signAsync.bind(tx);
        tx.signAsync = (signer, options) => sign(signer, { ...options, tip: tip.toString() });
        return tx;
      };
    },
  });
  const tx = new Proxy({}, { get: (_, name) => (name === 'computeChannel' ? pallet() : api.tx[name]) });
  return new Proxy({}, {
    get(_, key) {
      if (key === 'tx') return tx;
      const v = api[key];
      // Methods (at, disconnect) need their api; api.rpc and the like are getters whose value carries members.
      return typeof v === 'function' && !isGetter(api, key) ? v.bind(api) : v;
    },
  });
}

/**
 * Runs `fn` with the SDK's fixed 120 s wait for a transaction to finalize stretched to `ms`. On a busy network an
 * open can land in a block after 95 s and finalize after the SDK gave up, which strands the whole deposit.
 */
export async function withPatientFinality(fn, ms = 300000) {
  const original = globalThis.setTimeout;
  const patient = (cb, delay, ...args) => original(cb, delay === 120000 ? ms : delay, ...args);
  globalThis.setTimeout = Object.assign(patient, original);
  try { return await fn(); } finally { globalThis.setTimeout = original; }
}

/**
 * Waits until the newest finalized block is at most `maxLagMs` old, for at most `forMs`. The SDK refuses to sign on
 * a head older than 16 s; finality often falls behind that for a minute or two, which cost a whole run each time.
 * False when it never caught up: the caller goes on and the SDK decides.
 */
export async function waitFreshHead(api, { maxLagMs = 6000, forMs = 240000, everyMs = 2000, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = {}) {
  const until = now() + forMs;
  for (let said = false; ; ) {
    let lag = null;
    try { lag = now() - Number((await (await api.at(await api.rpc.chain.getFinalizedHead())).query.timestamp.now()).toString()); } catch { /* a dropped connection: ask again */ }
    if (lag !== null && Math.abs(lag) <= maxLagMs) return true;
    if (now() >= until) return false;
    if (!said) { log(`the finalized head is ${lag === null ? 'unreadable' : `${Math.round(lag / 1000)} s old`}; waiting for it to catch up`); said = true; }
    await sleep(everyMs);
  }
}
