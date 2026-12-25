#!/usr/bin/env node
// Claim the Testnet agent grant (1 FLOP first, then 10 FLOP once a grant paid a miner) in the
// faucet's queued mode: POST /v1/testnet/agent-claims with "async": true, then poll its status.
// The signed text is the SDK's d10AgentClaimMessage; only the address, nonce and signature leave
// this process. Reads the wallet from FLOP_KEYSTORE / FLOP_KEY_PASSWORD like the action.
import '../src/ua.mjs';
import { appendFileSync } from 'node:fs';
import { encodeAddress } from '@polkadot/util-crypto';
import { d10AgentClaimMessage, D10_AGENT_CLAIM_PATH, D10_FAUCET_GENESIS_HASH } from '@flop-labs/sdk';
import { loadSigner } from '../src/flop.mjs';
import { claim } from '../src/faucet.mjs';

const FAUCET = (process.env.FLOP_FAUCET_URL || 'https://faucet.flop.network').replace(/\/$/, '');
const WAIT_MINUTES = Number(process.env.FAUCET_WAIT_MINUTES || '20');
const log = (m) => console.log(`[faucet] ${m}`);
const summary = (m) => process.env.GITHUB_STEP_SUMMARY && appendFileSync(process.env.GITHUB_STEP_SUMMARY, m + '\n');
const hex = (u8) => '0x' + Buffer.from(u8).toString('hex');

const signer = await loadSigner(process.env.FLOP_KEYSTORE ?? '', process.env.FLOP_KEY_PASSWORD ?? '');
const address = encodeAddress(signer.publicKey, 42);

const chain = await (await fetch(`${FAUCET}/chain`, { signal: AbortSignal.timeout(20_000) })).json();
if (chain.network !== 'testnet' || String(chain.genesisHash).toLowerCase() !== D10_FAUCET_GENESIS_HASH) {
  throw new Error(`faucet ${FAUCET} is not the Testnet faucet (network ${chain.network}, genesis ${chain.genesisHash})`);
}

const r = await claim({
  url: FAUCET + D10_AGENT_CLAIM_PATH, address, log,
  sign: (nonce) => hex(signer.sign(new TextEncoder().encode(d10AgentClaimMessage(address, nonce)))),
  deadline: Date.now() + WAIT_MINUTES * 60_000,
  graceMs: 15 * 60_000, // inside both workflows' step timeouts (6 + 15 of 25 min, 40 + 15 of 58 min)
});
log(`outcome: ${r.outcome}${r.outcome === 'granted' ? ` ${r.body.amount} FLOP` : ''}`);
summary(r.outcome === 'granted' ? `- faucet: **granted ${r.body.amount} FLOP**`
  : `- faucet: ${r.outcome} (HTTP ${r.status}, ${r.body.reason ?? r.body.error ?? 'no reason'})`);
process.exit(r.outcome === 'refused' ? 1 : 0);
