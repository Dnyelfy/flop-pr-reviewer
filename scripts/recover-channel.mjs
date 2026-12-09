#!/usr/bin/env node
// Refund an agent channel that a miner never acknowledged or never settled.
//   RECOVER_CHANNEL=0x… FLOP_KEYSTORE=… node scripts/recover-channel.mjs
// PendingAck past its ack deadline -> computeChannel.expireForceOpen (full refund to the agent).
// Any other state is only reported; nothing is sent.
import { ApiPromise, WsProvider } from '@polkadot/api';
import { loadSigner, freeBalance } from '../src/flop.mjs';
import { rawToFlop } from '../src/review.mjs';

const id = (process.env.RECOVER_CHANNEL || '').trim();
if (!/^0x[0-9a-fA-F]{64}$/.test(id)) {
  console.error('RECOVER_CHANNEL must be a 0x-prefixed 32-byte channel id');
  process.exit(2);
}
const signer = await loadSigner(process.env.FLOP_KEYSTORE || '', process.env.FLOP_KEY_PASSWORD || '');
const api = await ApiPromise.create({ provider: new WsProvider(process.env.FLOP_RPC || 'wss://testnet.flop.network'), noInitWarn: true });
const say = (s) => { console.log(s); if (process.env.GITHUB_STEP_SUMMARY) import('node:fs').then(fs => fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, s + '\n')); };
try {
  const head = BigInt((await api.rpc.chain.getHeader()).number.toString());
  const ch = await api.query.computeChannel.channels(id);
  say(`## Channel ${id}`);
  say(`- balance before: ${rawToFlop(await freeBalance(api, signer.address))} FLOP`);
  if (ch.isNone || ch.isEmpty) { say('- channel no longer exists (already settled or refunded)'); process.exit(0); }
  const c = (ch.unwrap ? ch.unwrap() : ch).toJSON();
  say(`- agent ${c.agent}, miner ${c.miner}, escrow ${rawToFlop(BigInt(c.escrow))} FLOP, head ${head}`);
  say(`- state: \`${JSON.stringify(c.state)}\``);
  if (c.agent !== signer.address) { say('- not this wallet\'s channel; nothing sent'); process.exit(1); }
  const pending = c.state && (c.state.pendingAck || c.state.PendingAck);
  if (!pending) { say('- not a pending force-open; nothing sent'); process.exit(0); }
  const deadline = BigInt(pending.ackDeadline);
  if (head <= deadline) { say(`- ack window still open until block ${deadline}; try again later`); process.exit(0); }
  const result = await new Promise((resolve, reject) => {
    api.tx.computeChannel.expireForceOpen(id).signAndSend(signer, ({ status, events, dispatchError }) => {
      if (dispatchError) {
        const m = dispatchError.isModule ? api.registry.findMetaError(dispatchError.asModule) : null;
        reject(new Error(m ? `${m.section}.${m.name}` : dispatchError.toString()));
      } else if (status.isFinalized || status.isInBlock) {
        const ev = events.find(e => e.event.section === 'computeChannel' && e.event.method === 'ForceOpenExpired');
        if (ev) resolve({ block: status.isInBlock ? status.asInBlock.toHex() : status.asFinalized.toHex(), data: ev.event.data.toHuman() });
      }
    }).catch(reject);
  });
  say(`- refunded: \`${JSON.stringify(result.data)}\` in block ${result.block}`);
  await new Promise(r => setTimeout(r, 15000));
  say(`- balance after: ${rawToFlop(await freeBalance(api, signer.address))} FLOP`);
} finally {
  await api.disconnect();
}
process.exit(0);
