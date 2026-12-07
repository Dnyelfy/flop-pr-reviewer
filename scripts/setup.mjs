#!/usr/bin/env node
// Read-only check of the agent wallet and the testnet, for the "FLOP setup" workflow.
// Prints: DID, address, balance, and the miners that currently publish offers.
// Never prints the seed or the keystore.
import { appendFileSync } from 'node:fs';
import { base58Encode, encodeAddress } from '@polkadot/util-crypto';
import { FlopClient } from '@flop-labs/sdk';
import { loadSigner } from '../src/flop.mjs';
import { candidatesFromRows, fetchOfferRows } from '../src/discover.mjs';
import { rawToFlop } from '../src/review.mjs';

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
say('## Miners with signed offers');
say('');
try {
  const rows = await fetchOfferRows(env('FLOP_INDEXER_URL', 'https://mailbox.testnet.flop.network'));
  const miners = candidatesFromRows(rows, { exclude: [address, signer.address] });
  say(`${rows.length} offer row(s), ${miners.length} miner(s) with a published https endpoint.`);
  for (const m of miners.slice(0, 15)) say(`- \`${m.miner}\` ${m.endpoint} (min escrow ${rawToFlop(m.minEscrow)} FLOP)`);
  if (rows.length && !miners.length) {
    say('');
    say('Offer rows carry no endpoint field. First row keys, for debugging:');
    say('`' + JSON.stringify(Object.keys(rows[0])) + '` / offer: `' + JSON.stringify(Object.keys(rows[0].offer ?? {})) + '`');
    say('');
    say('```json');
    say(JSON.stringify({ venue: rows[0].venue, venueVerified: rows[0].venueVerified, onChainFacts: rows[0].onChainFacts, publishedAt: rows[0].publishedAt }, null, 2).slice(0, 3000));
    say('```');
  }
  const withVenue = rows.filter((r) => r.venue);
  say('');
  say(`rows with a venue: ${withVenue.length}, venueVerified: ${rows.filter((r) => r.venueVerified).length}, distinct miners: ${new Set(rows.map((r) => r.offer?.miner)).size}`);
  if (withVenue[0]) say('venue example: `' + JSON.stringify(withVenue[0].venue).slice(0, 800) + '`');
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
