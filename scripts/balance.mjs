#!/usr/bin/env node
// Read-only: print the free FLOP balance of an address on FLOP Testnet.
//   node scripts/balance.mjs <ss58-address>
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto';
import { FlopClient } from '@flop-labs/sdk';
import { freeBalance } from '../src/flop.mjs';
import { rawToFlop } from '../src/review.mjs';

const address = process.argv[2];
if (!address) {
  console.error('usage: node scripts/balance.mjs <ss58-address>');
  process.exit(2);
}
decodeAddress(address); // throws on a malformed address

await cryptoWaitReady();
// The client wants a signer; this throwaway key signs nothing.
const probe = new Keyring({ type: 'ed25519' }).addFromUri('//flop-pr-reviewer-readonly');
const client = await FlopClient.createWithKeypair(process.env.FLOP_RPC || 'wss://testnet.flop.network', probe);
try {
  console.log(`${address}: ${rawToFlop(await freeBalance(client.api, address))} FLOP`);
} finally {
  await client.disconnect();
}
