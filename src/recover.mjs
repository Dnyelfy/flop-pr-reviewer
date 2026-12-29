// Refund an agent's channel that a miner abandoned.
//   PendingAck past its ack deadline       -> computeChannel.expireForceOpen
//   Open past openedAt + sla.maxDuration   -> computeChannel.timeout
// Anything else is left alone (a posted settlement finalizes on its own schedule).
import { ApiPromise, WsProvider } from '@polkadot/api';
import { passOn, sendChecked } from './tip.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Signed against the finalized head: behind a load-balanced RPC the best block can sit on a fork the next node does
// not have, and the era hash then reads as "bad signature". The tip gets it into the busy Testnet's blocks.
async function send(api, tx, signer, wanted, tip, { urls, log }) {
  const head = await api.rpc.chain.getFinalizedHead();
  const current = (await api.rpc.chain.getHeader(head)).number.toNumber();
  const era = api.registry.createType('ExtrinsicEra', { current, period: 64 });
  const nonce = await api.rpc.system.accountNextIndex(signer.address);
  await tx.signAsync(signer, { nonce, era, blockHash: head, tip: tip.toString() });
  let unsubscribe, timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('not finalized within 5 minutes')), 300000);
      sendChecked(api, tx, tx.send.bind(tx), { log, share: (hex) => passOn(urls, hex) })(({ status, events, dispatchError }) => {
        if (status.isInvalid || status.isDropped) { reject(new Error(`not included (${status.type})`)); return; }
        if (!status.isFinalized) return;
        if (dispatchError) {
          const m = dispatchError.isModule ? api.registry.findMetaError(dispatchError.asModule) : null;
          reject(Object.assign(new Error(m ? `${m.section}.${m.name}` : dispatchError.toString()), { charged: true }));
          return;
        }
        const ev = events.find((e) => e.event.section === 'computeChannel' && wanted.includes(e.event.method));
        resolve({ event: ev ? `${ev.event.method} ${JSON.stringify(ev.event.data.toHuman())}` : 'included', block: status.asFinalized.toHex() });
      }).then((u) => { unsubscribe = u; }, reject);
    });
  } finally { clearTimeout(timer); unsubscribe?.(); }
}

/** What to do with a channel now: { action: 'gone'|'closed'|'wait'|'expire'|'timeout'|'leave', until?, channel? } */
export function nextStep(channel, head) {
  if (!channel) return { action: 'gone' };
  const s = channel.state ?? {};
  const key = Object.keys(s)[0]?.toLowerCase();
  if (key === 'closed') return { action: 'closed' };
  if (key === 'pendingack') {
    const until = BigInt(s[Object.keys(s)[0]].ackDeadline);
    return head > until ? { action: 'expire' } : { action: 'wait', until };
  }
  if (key === 'open') {
    const until = BigInt(channel.openedAt) + BigInt(channel.sla.maxDuration);
    return head > until ? { action: 'timeout' } : { action: 'wait', until };
  }
  return { action: 'leave', state: key };
}

/**
 * Recover one channel, waiting up to maxWaitMs for its deadline to pass.
 * Returns a one-line description of what happened.
 */
export async function recoverChannel({ rpc, signer, channelId, maxWaitMs = 0, tip = 120000000000000000n, log = () => {} }) {
  const urls = String(rpc).split(',').map((u) => u.trim()).filter(Boolean);
  const api = await ApiPromise.create({ provider: new WsProvider(urls), noInitWarn: true });
  const deadline = Date.now() + maxWaitMs;
  let failures = 0;
  try {
    for (;;) {
      const head = BigInt((await api.rpc.chain.getHeader()).number.toString());
      const raw = await api.query.computeChannel.channels(channelId);
      const channel = raw.isEmpty || raw.isNone ? null : (raw.unwrap ? raw.unwrap() : raw).toJSON();
      if (channel && channel.agent !== signer.address) return `channel ${channelId} belongs to ${channel.agent}; nothing sent`;
      const step = nextStep(channel, head);
      if (step.action === 'gone' || step.action === 'closed') return `channel ${channelId} is already closed`;
      if (step.action === 'leave') return `channel ${channelId} is ${step.state}; left alone`;
      if (step.action === 'wait') {
        if (Date.now() >= deadline) return `channel ${channelId} can be refunded after block ${step.until} (head ${head}); run recovery again then`;
        log(`channel ${channelId}: waiting for block ${step.until} (head ${head})`);
        await sleep(30000);
        continue;
      }
      let r;
      try {
        r = step.action === 'expire'
          ? await send(api, api.tx.computeChannel.expireForceOpen(channelId), signer, ['ForceOpenExpired'], tip, { urls, log })
          : await send(api, api.tx.computeChannel.timeout(channelId), signer, ['TimedOutRefunded', 'TimedOut'], tip, { urls, log });
      } catch (err) {
        // A call the chain ran and refused cost its fee: do not repeat it. Otherwise read the channel again first;
        // the finality wait outlasts the 64-block era, so an unconfirmed refund is either in the state or dead.
        if (err.charged || ++failures >= 3) return `channel ${channelId}: refund failed (${String(err.message).slice(0, 160)})`;
        log(`channel ${channelId}: ${String(err.message).slice(0, 160)}; trying again`);
        await sleep(20000);
        continue;
      }
      return `channel ${channelId}: ${r.event} in block ${r.block}`;
    }
  } finally {
    await api.disconnect().catch(() => {});
  }
}
