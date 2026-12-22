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

const FAUCET = (process.env.FLOP_FAUCET_URL || 'https://faucet.flop.network').replace(/\/$/, '');
const WAIT_MINUTES = Number(process.env.FAUCET_WAIT_MINUTES || '20');
const log = (m) => console.log(`[faucet] ${m}`);
const summary = (m) => process.env.GITHUB_STEP_SUMMARY && appendFileSync(process.env.GITHUB_STEP_SUMMARY, m + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (u8) => '0x' + Buffer.from(u8).toString('hex');

/** Status-token-like fields of an answer, without printing their values. */
function tokenOf(body) {
  for (const k of ['statusToken', 'status_token', 'token', 'ticket', 'claimToken', 'claim_token', 'bearer']) {
    if (typeof body?.[k] === 'string' && body[k]) return body[k];
  }
  return undefined;
}

const redact = (body) => JSON.stringify(body, (k, v) => (/token|ticket|bearer|signature/i.test(k) && typeof v === 'string' ? '<hidden>' : v));

const signer = await loadSigner(process.env.FLOP_KEYSTORE ?? '', process.env.FLOP_KEY_PASSWORD ?? '');
const address = encodeAddress(signer.publicKey, 42);

const chain = await (await fetch(`${FAUCET}/chain`, { signal: AbortSignal.timeout(20_000) })).json();
if (chain.network !== 'testnet' || String(chain.genesisHash).toLowerCase() !== D10_FAUCET_GENESIS_HASH) {
  throw new Error(`faucet ${FAUCET} is not the Testnet faucet (network ${chain.network}, genesis ${chain.genesisHash})`);
}

const deadline = Date.now() + WAIT_MINUTES * 60_000;
let attempt = 0;
for (;;) {
  attempt++;
  const nonce = Date.now().toString();
  const signature = hex(signer.sign(new TextEncoder().encode(d10AgentClaimMessage(address, nonce))));
  const res = await fetch(FAUCET + D10_AGENT_CLAIM_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address, nonce, signature, async: true }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json().catch(() => ({}));
  log(`attempt ${attempt}: HTTP ${res.status} ${redact(body).slice(0, 600)}`);

  if (res.ok || res.status === 202) {
    const token = tokenOf(body);
    if (!token) { summary(`- faucet: accepted (HTTP ${res.status}), no status token; check the balance later`); break; }
    // Poll the queued claim until it settles or the wait runs out.
    while (Date.now() < deadline) {
      await sleep(15_000);
      const s = await fetch(`${FAUCET}${D10_AGENT_CLAIM_PATH}/status`, {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000),
      });
      const st = await s.json().catch(() => ({}));
      log(`status: HTTP ${s.status} ${redact(st).slice(0, 400)}`);
      const state = String(st.status ?? st.state ?? '').toLowerCase();
      if (/paid|final|done|complete|success|granted/.test(state) || st.tx_hash || st.txHash) {
        summary(`- faucet: **granted** (${state || 'paid'})`);
        process.exit(0);
      }
      if (/refus|reject|fail|denied|expired/.test(state)) {
        summary(`- faucet: refused (${state}) ${st.reason ?? ''}`);
        process.exit(1);
      }
    }
    summary('- faucet: claim queued; not settled within the wait, check the balance later');
    process.exit(0);
  }

  const retryAfter = Number(res.headers.get('retry-after') || body.retry_after_seconds || body.retryAfterSeconds || 30);
  const retryable = res.status === 429 || res.status === 503 || body.retryable === true;
  if (!retryable || Date.now() + retryAfter * 1000 > deadline) {
    summary(`- faucet: not granted (HTTP ${res.status}, ${body.reason ?? body.error ?? 'no reason'})`);
    process.exit(retryable ? 0 : 1);
  }
  await sleep((retryAfter + 3) * 1000);
}
