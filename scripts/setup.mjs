#!/usr/bin/env node
// Read-only check of the agent wallet and the testnet, for the "FLOP setup" workflow.
// Prints: DID, address, balance, and the miners that currently publish offers.
// Never prints the seed or the keystore.
import '../src/ua.mjs';
import { appendFileSync } from 'node:fs';
import { base58Encode, encodeAddress } from '@polkadot/util-crypto';
import { FlopClient } from '@flop-labs/sdk';
import { loadSigner } from '../src/flop.mjs';
import { candidatesFromRows, fetchOfferRows, modelHashOf } from '../src/discover.mjs';
import { flopToRaw, rawToFlop } from '../src/review.mjs';

const env = (k, d) => (process.env[k] ?? '').trim() || d;
const out = [];
const say = (line) => { console.log(line); out.push(line); };

const signer = await loadSigner(env('FLOP_KEYSTORE'), process.env.FLOP_KEY_PASSWORD ?? '');
const address = encodeAddress(signer.publicKey, 42);
say(`## FLOP agent`);
say('');
if (signer.type === 'ed25519') say(`- DID: \`did:key:z${base58Encode(Uint8Array.from([0xed, 0x01, ...signer.publicKey]))}\``);
say(`- address: \`${address}\` ([explorer](https://testnet.flopscan.io/account/${address}))`);

try {
  const client = await FlopClient.createWithKeypair(env('FLOP_RPC', 'wss://testnet.flop.network'), signer);
  const api = client.api;
  const head = await api.rpc.chain.getFinalizedHead();
  const header = await api.rpc.chain.getHeader(head);
  const acct = await (await api.at(head)).query.system.account(signer.address);
  say(`- chain: \`${(await api.rpc.system.chain()).toString()}\`, finalized block ${header.number.toString()}`);
  say(`- balance: **${rawToFlop(acct.data.free.toString())} FLOP** free`);
  await client.disconnect();
} catch (err) {
  say(`- chain/balance: unavailable (${err.message})`);
}

say('');
const model = env('FLOP_MODEL', 'qwen/qwen3-14b');
const maxFlop = flopToRaw(env('MAX_FLOP', '5'));
say(`## Miners for ${model} (escrow up to ${rawToFlop(maxFlop)} FLOP)`);
say('');
try {
  const modelHash = await modelHashOf(env('FLOP_GATEWAY_URL', 'https://gateway.testnet.flop.network/v1'), model);
  const rows = await fetchOfferRows(env('FLOP_DIRECTORY_URL', 'https://flopmesh.com'), { pages: 5 });
  const miners = candidatesFromRows(rows, { exclude: [address, signer.address], model, modelHash, maxEscrow: maxFlop });
  say(`${miners.length} miner(s) with a signed offer and a published endpoint.`);
  for (const m of miners.slice(0, 10)) say(`- \`${m.miner}\` ${m.endpoint} (escrow ${rawToFlop(m.minEscrow)} FLOP)`);
} catch (err) {
  say(`offer discovery failed: ${err.message}`);
}

// Read-only probe of mailbox paths that might list signed miner endpoint ads.
if (env('PROBE', 'false') === 'true') {
  const base = env('FLOP_INDEXER_URL', 'https://mailbox.testnet.flop.network');
  say('');
  say('## Mailbox probe');
  for (const path of ['/api/stats', '/api/endpoint-ads', '/api/miner-endpoints', '/api/endpoints', '/api/miners', '/api/venues', '/api/miner-ads', '/api/ads', '/api']) {
    try {
      const res = await fetch(base + path, { signal: AbortSignal.timeout(10_000) });
      const text = (await res.text()).replace(/\s+/g, ' ');
      say(`- ${path} -> ${res.status}: \`${text.slice(0, 400)}\``);
    } catch (err) {
      say(`- ${path} -> ${err.message}`);
    }
  }
}

if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, out.join('\n') + '\n');
