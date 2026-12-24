#!/usr/bin/env node
// Refund agent channels that a miner never acknowledged or abandoned.
//   RECOVER_CHANNEL="0x… 0x…" FLOP_KEYSTORE=… node scripts/recover-channel.mjs
// Waits up to RECOVER_WAIT_MINUTES (default 35) for each channel's deadline, then sends
// expireForceOpen (unacknowledged force-open) or timeout (abandoned open channel).
import '../src/ua.mjs';
import { appendFileSync } from 'node:fs';
import { loadSigner } from '../src/flop.mjs';
import { recoverChannel } from '../src/recover.mjs';

const ids = (process.env.RECOVER_CHANNEL || '').split(/[\s,]+/).filter(Boolean);
if (!ids.length || !ids.every((id) => /^0x[0-9a-fA-F]{64}$/.test(id))) {
  console.error('RECOVER_CHANNEL must hold 0x-prefixed 32-byte channel ids');
  process.exit(2);
}
const signer = await loadSigner(process.env.FLOP_KEYSTORE || '', process.env.FLOP_KEY_PASSWORD || '');
const say = (s) => { console.log(s); if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${s}\n`); };
for (const channelId of ids) {
  // One channel's trouble (a dropped RPC) does not stop the others.
  say(await recoverChannel({
    rpc: process.env.FLOP_RPC || 'wss://flop-testnet-rpc.publicnode.com,wss://flop-testnet-rpc.rubynodes.io,wss://testnet.flop.network',
    signer, channelId,
    maxWaitMs: Number(process.env.RECOVER_WAIT_MINUTES || '35') * 60000,
    log: console.log,
  }).catch((err) => `channel ${channelId}: ${String(err.message).slice(0, 160)}`));
}
process.exit(0);
