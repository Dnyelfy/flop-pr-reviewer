// Refund an agent's channel that a miner abandoned.
//   PendingAck past its ack deadline       -> computeChannel.expireForceOpen
//   Open past openedAt + sla.maxDuration   -> computeChannel.timeout
// Anything else is left alone (a posted settlement finalizes on its own schedule).
import { ApiPromise, WsProvider } from '@polkadot/api';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function send(api, tx, signer, wanted) {
  return new Promise((resolve, reject) => {
    tx.signAndSend(signer, ({ status, events, dispatchError }) => {
      if (dispatchError) {
        const m = dispatchError.isModule ? api.registry.findMetaError(dispatchError.asModule) : null;
        reject(new Error(m ? `${m.section}.${m.name}` : dispatchError.toString()));
      } else if (status.isInBlock || status.isFinalized) {
        const ev = events.find((e) => e.event.section === 'computeChannel' && wanted.includes(e.event.method));
        resolve({ event: ev ? `${ev.event.method} ${JSON.stringify(ev.event.data.toHuman())}` : 'included', block: (status.isInBlock ? status.asInBlock : status.asFinalized).toHex() });
      }
    }).catch(reject);
  });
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
export async function recoverChannel({ rpc, signer, channelId, maxWaitMs = 0, log = () => {} }) {
  const api = await ApiPromise.create({ provider: new WsProvider(String(rpc).split(',').map((u) => u.trim()).filter(Boolean)), noInitWarn: true });
  const deadline = Date.now() + maxWaitMs;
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
      const r = step.action === 'expire'
        ? await send(api, api.tx.computeChannel.expireForceOpen(channelId), signer, ['ForceOpenExpired'])
        : await send(api, api.tx.computeChannel.timeout(channelId), signer, ['TimedOutRefunded', 'TimedOut']);
      return `channel ${channelId}: ${r.event} in block ${r.block}`;
    }
  } finally {
    await api.disconnect().catch(() => {});
  }
}
