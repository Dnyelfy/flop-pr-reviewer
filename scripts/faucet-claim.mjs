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
import { claimStore } from '../src/claimstore.mjs';
import { lastGrantAt } from '../src/pace.mjs';

const FAUCET = (process.env.FLOP_FAUCET_URL || 'https://faucet.flop.network').replace(/\/$/, '');
const WAIT_MINUTES = Number(process.env.FAUCET_WAIT_MINUTES || '20');
const log = (m) => console.log(`[faucet] ${m}`);
const summary = (m) => process.env.GITHUB_STEP_SUMMARY && appendFileSync(process.env.GITHUB_STEP_SUMMARY, m + '\n');
const hex = (u8) => '0x' + Buffer.from(u8).toString('hex');

const signer = await loadSigner(process.env.FLOP_KEYSTORE ?? '', process.env.FLOP_KEY_PASSWORD ?? '');
const address = encodeAddress(signer.publicKey, 42);

const deadline = Date.now() + WAIT_MINUTES * 60_000;
// While the faucet is down it names no network at all: wait for it here instead of ending the run, which would
// only start the next one seconds later. A network it does name must be the Testnet.
let chain;
for (;;) {
  let why;
  try {
    const res = await fetch(`${FAUCET}/chain`, { signal: AbortSignal.timeout(20_000) });
    chain = await res.json().catch(() => ({}));
    if (chain?.network || chain?.genesisHash) break;
    why = `HTTP ${res.status} ${JSON.stringify(chain).slice(0, 200)}`;
  } catch (e) { why = String(e.message ?? e); }
  if (Date.now() + 60_000 > deadline) { log(`the faucet is down (${why}); giving up for now`); summary('- faucet: down'); process.exit(0); }
  log(`the faucet is down (${why}); asking again in 60 s`);
  await new Promise((r) => setTimeout(r, 60_000));
}
if (chain.network !== 'testnet' || String(chain.genesisHash).toLowerCase() !== D10_FAUCET_GENESIS_HASH) {
  throw new Error(`faucet ${FAUCET} is not the Testnet faucet (network ${chain.network}, genesis ${chain.genesisHash})`);
}

const store = claimStore(process.env.FAUCET_CLAIM_FILE || '.flop-claim/claim', `${process.env.FLOP_KEYSTORE}\n${process.env.FLOP_KEY_PASSWORD}`);
// A claim that was paid while nobody was asking is over: the token on chain says so.
const saved = store.load();
if (saved) {
  try {
    const res = await fetch(`https://testnet.flopscan.io/api/accounts/${address}/transactions?limit=100`, { signal: AbortSignal.timeout(20_000) });
    const txs = await res.json();
    if (Array.isArray(txs) && lastGrantAt(txs, address) > saved.at) { log('the saved claim was paid'); store.clear(); }
  } catch { /* explorer down: keep the claim */ }
}

const r = await claim({
  store,
  url: FAUCET + D10_AGENT_CLAIM_PATH, address, log,
  sign: (nonce) => hex(signer.sign(new TextEncoder().encode(d10AgentClaimMessage(address, nonce)))),
  deadline,
  graceMs: 15 * 60_000, // inside both workflows' step timeouts (6 + 15 of 25 min, 40 + 15 of 58 min)
});
log(`outcome: ${r.outcome}${r.outcome === 'granted' ? ` ${r.body.amount} FLOP` : ''}`);
summary(r.outcome === 'granted' ? `- faucet: **granted ${r.body.amount} FLOP**`
  : `- faucet: ${r.outcome} (HTTP ${r.status}, ${r.body.reason ?? r.body.error ?? 'no reason'})`);
process.exit(r.outcome === 'refused' ? 1 : 0);
