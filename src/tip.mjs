// Adds a tip to channel opens. On a busy Testnet every block fills with opens that tip 0.06-0.15 FLOP, and an
// untipped one waits until it is dropped.
import { WsProvider } from '@polkadot/api';

const isGetter = (object, key) => {
  for (let o = object; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (d) return typeof d.get === 'function';
  }
  return false;
};

/** The finalized result of `txHash` in block `height`, shaped like a status update, or null when it is not there. */
async function finalizedIn(api, txHash, height) {
  const hash = await api.rpc.chain.getBlockHash(height);
  const { block } = await api.rpc.chain.getBlock(hash);
  const index = block.extrinsics.findIndex((x) => x.hash.toHex() === txHash);
  if (index < 0) return null;
  const all = await (await api.at(hash)).query.system.events();
  const events = [...all].filter(({ phase }) => phase.isApplyExtrinsic && phase.asApplyExtrinsic.toNumber() === index);
  const failed = events.find(({ event }) => event.section === 'system' && event.method === 'ExtrinsicFailed');
  return { txHash: block.extrinsics[index].hash, status: { type: 'Finalized', isFinalized: true, asFinalized: hash }, events, ...(failed ? { dispatchError: failed.event.data[0] } : {}) };
}

/** Hands the signed bytes to every other RPC node too. The same transaction can land only once, whoever passes it on. */
export async function passOn(urls, hex, { Provider = WsProvider, forMs = 8000, log = () => {} } = {}) {
  await Promise.all(urls.map(async (url) => {
    let ws;
    let timer;
    try {
      ws = new Provider(url, false);
      ws.on('error', () => {});
      const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error('slow node')), forMs); });
      await Promise.race([(async () => { await ws.connect(); await ws.isReady; await ws.send('author_submitExtrinsic', [hex]); })(), late]);
    } catch (err) {
      // "Already imported" and the like only mean the node has it; a refusal says why the open cannot land.
      if (/invalid|1010|1012/i.test(String(err?.message))) log(`${new URL(url).host} refused the transaction: ${String(err.message).slice(0, 160)}`);
    } finally {
      clearTimeout(timer);
      await ws?.disconnect().catch(() => {});
    }
  }));
}

/** The nonces of the miners' offers that a transaction waiting in the node's queue already uses, as strings. */
export async function queuedOfferNonces(api) {
  const used = new Set();
  for (const x of await api.rpc.author.pendingExtrinsics()) {
    if (x.method.section === 'computeChannel' && /^openChannelWith/.test(x.method.method)) used.add(x.method.args[0].nonce.toString());
  }
  return used;
}

/**
 * Whether an opening signed now is dead before the offer it uses runs out. It may land until 64 blocks after the
 * finalized head it is born at; one that lands after the offer's expiry fails and still pays its fee.
 */
export async function offerOutlivesOpening(api, expiry, { life = 64n, margin = 3n } = {}) {
  const head = (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toBigInt();
  return BigInt(expiry) >= head + life + margin;
}

/** How many openings on this miner wait in the node's queue: each takes a place that the chain still shows as free. */
export async function queuedOpenings(api, miner) {
  return (await api.rpc.author.pendingExtrinsics()).filter((x) => x.method.section === 'computeChannel'
    && /^openChannel/.test(x.method.method) && x.method.args.some((a) => a?.miner?.toString?.() === miner || a?.toString?.() === miner)).length;
}

/**
 * A `send` that goes by the finalized blocks, not by one RPC node. A lagging node can keep a transaction to itself, or
 * call it "Invalid" when another node put it in a block; giving up then strands the deposit. So the signed bytes go to
 * the other nodes too, and the transaction is reported finalized once it is found, or dead once its 64-block life is over.
 */
export function sendChecked(api, tx, send, { log = () => {}, share = async () => {}, forMs = 280000, everyMs = 3000, life = 80, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const head = async () => (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber();
  return async (callback) => {
    const start = await head();
    let done = false;
    let bad;
    const finish = (result) => { if (!done) { done = true; callback(result); } };
    const look = async () => {
      const txHash = tx.hash.toHex();
      const until = now() + forMs;
      let shareAt = 0;
      for (let next = start; !done && now() < until && next <= start + life; ) {
        if (now() >= shareAt) { shareAt = now() + 15000; share(tx.toHex()).catch(() => {}); }
        try {
          for (const last = Math.min(await head(), start + life); !done && next <= last; next++) {
            const found = await finalizedIn(api, txHash, next);
            if (found) { if (bad) log(`the node called it ${bad.status.type}, but it is in finalized block ${next}; going on`); finish(found); return; }
          }
        } catch { /* a dropped connection: ask again */ }
        await sleep(everyMs);
      }
      if (!done) log('the transaction is in no finalized block');
      finish(bad ?? { txHash: tx.hash, status: { type: 'Expired', isInvalid: true }, events: [] });
    };
    const stop = await send((result) => {
      if (['Invalid', 'Dropped'].some((s) => result.status?.[`is${s}`])) { bad ??= result; return; }
      if (result.status?.isFinalized) finish(result); else if (!done) callback(result);
    }).catch((err) => { bad ??= { txHash: tx.hash, status: { type: `refused (${String(err.message).slice(0, 80)})`, isInvalid: true }, events: [] }; });
    look();
    return () => { done = true; stop?.(); };
  };
}

/** `api` with every computeChannel.open* extrinsic signed with `tip` (raw FLOP); everything else is unchanged. */
export function withOpenTip(api, tip, options = {}) {
  if (!(tip > 0n)) return api;
  const pallet = () => new Proxy(api.tx.computeChannel, {
    get(target, method) {
      const make = target[method];
      if (typeof make !== 'function' || !String(method).startsWith('open')) return make;
      return (...args) => {
        const tx = make(...args);
        const sign = tx.signAsync.bind(tx);
        tx.signAsync = (signer, options) => sign(signer, { ...options, tip: tip.toString() });
        if (typeof tx.send === 'function') tx.send = sendChecked(api, tx, tx.send.bind(tx), options);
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
