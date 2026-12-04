#!/usr/bin/env node
// Convert a Technocore DID identity file ({ "ed25519_seed_hex": … } from technocore-did-kit)
// into an encrypted Polkadot JSON keystore for the official `flop` CLI (faucet, balance).
// Runs locally; nothing is sent anywhere. The password comes from an environment variable.
//
//   FLOP_KEY_PASSWORD='…' node scripts/did-to-keystore.mjs technocore-identity-xxxx.json agent-key.json
import { readFileSync, writeFileSync } from 'node:fs';
import { encodeAddress } from '@polkadot/util-crypto';
import { loadSigner, seedHexFrom } from '../src/flop.mjs';

const [input, output] = process.argv.slice(2);
const password = process.env.FLOP_KEY_PASSWORD;
if (!input || !output) {
  console.error('usage: FLOP_KEY_PASSWORD=… node scripts/did-to-keystore.mjs <identity.json> <out-keystore.json>');
  process.exit(2);
}
if (!password || password.length < 8) {
  console.error('set FLOP_KEY_PASSWORD (at least 8 characters)');
  process.exit(2);
}
const raw = readFileSync(input, 'utf8');
if (!seedHexFrom(raw)) {
  console.error(`${input} holds no ed25519_seed_hex`);
  process.exit(2);
}
const pair = await loadSigner(raw, '');
writeFileSync(output, JSON.stringify(pair.toJson(password)) + '\n', { flag: 'wx', mode: 0o600 });
console.log(`wrote ${output} (ed25519, encrypted)`);
console.log(`FLOP address (prefix 42): ${encodeAddress(pair.publicKey, 42)}`);
