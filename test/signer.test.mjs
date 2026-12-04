import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { loadSigner } from '../src/flop.mjs';

const SEED_HEX = '11'.repeat(32);

test('a DID identity file loads as an ed25519 signer', async () => {
  const pair = await loadSigner(JSON.stringify({ ed25519_seed_hex: SEED_HEX }), '');
  await cryptoWaitReady();
  const ref = new Keyring({ type: 'ed25519' }).addFromSeed(Buffer.from(SEED_HEX, 'hex'));
  assert.equal(pair.type, 'ed25519');
  assert.equal(pair.address, ref.address);
});

test('a bad seed is refused', async () => {
  await assert.rejects(loadSigner(JSON.stringify({ ed25519_seed_hex: 'abc' }), ''), /64 hex/);
});

test('an encrypted keystore loads and the converted keystore round-trips', async () => {
  const did = await loadSigner(JSON.stringify({ ed25519_seed_hex: SEED_HEX }), '');
  const back = await loadSigner(JSON.stringify(did.toJson('password1')), 'password1');
  assert.equal(back.address, did.address);
  assert.equal(back.type, 'ed25519');
  await assert.rejects(loadSigner(JSON.stringify(did.toJson('password1')), 'wrong'));
});
